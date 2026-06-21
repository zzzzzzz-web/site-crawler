#!/usr/bin/env node
// site-crawler — visit seed URLs from a file, follow in-scope links, and
// report broken links (4xx/5xx/timeouts/network errors) as an HTML report.
//
// Plain Node.js + Playwright. No other dependencies.

import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    input: 'urls.txt',
    output: 'report.html',
    maxDepth: 2,
    concurrency: 5,
    timeout: 15000, // ms per request/navigation
    sameHostOnly: true, // only recurse into pages on a seed's host
  };
  const aliases = {
    '-i': 'input',
    '-o': 'output',
    '-d': 'maxDepth',
    '-c': 'concurrency',
    '-t': 'timeout',
  };
  for (let i = 2; i < argv.length; i++) {
    let arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
    if (arg === '--all-hosts') {
      opts.sameHostOnly = false;
      continue;
    }
    let key = arg.startsWith('--') ? arg.slice(2) : aliases[arg];
    let value;
    if (key && key.includes('=')) {
      [key, value] = key.split(/=(.*)/s);
    } else {
      value = argv[++i];
    }
    if (!key || value === undefined) {
      console.error(`Unknown or incomplete option: ${arg}`);
      process.exit(1);
    }
    if (['maxDepth', 'concurrency', 'timeout'].includes(key)) {
      opts[key] = Number(value);
    } else {
      opts[key] = value;
    }
  }
  return opts;
}

function printHelp() {
  console.log(`site-crawler — find broken links and report them as HTML

Usage:
  node crawler.js [options]

Options:
  -i, --input <file>      Seed URL list, one per line (default: urls.txt)
  -o, --output <file>     HTML report path (default: report.html)
  -d, --maxDepth <n>      How many link-hops to follow from a seed (default: 2)
  -c, --concurrency <n>   Parallel page workers (default: 5)
  -t, --timeout <ms>      Per-request timeout in ms (default: 15000)
      --all-hosts         Recurse into off-site pages too (default: same host)
  -h, --help              Show this help

Notes:
  * Links to other hosts are always status-checked, but only crawled
    (their links followed) when --all-hosts is set.
  * mailto:, tel:, javascript: and in-page #fragments are skipped.`);
}

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

// Normalize a URL for de-duplication: drop the fragment, keep everything else.
function normalize(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

function isHttp(urlStr) {
  return /^https?:\/\//i.test(urlStr);
}

function hostOf(urlStr) {
  try {
    return new URL(urlStr).host;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Crawl
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv);

  let raw;
  try {
    raw = await readFile(opts.input, 'utf8');
  } catch (err) {
    console.error(`Could not read input file "${opts.input}": ${err.message}`);
    process.exit(1);
  }

  const seeds = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => (isHttp(l) ? l : `https://${l}`));

  if (seeds.length === 0) {
    console.error(`No URLs found in "${opts.input}".`);
    process.exit(1);
  }

  const inScopeHosts = new Set(seeds.map(hostOf).filter(Boolean));

  // State shared across workers.
  const pages = new Map(); // pageUrl -> { url, depth, status, ok, error, links: [{url, text}] }
  const linkStatus = new Map(); // normalized url -> { status, ok, error, kind }
  const queued = new Set(); // pageUrl normalized — already enqueued/visited
  const queue = []; // { url, depth, via } pages to render

  for (const seed of seeds) {
    const n = normalize(seed);
    if (n && !queued.has(n)) {
      queued.add(n);
      queue.push({ url: n, depth: 0, via: '(seed)' });
    }
  }

  console.log(`Crawling ${seeds.length} seed(s), maxDepth=${opts.maxDepth}, concurrency=${opts.concurrency}`);

  const browser = await chromium.launch();
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    userAgent: 'site-crawler/1.0 (+broken-link-checker)',
  });

  // Render one in-scope page: navigate, capture status, extract links, enqueue
  // newly discovered in-scope pages.
  async function renderPage(job) {
    const record = { url: job.url, depth: job.depth, via: job.via, links: [] };
    const page = await context.newPage();
    try {
      const resp = await page.goto(job.url, {
        waitUntil: 'domcontentloaded',
        timeout: opts.timeout,
      });
      const status = resp ? resp.status() : 0;
      record.status = status;
      record.ok = status > 0 && status < 400;

      // Cache this page's own status so the link-check phase can reuse it.
      linkStatus.set(job.url, { status, ok: record.ok, error: null, kind: 'page' });

      // Extract links from the rendered DOM.
      const anchors = await page.$$eval('a[href]', (els) =>
        els.map((a) => ({ href: a.href, text: (a.textContent || '').trim().slice(0, 120) }))
      );

      const seenOnPage = new Set();
      for (const a of anchors) {
        const n = normalize(a.href);
        if (!n || !isHttp(n) || seenOnPage.has(n)) continue;
        seenOnPage.add(n);
        record.links.push({ url: n, text: a.text });

        const sameHost = inScopeHosts.has(hostOf(n));
        const crawlable = opts.sameHostOnly ? sameHost : true;
        if (crawlable && job.depth < opts.maxDepth && !queued.has(n)) {
          queued.add(n);
          queue.push({ url: n, depth: job.depth + 1, via: job.url });
        }
      }
    } catch (err) {
      record.status = 0;
      record.ok = false;
      record.error = classifyError(err);
      linkStatus.set(job.url, { status: 0, ok: false, error: record.error, kind: 'page' });
    } finally {
      await page.close();
    }
    pages.set(job.url, record);
    process.stdout.write(`  [${record.ok ? 'ok ' : 'ERR'}] depth ${job.depth} ${job.url}\n`);
  }

  // Drain the page queue with a fixed pool of workers. The queue grows as
  // pages are rendered, so workers keep pulling until it is empty.
  async function drainQueue() {
    let active = 0;
    return new Promise((resolve) => {
      const pump = () => {
        if (queue.length === 0 && active === 0) {
          resolve();
          return;
        }
        while (active < opts.concurrency && queue.length > 0) {
          const job = queue.shift();
          active++;
          renderPage(job)
            .catch(() => {})
            .finally(() => {
              active--;
              pump();
            });
        }
      };
      pump();
    });
  }

  await drainQueue();

  // ----- Phase 2: status-check every discovered link not already known -----
  const allLinks = new Set();
  for (const rec of pages.values()) {
    for (const link of rec.links) allLinks.add(link.url);
  }
  const toCheck = [...allLinks].filter((u) => !linkStatus.has(u));

  console.log(`Checking ${toCheck.length} link target(s) not already visited...`);

  await runPool(toCheck, opts.concurrency, async (url) => {
    linkStatus.set(url, await checkLink(context, url, opts.timeout));
  });

  await browser.close();

  // ----- Build report data -----
  const report = buildReport({ seeds, opts, pages, linkStatus });
  const html = renderHtml(report);
  await writeFile(opts.output, html, 'utf8');

  console.log('');
  console.log(`Pages crawled:    ${report.pages.length}`);
  console.log(`Links checked:    ${report.totalLinks}`);
  console.log(`Broken links:     ${report.brokenCount}`);
  console.log(`Pages w/ errors:  ${report.pagesWithBroken.length}`);
  console.log(`Report written to ${opts.output}`);

  process.exit(report.brokenCount > 0 ? 2 : 0);
}

function classifyError(err) {
  const msg = String(err && err.message ? err.message : err);
  if (/Timeout/i.test(msg)) return 'timeout';
  if (/ERR_NAME_NOT_RESOLVED|getaddrinfo|ENOTFOUND/i.test(msg)) return 'dns';
  if (/ERR_CONNECTION_REFUSED|ECONNREFUSED/i.test(msg)) return 'connection refused';
  if (/ERR_CONNECTION/i.test(msg)) return 'connection error';
  if (/ERR_CERT|certificate/i.test(msg)) return 'tls/cert error';
  if (/ERR_ABORTED/i.test(msg)) return 'aborted';
  return msg.split('\n')[0].slice(0, 140);
}

// Check a single link's status without rendering. Try HEAD first (cheap),
// fall back to GET for servers that reject HEAD.
async function checkLink(context, url, timeout) {
  for (const method of ['HEAD', 'GET']) {
    try {
      const resp = await context.request.fetch(url, {
        method,
        timeout,
        maxRedirects: 10,
        failOnStatusCode: false,
      });
      const status = resp.status();
      if (method === 'HEAD' && (status === 405 || status === 501)) continue; // retry as GET
      return { status, ok: status < 400, error: null, kind: 'link' };
    } catch (err) {
      if (method === 'HEAD') continue; // try GET before giving up
      return { status: 0, ok: false, error: classifyError(err), kind: 'link' };
    }
  }
  return { status: 0, ok: false, error: 'unreachable', kind: 'link' };
}

// Simple bounded-concurrency pool over an array of items.
async function runPool(items, concurrency, worker) {
  let idx = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      await worker(items[i]);
    }
  });
  await Promise.all(runners);
}

// ---------------------------------------------------------------------------
// Report building
// ---------------------------------------------------------------------------

function buildReport({ seeds, opts, pages, linkStatus }) {
  const pageList = [...pages.values()].sort((a, b) => a.url.localeCompare(b.url));

  const pagesWithBroken = [];
  let brokenCount = 0;
  const brokenByTarget = new Map(); // target url -> { status, error, sources: [{page, text}] }

  for (const rec of pageList) {
    const broken = [];
    for (const link of rec.links) {
      const st = linkStatus.get(link.url);
      if (st && !st.ok) {
        broken.push({ ...link, ...st });
        brokenCount++;
        if (!brokenByTarget.has(link.url)) {
          brokenByTarget.set(link.url, { status: st.status, error: st.error, sources: [] });
        }
        brokenByTarget.get(link.url).sources.push({ page: rec.url, text: link.text });
      }
    }
    if (broken.length > 0) {
      pagesWithBroken.push({ url: rec.url, status: rec.status, broken });
    }
  }

  const totalLinks = [...linkStatus.values()].filter((s) => s.kind === 'link').length;

  return {
    generatedAt: new Date().toISOString(),
    seeds,
    opts,
    pages: pageList,
    pagesWithBroken,
    brokenByTarget: [...brokenByTarget.entries()]
      .map(([url, v]) => ({ url, ...v }))
      .sort((a, b) => b.sources.length - a.sources.length),
    brokenCount,
    totalLinks,
  };
}

// ---------------------------------------------------------------------------
// HTML rendering
// ---------------------------------------------------------------------------

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function statusLabel(st) {
  if (!st) return 'unknown';
  if (st.error) return st.error;
  if (st.status === 0) return 'no response';
  return String(st.status);
}

function renderHtml(report) {
  const { opts } = report;

  const brokenPagesHtml = report.pagesWithBroken.length
    ? report.pagesWithBroken
        .map(
          (p) => `
      <div class="card">
        <h3><a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.url)}</a>
          <span class="muted">(page status ${esc(p.status)})</span></h3>
        <table>
          <thead><tr><th>Broken link</th><th>Status</th><th>Anchor text</th></tr></thead>
          <tbody>
            ${p.broken
              .map(
                (b) => `<tr>
                  <td class="url"><a href="${esc(b.url)}" target="_blank" rel="noopener">${esc(b.url)}</a></td>
                  <td><span class="badge bad">${esc(statusLabel(b))}</span></td>
                  <td>${esc(b.text) || '<span class="muted">—</span>'}</td>
                </tr>`
              )
              .join('\n')}
          </tbody>
        </table>
      </div>`
        )
        .join('\n')
    : '<p class="ok-note">🎉 No broken links found.</p>';

  const byTargetHtml = report.brokenByTarget
    .map(
      (t) => `
      <div class="card">
        <h3 class="url">${esc(t.url)} <span class="badge bad">${esc(
          t.error || t.status || 'error'
        )}</span></h3>
        <p class="muted">Referenced from ${t.sources.length} page(s):</p>
        <ul>
          ${t.sources
            .map(
              (s) =>
                `<li><a href="${esc(s.page)}" target="_blank" rel="noopener">${esc(
                  s.page
                )}</a>${s.text ? ` — <span class="muted">“${esc(s.text)}”</span>` : ''}</li>`
            )
            .join('\n')}
        </ul>
      </div>`
    )
    .join('\n');

  const allPagesHtml = report.pages
    .map((p) => {
      const cls = p.ok ? 'ok' : 'bad';
      const label = p.error ? p.error : p.status;
      return `<tr>
        <td class="url"><a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.url)}</a></td>
        <td><span class="badge ${cls}">${esc(label)}</span></td>
        <td>${p.depth}</td>
        <td>${p.links ? p.links.length : 0}</td>
      </tr>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Site Crawl Report</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
         margin: 0; padding: 0 0 4rem; color: #1a1a1a; background: #f6f7f9; }
  header { background: #1f2937; color: #fff; padding: 1.5rem 2rem; }
  header h1 { margin: 0 0 .25rem; font-size: 1.4rem; }
  header .meta { color: #9ca3af; font-size: .85rem; }
  main { max-width: 1100px; margin: 0 auto; padding: 1.5rem; }
  .summary { display: flex; flex-wrap: wrap; gap: 1rem; margin: 1rem 0 2rem; }
  .stat { background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 1rem 1.25rem; min-width: 150px; flex: 1; }
  .stat .n { font-size: 1.8rem; font-weight: 700; }
  .stat.alert .n { color: #dc2626; }
  .stat .l { color: #6b7280; font-size: .8rem; text-transform: uppercase; letter-spacing: .04em; }
  h2 { margin-top: 2.5rem; border-bottom: 2px solid #e5e7eb; padding-bottom: .4rem; }
  .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 1rem 1.25rem; margin: 1rem 0; }
  .card h3 { margin: 0 0 .5rem; font-size: 1rem; word-break: break-all; }
  table { width: 100%; border-collapse: collapse; font-size: .9rem; }
  th, td { text-align: left; padding: .5rem .6rem; border-bottom: 1px solid #eef0f2; vertical-align: top; }
  th { color: #6b7280; font-size: .78rem; text-transform: uppercase; letter-spacing: .03em; }
  .url { word-break: break-all; }
  .muted { color: #9ca3af; font-weight: 400; }
  .badge { display: inline-block; padding: .1rem .5rem; border-radius: 999px; font-size: .78rem; font-weight: 600; }
  .badge.ok, .badge.good { background: #dcfce7; color: #166534; }
  .badge.bad { background: #fee2e2; color: #991b1b; }
  .ok-note { background: #dcfce7; color: #166534; padding: 1rem 1.25rem; border-radius: 10px; }
  a { color: #2563eb; }
  details summary { cursor: pointer; font-weight: 600; margin: 1rem 0; }
  code { background: #eef0f2; padding: .1rem .3rem; border-radius: 4px; }
</style>
</head>
<body>
<header>
  <h1>Site Crawl Report</h1>
  <div class="meta">
    Generated ${esc(report.generatedAt)} ·
    seeds: ${report.seeds.map((s) => `<code>${esc(s)}</code>`).join(' ')} ·
    maxDepth ${opts.maxDepth} · ${opts.sameHostOnly ? 'same-host crawl' : 'all-hosts crawl'}
  </div>
</header>
<main>
  <div class="summary">
    <div class="stat"><div class="n">${report.pages.length}</div><div class="l">Pages crawled</div></div>
    <div class="stat"><div class="n">${report.totalLinks}</div><div class="l">Links checked</div></div>
    <div class="stat ${report.brokenCount ? 'alert' : ''}"><div class="n">${report.brokenCount}</div><div class="l">Broken links</div></div>
    <div class="stat ${report.pagesWithBroken.length ? 'alert' : ''}"><div class="n">${report.pagesWithBroken.length}</div><div class="l">Pages with issues</div></div>
  </div>

  <h2>Broken links by source page</h2>
  ${brokenPagesHtml}

  ${
    report.brokenByTarget.length
      ? `<h2>Broken links by target</h2>
  <p class="muted">Each broken destination and every page that links to it.</p>
  ${byTargetHtml}`
      : ''
  }

  <h2>All crawled pages</h2>
  <details>
    <summary>Show ${report.pages.length} page(s)</summary>
    <div class="card">
      <table>
        <thead><tr><th>URL</th><th>Status</th><th>Depth</th><th>Links</th></tr></thead>
        <tbody>${allPagesHtml}</tbody>
      </table>
    </div>
  </details>
</main>
</body>
</html>`;
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
