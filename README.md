# site-crawler

A small CLI that reads seed URLs from `urls.txt`, visits each page with a real
browser (Playwright/Chromium), follows in-scope links, and writes an HTML report
of broken links — 404/500/timeouts/DNS/connection errors — showing **which
pages have broken links, where each link is referenced from, and what it points
to**.

Plain Node.js + Playwright. No web frameworks.

## Setup

```bash
npm install            # installs Playwright and (via postinstall) Chromium
```

If the browser download is skipped in your environment, run it manually:

```bash
npx playwright install chromium
```

## Usage

```bash
# 1. Put one URL per line in urls.txt
# 2. Run the crawler
node crawler.js

# open the report
xdg-open report.html    # or: open report.html
```

### Options

```
-i, --input <file>      Seed URL list (default: urls.txt)
-o, --output <file>     HTML report path (default: report.html)
-d, --maxDepth <n>      Link-hops to follow from each seed (default: 2)
-c, --concurrency <n>   Parallel page workers (default: 5)
-t, --timeout <ms>      Per-request timeout (default: 15000)
    --all-hosts         Also crawl off-site pages (default: same host only)
-h, --help              Show help
```

Example:

```bash
node crawler.js -i urls.txt -o report.html --maxDepth 3 --concurrency 8
```

## How it works

1. **Crawl** — Each in-scope page is rendered in Chromium (so JS-built links are
   captured), its HTTP status recorded, and its `<a href>` links extracted.
   Same-host links are queued and followed up to `--maxDepth`. Off-site links
   are recorded but not followed unless `--all-hosts` is set.
2. **Check** — Every discovered link target that wasn't already visited is
   status-checked with a `HEAD` (falling back to `GET`) request.
3. **Report** — A self-contained `report.html` is written with a summary,
   broken links grouped by source page, broken links grouped by target, and a
   collapsible list of every crawled page.

## Exit codes

- `0` — no broken links
- `2` — broken links found (handy for CI)
- `1` — fatal error (bad input, etc.)
