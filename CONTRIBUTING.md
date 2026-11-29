# Julius Connector — Open Collaborator Guide

> **Build it. Test it. Ship it.**
> Turn any GitHub repo, CLI tool, MCP server, or script into a Julius connector — then submit a PR so the whole community can use it.

---

## Table of Contents

1. [What Is a Julius Connector?](#1-what-is-a-julius-connector)
2. [Prerequisites](#2-prerequisites)
3. [Quick-Start: End-to-End in 5 Minutes](#3-quick-start-end-to-end-in-5-minutes)
4. [Understand the 4 Connector Kinds](#4-understand-the-4-connector-kinds)
5. [Step-by-Step Build Pipeline](#5-step-by-step-build-pipeline)
6. [The `connector.json` Manifest (Schema v1.0)](#6-the-connectorjson-manifest-schema-v10)
7. [Writing a Worker (`src/worker.ts`)](#7-writing-a-worker-srcworkerts)
8. [Writing a `SKILL.md`](#8-writing-a-skillmd)
9. [Testing Your Connector Locally](#9-testing-your-connector-locally)
10. [Linking Into Julius for Live Testing](#10-linking-into-julius-for-live-testing)
11. [Submitting Your Connector to GitHub](#11-submitting-your-connector-to-github)
12. [Complete Examples](#12-complete-examples)
13. [Troubleshooting](#13-troubleshooting)
14. [Security & Branding Rules](#14-security--branding-rules)

---

## 1. What Is a Julius Connector?

A **connector** is a self-contained package that plugs any external tool, API, MCP server, or documentation into Julius **without touching Julius core code**. Once linked, Julius discovers and exposes the connector's capabilities automatically:

| Connector Kind | What It Adds to Julius | Invoked As |
|---|---|---|
| **`provider`** | New LLM models (Ollama, LiteLLM, vLLM, etc.) | `/model` → `link:<id>/<model>` |
| **`mcp`** | MCP server tools (Postgres, Playwright, etc.) | `mcp.<id>.<tool_name>` |
| **`tool` / `bundle`** | Custom tools + optional skill docs | `link.<id>.<tool_name>` |
| **`skill`** | Knowledge / playbook / docs only | Auto-loaded contextually |

> [!IMPORTANT]
> **Zero Core Edits Rule**: Never hardcode connector logic inside `Julius/src/`. Everything lives inside the connector package and attaches through `julius link`.

---

## 2. Prerequisites

Before you begin, make sure you have:

- [ ] **Node.js 20+** (22.18+ LTS recommended — runs `.ts` natively)
- [ ] **Git** installed
- [ ] **Julius** cloned and set up — see [Julius repo](https://github.com/adavidjulius/julius)
- [ ] A **GitHub account** (to fork and submit PRs)

```bash
# Verify your setup
node --version    # Must be v20+
git --version
```

---

## 3. Quick-Start: End-to-End in 5 Minutes

Here is the fastest path from "I have a repo" to "it works in Julius":

```bash
# 1. Fork and clone this connector catalog repo
git clone https://github.com/<your-username>/julius-connector.git
cd julius-connector

# 2. INSPECT — Analyze your target (GitHub URL or local path)
# (Requires Julius repo cloned alongside)
node <path-to-julius>/.agents/skills/connector-maker/scripts/inspect-target.ts "https://github.com/user/awesome-tool"

# 3. BUILD — Create connector package files
mkdir -p connectors/awesome-tool
# (create connector.json, SKILL.md, and optionally src/worker.ts — see sections below)

# 4. TEST — Run the smoke test (must pass before linking)
node <path-to-julius>/.agents/skills/connector-maker/scripts/smoke-test.ts "connectors/awesome-tool"

# 5. LINK — Install into your local Julius for live testing
julius link "connectors/awesome-tool" -y

# 6. VERIFY — Confirm Julius sees it
julius links             # Your connector should appear

# 7. VERIFY LOCALLY — Rebuild index and run checks before committing
node scripts/build-index.ts
node scripts/validate-registry.ts
node scripts/smoke-verify.ts

# 8. SUBMIT — Commit, push, and open a PR (see Section 11)
```

---

## 4. Understand the 4 Connector Kinds

Before building, classify your target. Pick the **simplest** matching kind:

```
┌─────────────────────────────────────────────────────────────────────────┐
│                        WHAT ARE YOU WRAPPING?                          │
├─────────────────────────────────────────────────────────────────────────┤
│                                                                       │
│  Exposes HTTP AI endpoints?         ──────► kind: "provider"          │
│  (/v1/messages, /v1/chat/completions,        (ZERO custom code)       │
│   /api/chat, /api/tags)                                               │
│                                                                       │
│  Exposes an MCP server?             ──────► kind: "mcp"               │
│  (@modelcontextprotocol/sdk,                 (ZERO custom code)       │
│   fastmcp, mcp)                                                       │
│                                                                       │
│  CLI tool / script / library        ──────► kind: "bundle"            │
│  with no AI HTTP or MCP?                     (connector.json +        │
│                                               src/worker.ts +         │
│                                               SKILL.md)               │
│                                                                       │
│  Documentation / rules /            ──────► kind: "skill"             │
│  checklists / playbooks only?                (connector.json +        │
│                                               SKILL.md)               │
│                                                                       │
└─────────────────────────────────────────────────────────────────────────┘
```

> [!TIP]
> **Zero-Code First**: If the target already speaks an AI protocol (HTTP endpoints) or MCP, you need ZERO custom TypeScript code — just a `connector.json` manifest.

---

## 5. Step-by-Step Build Pipeline

### Stage 1: Inspect the Target

The inspector script analyzes any GitHub URL, local folder, or single file and outputs a structured JSON blueprint:

```bash
node <path-to-julius>/.agents/skills/connector-maker/scripts/inspect-target.ts "<github-url-or-local-path>"
```

**What it detects:**
- `slug` — suggested connector ID
- `detected_kind` — `provider` / `mcp` / `bundle` / `skill`
- `protocol_hint` — `anthropic-messages` / `openai-compat` / `ollama` / `null`
- `http_routes` / `detected_port` — API endpoints found
- `mcp_detected` — whether MCP SDK is imported
- `runtime` — `node` / `python` / `binary` / `none`
- `entrypoints`, `cli_bins`, `env_vars`, `license`, `warnings`

**For GitHub URLs**: The repo is shallow-cloned to `/tmp/julius-connector-build/<slug>-<hex>` so your workspace stays untouched.

After inspection, **read key files** (README, package.json, main entrypoint) in the cloned/local source to verify exact ports, endpoints, CLI flags, and setup steps.

### Stage 2: Create the Package Directory

```bash
mkdir -p connectors/<your-connector-id>
```

### Stage 3: Write the Package Files

Every connector needs at minimum a `connector.json`. Depending on the kind:

| Kind | Required Files | Optional Files |
|---|---|---|
| `provider` | `connector.json` | — |
| `mcp` | `connector.json` | — |
| `bundle` | `connector.json`, `src/worker.ts` | `SKILL.md`, `package.json`, `vendor/*` |
| `tool` | `connector.json`, `src/worker.ts` | `package.json` |
| `skill` | `connector.json`, `SKILL.md` | — |

Use the [templates/](templates/) directory as your starting point.

### Stage 4: Smoke Test (Mandatory Gate)

```bash
node <path-to-julius>/.agents/skills/connector-maker/scripts/smoke-test.ts "connectors/<id>"
```

> [!CAUTION]
> **Never link or submit a connector that fails the smoke test.** Fix all errors first. You get up to 3 self-heal attempts.

The smoke test validates:
- ✅ Full Schema v1.0 JSON validation
- ✅ All files in `install.files` exist
- ✅ No path traversal (`..`, absolute paths)
- ✅ No shell metacharacters in any `argv` arrays
- ✅ No leaked API keys or secrets
- ✅ Live protocol handshake (ping, list_tools, shutdown for workers; MCP initialize for MCP; endpoint probe for providers; file readability for skills)

### Stage 5: Link Into Julius

```bash
julius link "connectors/<id>" -y
```

This atomically installs the package, pins SHA-256 digests, and hot-reloads Julius.

---

## 6. The `connector.json` Manifest (Schema v1.0)

### Required Fields

```jsonc
{
  "schema_version": "1.0",
  "id": "my-connector",                    // lowercase, a-z0-9_- , 2-49 chars
  "display_name": "My Connector",          // human-readable, 2+ chars
  "version": "1.0.0",                      // semver x.y.z
  "kind": "bundle",                        // provider | tool | mcp | skill | bundle
  "description": "One clear sentence.",    // 5+ chars
  "trust_tier": "community",              // always "community" for contributor connectors
  "permissions": {
    "network": ["none"],                   // "none" | "localhost" | "outbound-http"
    "filesystem": "none",                  // "none" | "workspace-only" | "read-only" | "host"
    "subprocess": false,
    "env_vars": []                         // env var NAMES only, never real values
  },
  "install": {
    "files": ["connector.json"],           // list EVERY file in the package
    "runtime": "none"                      // "none" | "node" | "python" | "binary"
  },
  "capabilities": {}                       // see kind-specific sections below
}
```

### Optional Fields

```jsonc
{
  "aliases": ["my-conn"],                  // alternate names for discovery
  "tags": ["scraper", "cli"],
  "homepage": "https://github.com/...",    // upstream project URL
  "notice": "Unofficial API — review ToS." // warnings shown in Trust Card
}
```

### ID Naming Rules

- Regex: `/^[a-z0-9][a-z0-9_-]{1,48}$/`
- Good: `price-scraper`, `postgres-mcp`, `local-ollama`
- Bad: `MyConnector`, `my connector`, `_bad-start`

### Permissions — Principle of Least Privilege

| Permission | When to Use |
|---|---|
| `network: ["none"]` | Skill-only connectors, offline tools |
| `network: ["localhost"]` | Local provider proxies, local MCP servers |
| `network: ["outbound-http"]` | Tools that fetch from the internet |
| `filesystem: "none"` | No file access needed |
| `filesystem: "workspace-only"` | Tools that read/write project files |
| `subprocess: true` | Worker or MCP spawns child processes |
| `env_vars: ["API_KEY_NAME"]` | Declare env var names (never real values) |

---

## 7. Writing a Worker (`src/worker.ts`)

Workers are needed for `tool` and `bundle` kinds. They communicate with Julius over `stdio` using NDJSON (one JSON object per line).

### Start from the Template

Copy the worker template from the `templates/bundle/` directory:

```bash
mkdir -p connectors/<id>/src
cp templates/bundle/src/worker.ts connectors/<id>/src/worker.ts
```

### Customize It

Edit `src/worker.ts` to:

**1. Declare your tools** (must match `capabilities.tools` in `connector.json`):

```typescript
const TOOLS: ToolDef[] = [
  {
    name: "fetch_data",
    description: "Fetch structured data from a URL.",
    input_schema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Target URL" }
      },
      required: ["url"],
    },
    timeout_ms: 30000,
  },
];
```

**2. Implement the tool handler**:

```typescript
async function handleTool(
  name: string,
  args: Record<string, unknown>,
): Promise<string | StructuredToolOutput | unknown> {
  switch (name) {
    case "fetch_data": {
      const url = String(args.url ?? "");
      const { stdout } = await runSafeCommand("curl", ["-sL", url]);
      return { output: stdout };
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
```

### Hard Rules for Workers

- ✅ **TypeScript only** — use erasable syntax (`interface`, `type`, `import type`; no `enum`)
- ✅ **`shell: false` always** — use `execFile` / `spawn`, never `exec`
- ✅ **Logs to `stderr`** — `stdout` is exclusively for NDJSON protocol messages
- ✅ **No shell metacharacters** in any `argv` arrays (`;`, `&`, `|`, `` ` ``, `$`, `<`, `>`, `(`, `)`)
- ✅ **No hardcoded secrets** — read from env vars declared in `permissions.env_vars`

### Wire Protocol Reference

| Direction | Message | Purpose |
|---|---|---|
| Julius → Worker | `{"id":"1","method":"ping"}` | Health check |
| Worker → Julius | `{"id":"1","ok":true,"output":"pong"}` | Healthy response |
| Julius → Worker | `{"id":"2","method":"list_tools"}` | Discover tools |
| Worker → Julius | `{"id":"2","ok":true,"data":{"tools":[...]}}` | Tool definitions |
| Julius → Worker | `{"id":"3","method":"call_tool","tool":"fetch_data","args":{"url":"..."}}` | Execute tool |
| Worker → Julius | `{"id":"3","ok":true,"output":"...result..."}` | Tool result |
| Worker → Julius | `{"id":"3","ok":false,"error":"...message..."}` | Tool error |
| Julius → Worker | `{"id":"4","method":"shutdown"}` | Graceful stop |

---

## 8. Writing a `SKILL.md`

A `SKILL.md` teaches Julius **when** and **how** to use your connector. Required for `skill` kind, strongly recommended for `bundle`.

### Template

```markdown
---
name: my-connector
description: One sentence about what this connector does and when to use it.
---

# My Connector

## When to Use
- Use this when the user asks to [specific task].
- Trigger keywords: [keyword1], [keyword2], [keyword3].

## How to Use

### Tool: `fetch_data`
Fetches structured data from a URL.

**Parameters:**
- `url` (required): The target URL to fetch from.

**Example:**
Call `link.my-connector.fetch_data` with `{"url": "https://example.com/api"}`.

## Setup Requirements
- Requires `SOME_API_KEY` environment variable.
- Install upstream CLI: `npm install -g some-tool`.
```

---

## 9. Testing Your Connector Locally

### Step 1: Run the Smoke Test

```bash
node <path-to-julius>/.agents/skills/connector-maker/scripts/smoke-test.ts "connectors/<id>"
```

**Expected output for a passing test:**

```
✓ Schema validation passed
✓ All files exist
✓ No path traversal
✓ No shell metacharacters
✓ No secret leaks
✓ Worker ping: pong
✓ Worker list_tools: 2 tools match manifest
✓ Worker shutdown: clean exit 0
━━━━━━━━━━━━━━━━━━━━━━━━━━━
SMOKE TEST PASSED ✓
```

### Step 2: Manual Worker Test (Optional but Recommended)

For `tool`/`bundle` connectors, you can manually test the worker:

```bash
cd connectors/<id>

# Start the worker
node src/worker.ts

# In the worker's stdin, type these lines:
{"id":"1","method":"ping"}
{"id":"2","method":"list_tools"}
{"id":"3","method":"call_tool","tool":"your_tool_name","args":{"param":"value"}}
{"id":"4","method":"shutdown"}
```

Each line should produce a JSON response on stdout.

### Step 3: Link and Live Test in Julius

```bash
# Link the connector
julius link "connectors/<id>" -y

# Verify Julius loaded it
# For providers:
julius models | grep "link:<id>"

# For tools/bundles: use the tool in a Julius session
# Type in Julius: link.<id>.<tool_name> {"param": "value"}

# For MCP connectors:
# Type in Julius: mcp.<id>.<tool_name> {"param": "value"}
```

> [!NOTE]
> After linking, Julius hot-reloads and immediately discovers the connector. No restart needed.

---

## 10. Linking Into Julius for Live Testing

### Link Command

```bash
julius link "connectors/<id>" -y
```

This does the following atomically:
1. Copies package files to `~/.julius/connectors/packages/<id>/`
2. Pins SHA-256 digests in `~/.julius/connectors/lock.json`
3. Updates `installed.json` (Julius hot-reloads this)
4. Exposes capabilities immediately

### Inside Julius TUI

You can also link from inside a running Julius TUI session:

```
/link connectors/<id>
```

This displays the interactive **Trust Card** showing permissions, then installs on confirmation.

### Unlink

To remove a connector:

```bash
julius unlink <id>
```

---

## 11. Submitting Your Connector to GitHub

### Step 1: Fork the Connector Catalog

Fork [github.com/adavidjulius/julius-connector](https://github.com/adavidjulius/julius-connector) on GitHub.

### Step 2: Clone Your Fork

```bash
git clone https://github.com/<your-username>/julius-connector.git
cd julius-connector
```

### Step 3: Create a Feature Branch

```bash
git checkout -b add/<your-connector-id>
```

### Step 4: Create Your Connector

Add your connector inside the `connectors/` directory:

```bash
mkdir -p connectors/<your-connector-id>
# Add connector.json, SKILL.md, src/worker.ts as needed
```

Your connector directory should look like:

```
connectors/<your-connector-id>/
├── connector.json          # (required) manifest
├── SKILL.md                # (required for skill/bundle) usage guide
├── src/
│   └── worker.ts           # (required for tool/bundle) TypeScript worker
├── vendor/                 # (optional) bundled scripts/files
│   └── ...
├── package.json            # (optional) only if npm deps needed
└── README.md               # (recommended) connector-specific docs
```

### Step 5: Add a README.md for Your Connector

Create a `README.md` inside your connector directory:

```markdown
# <Connector Display Name>

> <One-line description>

## What It Does
- <Capability 1>
- <Capability 2>

## Setup
1. <Any prerequisites>
2. <Environment variables needed>

## Usage in Julius
```
link.<id>.<tool> {"param": "value"}
```

## Author
- **GitHub**: @<your-username>
- **License**: MIT
```

### Step 6: Verify Everything Passes and Rebuild the Index

```bash
# Run smoke test
node <path-to-julius>/.agents/skills/connector-maker/scripts/smoke-test.ts "connectors/<your-connector-id>"

# Rebuild index.json and run all registry CI checks
npm run build-index
npm run validate
npm test
npm run check-index
```

### Step 7: Commit and Push

```bash
git add connectors/<your-connector-id>/ index.json
git commit -m "feat(connector): add <your-connector-id> connector

- Kind: <provider|mcp|bundle|skill>
- Description: <one sentence>
- Smoke test: PASSED"

git push origin add/<your-connector-id>
```

### Step 8: Open a Pull Request

1. Go to [github.com/adavidjulius/julius-connector](https://github.com/adavidjulius/julius-connector)
2. Click **"Compare & pull request"**
3. Fill in the PR template (auto-populated from `.github/PULL_REQUEST_TEMPLATE.md`)

### Step 9: Address Review Feedback

Maintainers will review your PR for:
- Schema compliance
- Security (no leaked secrets, minimal permissions)
- Branding hygiene (no competitor branding)
- Working smoke test
- Clear `SKILL.md` / `README.md`

Once approved, your connector gets merged and becomes available to all Julius users!

---

## 12. Complete Examples

See the [connectors/](connectors/) and [templates/](templates/) directories for working connectors and starter manifests:

### Example A: Bundle Connector (`web_scraping`)

**Scenario**: Outbound HTTP scraping, CSS/attribute DOM extraction, and same-origin BFS crawling.

→ [connectors/web_scraping/](connectors/web_scraping/)

### Example B: Skill Connector (`review_playbook`)

**Scenario**: Ship a code review checklist as a contextual skill connector.

→ [connectors/review_playbook/](connectors/review_playbook/)

### Starter Templates (All Kinds)

→ [templates/](templates/) (`provider`, `mcp`, `bundle`, `skill`)

---

## 13. Troubleshooting

### Smoke Test Failures

| Error | Fix |
|---|---|
| `Missing required field: id` | Add `id` to `connector.json` |
| `id does not match pattern` | Use lowercase, a-z0-9, hyphens, underscores only |
| `File not found: src/worker.ts` | Ensure `install.files` lists all actual files |
| `Shell metacharacter detected` | Remove `;`, `&`, `\|`, `` ` ``, `$`, `<`, `>` from argv arrays |
| `Secret pattern detected` | Remove any API keys; use `env_vars` to declare variable names instead |
| `Worker ping failed` | Check `src/worker.ts` reads stdin and writes JSON to stdout |
| `list_tools mismatch` | `TOOLS` array in worker must exactly match `capabilities.tools` in manifest |
| `Worker exit non-zero` | Check worker for syntax errors; run `node src/worker.ts` manually |
| `Path traversal detected` | No `..` or absolute paths in `install.files` |

### Common Mistakes

1. **Forgetting to list files in `install.files`** — Every file in your package must be listed.
2. **Using `shell: true` in worker** — Always use `execFile` with `shell: false`.
3. **Logging to stdout** — Worker diagnostic logs go to `stderr` only.
4. **Embedding real API keys** — Declare env var names in `permissions.env_vars`, never embed values.
5. **Missing `capabilities.worker`** — Required whenever `capabilities.tools` is non-empty.

---

## 14. Security & Branding Rules

### Security Requirements

1. **No real secrets** — Never embed API keys, tokens, or passwords in any file. Declare env var names only.
2. **`shell: false` everywhere** — All subprocess calls use `execFile`/`spawn` with `shell: false`.
3. **No shell metacharacters** — No `;`, `&`, `|`, `` ` ``, `$`, `<`, `>`, `(`, `)` in any `argv` array.
4. **Safe relative paths** — No `..`, no leading `/` or `\`, no empty segments in `install.files`.
5. **Least-privilege permissions** — Request only what your connector actually needs.
6. **Disclose risks** — Put ToS warnings, unofficial-API disclaimers in the `notice` field.

### Branding Rules

- **Zero competitor branding** — Do not reference third-party competitor agent names in code, comments, or docs.
- Julius connectors are **original, native integrations** for the Julius ecosystem.

---

## Checklist Before Submitting

Use this checklist before opening your PR:

- [ ] `connector.json` has all required fields with valid values
- [ ] `id` matches `/^[a-z0-9][a-z0-9_-]{1,48}$/`
- [ ] `version` is valid semver (`x.y.z`)
- [ ] `trust_tier` is `"community"`
- [ ] `install.files` lists every file in the package (including `connector.json`)
- [ ] No `node_modules` in `install.files`
- [ ] `permissions` follow least-privilege principle
- [ ] No hardcoded secrets in any file
- [ ] No shell metacharacters in `argv` arrays
- [ ] `src/worker.ts` uses `shell: false` for all subprocesses
- [ ] `smoke-test.ts` exits `0`
- [ ] Linked and tested in local Julius
- [ ] `SKILL.md` explains when and how to use the connector (for `skill`/`bundle`)
- [ ] `README.md` added for contributor context
- [ ] No competitor branding anywhere
- [ ] `notice` field includes any ToS/disclaimer warnings
- [ ] `index.json` rebuilt (`npm run build-index` / `npm run check-index` passes)
- [ ] PR follows the template

---

> [!TIP]
> **Need help?** Open an issue on [github.com/adavidjulius/julius-connector](https://github.com/adavidjulius/julius-connector) with the label `help` and include your `connector.json` + smoke test output.

**Happy building!** 🚀 Every connector you contribute makes Julius more powerful for the entire community.
