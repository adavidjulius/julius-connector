## New Connector: `<connector-id>`

**Kind:** `<provider|mcp|bundle|skill>`
**What it connects:** <upstream tool/repo/API name>
**Homepage:** <upstream URL>

### Description

<Brief description of what this connector does and why it's useful.>

### Capabilities

- <List each tool or model exposed>

### Setup Requirements

- <Any prerequisites users need (binaries, env vars, etc.)>
- <Or "None" if zero setup needed>

### Testing

- [ ] `smoke-test.ts` exits 0
- [ ] `npm run build-index` executed and `index.json` updated
- [ ] `npm run validate && npm test && npm run check-index` pass
- [ ] Linked and tested in local Julius
- [ ] No secrets in package files
- [ ] Permissions are least-privilege
- [ ] `SKILL.md` is clear and accurate (if applicable)
- [ ] `README.md` added with usage instructions

### Screenshots / Demo

<Optional: paste terminal output or screenshot showing the connector working in Julius>

### Checklist

- [ ] I have read [CONTRIBUTING.md](CONTRIBUTING.md)
- [ ] My connector passes `smoke-test.ts` with exit code 0
- [ ] My connector uses `trust_tier: "community"`
- [ ] No hardcoded API keys or secrets
- [ ] No competitor branding in code or docs
