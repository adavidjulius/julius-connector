## New Connector: `<connector-id>`

**Kind:** `<provider|mcp|bundle|skill>`
**Homepage / Source:** <upstream URL or path>

### Capabilities
- <List tools, models, MCP server, or skill coverage>

### Checklist
- [ ] Passes `node scripts/verify.ts connectors/<connector-id>` with exit code 0
- [ ] Index updated cleanly (`node scripts/build-index.ts`)
- [ ] Tested locally with `julius link ./connectors/<connector-id> -y`
- [ ] Uses `"trust_tier": "community"` and least-privilege `permissions`
- [ ] Zero hardcoded secrets, zero `shell: true` / `exec`, zero competitor branding
