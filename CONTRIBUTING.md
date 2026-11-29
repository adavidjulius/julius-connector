# Contributing to julius-connector

Add or update a **Julius** connector under `connectors/<id>/` with zero changes to Julius core (`adavidjulius/julius`). Zero npm runtime dependencies — everything runs natively on Node 22.18+ / 24+.

## 1. Pick the Smallest Working Tier

| Target | `kind` | Files | Runtime |
| --- | --- | --- | --- |
| AI HTTP server (`/v1/messages`, `/v1/chat/completions`, `/api/tags`) | `provider` | `connector.json` | `none` |
| MCP server (`@modelcontextprotocol/sdk`, `fastmcp`, `mcp`) | `mcp` | `connector.json` | `node` / `python` / `binary` |
| Docs, rules, or checklists | `skill` | `connector.json` + `SKILL.md` | `none` |
| CLI, script, REST/OpenAPI API, or library | `bundle` | `connector.json` + `SKILL.md` + `src/worker.ts` | `node` |

## 2. Scaffold or Auto-Generate

```bash
# Scaffold from template:
node scripts/new-connector.ts <provider|mcp|skill|bundle> <id>

# Or auto-generate from any GitHub URL, HTTP/OpenAPI endpoint, local folder, file, or CLI:
node scripts/make-connector.ts <target> [--name <id>]
```

Or read [`llms.txt`](llms.txt) for the complete machine-readable Schema v1.0 specification and copy a starter from [`templates/`](templates/).

## 3. Rules & Budgets

- Set `"trust_tier": "community"` in `connector.json` and include `"$schema": "../../schema/connector.schema.json"`.
- List every package file in `install.files` (never include `node_modules`). Omit `package.json` when using Node built-ins (`node:*`, `fetch`).
- Enforce `shell: false`, no `exec`/`execSync`, no shell metacharacters in `argv`, and no plaintext API keys (use `permissions.env_vars` names only).
- Surface upstream ToS or unofficial-API notices honestly in `notice`. Zero competitor branding.
- Budgets: `<= 250 KB` total install size, `<= 2,000` tokens for `capabilities.tools`, `<= 12 KB` for `SKILL.md` (must begin with `---` YAML frontmatter).

## 4. Verify & Open a PR

```bash
node scripts/verify.ts connectors/<id>
node scripts/build-index.ts
node scripts/build-index.ts --check
julius link ./connectors/<id> -y
```

Stage `connectors/<id>/`, `index.json`, and `index.min.json`, push branch `add/<id>` to your fork of `adavidjulius/julius-connector`, and open a Pull Request.
