/**
 * build-index.ts — Generates index.json (legacy-compatible) and index.min.json
 * with SHA-256 digests and commit SHA pinning. Supports --check mode.
 */
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateAllConnectors } from './core.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONNECTORS_DIR = join(REPO_ROOT, 'connectors');
const INDEX_PATH = join(REPO_ROOT, 'index.json');
const INDEX_MIN_PATH = join(REPO_ROOT, 'index.min.json');
const checkMode = process.argv.includes('--check');

const { errors, entries } = validateAllConnectors(CONNECTORS_DIR);
if (errors.length > 0) {
  console.error('Cannot build index due to validation errors:');
  errors.forEach((e) => console.error(`  - ${e}`));
  process.exit(1);
}

let commit = process.env.GITHUB_SHA || 'main';
if (!process.env.GITHUB_SHA) {
  try {
    commit = execSync('git rev-parse HEAD', { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch { /* fallback to main */ }
}

const sorted = [...entries].sort((a, b) => a.id.localeCompare(b.id));

const minPayload = {
  schema_version: '1.0',
  repo: 'adavidjulius/julius-connector',
  commit,
  generated_at: new Date().toISOString(),
  count: sorted.length,
  connectors: sorted,
};

const legacyPayload = {
  schema_version: '1.0',
  repository: 'julius-connector',
  connectors: sorted.map((e) => ({
    id: e.id,
    display_name: e.display_name,
    version: e.version,
    kind: e.kind,
    description: e.description,
    aliases: e.aliases,
    tags: e.tags,
    trust_tier: e.trust_tier,
    ...(e.notice ? { notice: e.notice } : {}),
    manifest_path: `${e.path}/connector.json`,
    files: Object.fromEntries(Object.entries(e.files).map(([k, v]) => [k, v.sha256])),
  })),
};

const stripVolatile = (raw: string): string => {
  const obj = JSON.parse(raw) as Record<string, unknown>;
  delete obj.generated_at;
  delete obj.commit;
  return JSON.stringify(obj);
};

if (checkMode) {
  for (const [p, expected] of [
    [INDEX_PATH, JSON.stringify(legacyPayload)],
    [INDEX_MIN_PATH, stripVolatile(JSON.stringify(minPayload))],
  ] as const) {
    if (!existsSync(p)) {
      console.error(`${p} is missing. Run: node scripts/build-index.ts`);
      process.exit(1);
    }
    if (stripVolatile(readFileSync(p, 'utf8')) !== stripVolatile(expected)) {
      console.error(`${p} is out of date. Run: node scripts/build-index.ts`);
      process.exit(1);
    }
  }
  console.log(`index.json + index.min.json are up to date (${sorted.length} connector(s)).`);
} else {
  writeFileSync(INDEX_PATH, JSON.stringify(legacyPayload, null, 2) + '\n', 'utf8');
  writeFileSync(INDEX_MIN_PATH, JSON.stringify(minPayload) + '\n', 'utf8');
  console.log(`Wrote index.json + index.min.json (${sorted.length} connector(s), commit ${commit.slice(0, 8)}).`);
}
