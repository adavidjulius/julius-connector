/**
 * verify.ts — Universal single-command connector verifier.
 * Usage: node scripts/verify.ts <pkg-dir> | --changed | --all
 */
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { smokeTestMcp, smokeTestProvider, smokeTestSkill, smokeTestWorker, validateConnector } from './core.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONNECTORS_DIR = join(REPO_ROOT, 'connectors');
const TEMPLATES_DIR = join(REPO_ROOT, 'templates');

interface VerifyReport {
  id: string;
  passed: boolean;
  errors: string[];
  smoke?: string;
  tools?: string[];
  totalBytes?: number;
  schemaTokens?: number;
}

async function verifyOne(pkgDir: string, dirName?: string): Promise<VerifyReport> {
  const result = validateConnector(pkgDir, dirName);
  const report: VerifyReport = {
    id: result.manifest?.id || dirName || 'unknown',
    passed: result.errors.length === 0,
    errors: [...result.errors],
    totalBytes: result.totalBytes,
    schemaTokens: result.estimatedSchemaTokens,
  };
  if (result.errors.length > 0) return report;

  try {
    if (result.manifest.capabilities?.worker) {
      const r = await smokeTestWorker(pkgDir, result.manifest);
      report.smoke = r.status;
      report.tools = r.tools;
    } else if (result.manifest.capabilities?.skill) {
      report.smoke = (await smokeTestSkill(pkgDir, result.manifest)).status;
    } else if (result.manifest.capabilities?.provider) {
      report.smoke = (await smokeTestProvider(pkgDir, result.manifest)).status;
    } else if (result.manifest.capabilities?.mcp) {
      const mcp = await smokeTestMcp(pkgDir, result.manifest);
      report.smoke = mcp.status;
      if (mcp.tools) report.tools = mcp.tools;
    }
  } catch (err) {
    report.passed = false;
    report.errors.push(`Smoke test failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return report;
}

function listAllConnectors(): Array<{ dir: string; name?: string }> {
  if (!existsSync(CONNECTORS_DIR)) return [];
  return readdirSync(CONNECTORS_DIR)
    .filter((n) => statSync(join(CONNECTORS_DIR, n)).isDirectory())
    .sort()
    .map((d) => ({ dir: join(CONNECTORS_DIR, d), name: d }));
}

function validateTemplates(): string[] {
  const errs: string[] = [];
  if (!existsSync(TEMPLATES_DIR)) return errs;
  for (const name of readdirSync(TEMPLATES_DIR).sort()) {
    const dir = join(TEMPLATES_DIR, name);
    if (!statSync(dir).isDirectory()) continue;
    const manifestPath = join(dir, 'connector.json');
    if (!existsSync(manifestPath)) { errs.push(`templates/${name}: missing connector.json`); continue; }
    try {
      const tmpl = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
      if (tmpl.schema_version !== '1.0') errs.push(`templates/${name}: schema_version must be "1.0"`);
      if (tmpl.kind !== name) errs.push(`templates/${name}: kind must equal "${name}"`);
    } catch {
      errs.push(`templates/${name}: invalid JSON`);
    }
  }
  return errs;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const isAll = args.includes('--all');
  const isChanged = args.includes('--changed');
  const positionals = args.filter((a) => !a.startsWith('--'));

  let targets: Array<{ dir: string; name?: string }> = [];
  if (isAll) {
    targets = listAllConnectors();
  } else if (isChanged) {
    try {
      const diff = execSync('git diff --name-only origin/main...HEAD', { cwd: REPO_ROOT, encoding: 'utf8' });
      const changed = new Set<string>();
      for (const line of diff.split('\n')) {
        const match = line.match(/^connectors\/([^/]+)\//);
        if (match && existsSync(join(CONNECTORS_DIR, match[1]))) changed.add(match[1]);
      }
      targets = diff.includes('scripts/') || diff.includes('schema/') ? listAllConnectors() : [...changed].sort().map((d) => ({ dir: join(CONNECTORS_DIR, d), name: d }));
    } catch {
      targets = listAllConnectors();
    }
  } else if (positionals.length > 0) {
    targets = positionals.map((p) => ({ dir: resolve(p) }));
  } else {
    console.error('Usage: node scripts/verify.ts <pkg-dir> | --changed | --all');
    process.exit(1);
  }

  const templateErrors = isAll || isChanged ? validateTemplates() : [];
  if (targets.length === 0 && templateErrors.length === 0) {
    console.log('No connectors to verify.');
    process.exit(0);
  }

  const reports: VerifyReport[] = [];
  let anyFailed = templateErrors.length > 0;
  templateErrors.forEach((e) => console.error(`  ✗ ${e}`));

  for (const t of targets) {
    const report = await verifyOne(t.dir, t.name);
    reports.push(report);
    if (!report.passed) anyFailed = true;
    console.log(`  ${report.passed ? '✓' : '✗'} ${report.id}${report.smoke ? ` (${report.smoke})` : ''}`);
    report.errors.forEach((e) => console.error(`    - ${e}`));
  }

  console.log('\n' + JSON.stringify({ passed: !anyFailed, count: reports.length, reports }, null, 2));
  process.exit(anyFailed ? 1 : 0);
}

await main();
