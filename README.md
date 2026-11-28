# julius-connector

Official catalog and starter templates of verified connectors, bundles, MCP bridges, providers, and skills for **[Julius](https://github.com/adavidjulius/julius)**.

## Available Connectors

| ID | Kind | Description |
|---|---|---|
| `web_scraping` | `bundle` | Outbound HTTP(S) web scraping, CSS/attribute DOM extraction, and bounded same-origin crawling (`scrape_url`, `extract_dom`, `crawl_site`) |
| `review_playbook` | `skill` | Engineering checklist loaded for code review, security auditing, and PR verification |

## Quick Install

```bash
julius link search
julius link web_scraping -y
julius link review_playbook -y
julius links
```

## Contributing & Starter Templates

See [CONTRIBUTING.md](CONTRIBUTING.md) for Schema v1.0 requirements and starter scaffolds under [templates/](templates/).

## Local Verification

```bash
npm run validate
npm test
npm run check-index
```
