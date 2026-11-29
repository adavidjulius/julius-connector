/**
 * new-connector.ts — Stamps out a minimal connector from templates.
 * Usage: node scripts/new-connector.ts <provider|mcp|bundle|skill> <id>
 * Zero npm dependencies. Runs on Node 22.18+ natively.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');
const TEMPLATES_DIR = join(REPO_ROOT, 'templates');
const CONNECTORS_DIR = join(REPO_ROOT, 'connectors');

const ID_RE = /^[a-z0-9][a-z0-9_-]{1,48}$/;
const VALID_KINDS = new Set(['provider', 'mcp', 'bundle', 'skill']);

function main(): void {
  const [kind, id] = process.argv.slice(2);

  if (!kind || !VALID_KINDS.has(kind)) {
    console.error(`Usage: node scripts/new-connector.ts <${[...VALID_KINDS].join('|')}> <id>`);
    process.exit(1);
  }
  if (!id || !ID_RE.test(id)) {
    console.error(`Invalid connector id: "${id ?? ''}". Must match /^[a-z0-9][a-z0-9_-]{1,48}$/`);
    process.exit(1);
  }

  const targetDir = join(CONNECTORS_DIR, id);
  if (existsSync(targetDir)) {
    console.error(`Directory already exists: connectors/${id}/`);
    process.exit(1);
  }

  const templateDir = join(TEMPLATES_DIR, kind);
  if (!existsSync(templateDir)) {
    console.error(`Template not found: templates/${kind}/`);
    process.exit(1);
  }

  // Copy template
  cpSync(templateDir, targetDir, { recursive: true });

  // Patch connector.json with the given id
  const manifestPath = join(targetDir, 'connector.json');
  if (existsSync(manifestPath)) {
    let content = readFileSync(manifestPath, 'utf8');
    const manifest = JSON.parse(content);
    manifest.id = id;
    manifest.display_name = id.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    manifest.trust_tier = 'community';
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  }

  // Patch SKILL.md if present
  const skillPath = join(targetDir, 'SKILL.md');
  if (existsSync(skillPath)) {
    let content = readFileSync(skillPath, 'utf8');
    content = content.replace(/name:\s*\S+/m, `name: ${id}`);
    writeFileSync(skillPath, content, 'utf8');
  }

  console.log(`Created connectors/${id}/ from templates/${kind}/`);
  console.log(`Next: edit connector.json + SKILL.md, then run: node scripts/verify.ts connectors/${id}`);
}

main();
