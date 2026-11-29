# julius-connector

Official catalog, Schema v1.0 contract, and zero-dependency tooling for **[Julius](https://github.com/adavidjulius/julius)** connectors (`provider`, `mcp`, `skill`, `bundle`).

## Available Connectors

| ID | Aliases | Kind | Description |
| --- | --- | --- | --- |
| `web_scraping` | `web-scraping`, `scraper`, `scrape` | `bundle` | Outbound HTTP(S) scraping, CSS/attribute DOM extraction, and same-origin BFS crawling (`scrape_url`, `extract_dom`, `crawl_site`) |
| `review_playbook` | `review-playbook`, `code_review` | `skill` | Engineering checklist loaded for code review, security auditing, and PR verification |

## Quick Install

```bash
julius link search
julius link web-scraping -y
julius link review-playbook -y
julius links
```

## Build & Verify (Node 22.18+ / 24+, Zero npm Deps)

```bash
node scripts/verify.ts --all
node scripts/build-index.ts --check
node scripts/make-connector.ts <github-url|http-url|path|cli> --name <id>
```

For AI agents building connectors automatically, fetch [`llms.txt`](llms.txt). Human contributors: see [`CONTRIBUTING.md`](CONTRIBUTING.md).
