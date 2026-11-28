import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateAllConnectors } from './validate-registry.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');
const INDEX_PATH = join(REPO_ROOT, 'index.json');

const checkMode = process.argv.includes('--check');
const { errors, entries } = validateAllConnectors();
if (errors.length > 0) {
  console.error('Cannot build index.json due to validation errors:');
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

const payload = {
  schema_version: '1.0',
  repository: 'julius-connector',
  connectors: entries.sort((a, b) => a.id.localeCompare(b.id)),
};
const serialized = JSON.stringify(payload, null, 2) + '\n';

if (checkMode) {
  if (!existsSync(INDEX_PATH)) {
    console.error('index.json is missing. Run scripts/build-index.ts.');
    process.exit(1);
  }
  const existing = readFileSync(INDEX_PATH, 'utf8');
  if (existing !== serialized) {
    console.error('index.json is out of date. Run node scripts/build-index.ts.');
    process.exit(1);
  }
  console.log(`index.json is up to date (${entries.length} connector(s)).`);
} else {
  writeFileSync(INDEX_PATH, serialized, { encoding: 'utf8' });
  console.log(`Wrote index.json (${entries.length} connector(s)).`);
}
