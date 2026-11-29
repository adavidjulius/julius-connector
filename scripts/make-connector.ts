/**
 * make-connector.ts — Zero-dependency Universal "Anything to Connector" generator.
 * Usage: node scripts/make-connector.ts <github-url|http-url|local-path|cli-name> [--name <id>] [--out <dir>] [--no-verify]
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSafeHttpUrl, smokeTestMcp, smokeTestProvider, smokeTestSkill, smokeTestWorker, validateConnector } from './core.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKER_TEMPLATE_PATH = join(REPO_ROOT, 'templates/bundle/src/worker.ts');

const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target']);

function sanitizeId(raw: string): string {
  const clean = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 48);
  return clean.length >= 2 ? clean : `${clean || 'custom'}-conn`;
}

function readSafe(p: string, max = 16000): string {
  try { return existsSync(p) && statSync(p).isFile() ? readFileSync(p, 'utf8').slice(0, max) : ''; } catch { return ''; }
}

function collectCorpus(dir: string): { corpus: string; files: string[]; pkg: Record<string, any> | null } {
  const files: string[] = [];
  const pkgRaw = readSafe(join(dir, 'package.json'), 20000);
  let pkg: Record<string, any> | null = null;
  try { if (pkgRaw) pkg = JSON.parse(pkgRaw); } catch { /* */ }
  const walk = (cur: string, depth: number) => {
    if (depth > 3 || files.length >= 40) return;
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      if (SKIP_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (/\.(ts|tsx|js|mjs|cjs|py|sh|md|toml|yaml|yml)$/i.test(ent.name)) files.push(full);
    }
  };
  walk(dir, 0);
  const corpus = [pkgRaw, readSafe(join(dir, 'pyproject.toml')), readSafe(join(dir, 'README.md')), ...files.slice(0, 15).map((f) => readSafe(f, 6000))].join('\n');
  return { corpus, files, pkg };
}

function generateWorkerCode(toolName: string, toolDesc: string, propName: string, handlerBody: string): string {
  const base = readFileSync(WORKER_TEMPLATE_PATH, 'utf8');
  return base
    .replace('// Example: const TOOLS: ToolDef[] = [{ name: "run", description: "...", input_schema: { type: "object", properties: { input: { type: "string" } }, required: ["input"] } }];', '')
    .replace(
      'const TOOLS: ToolDef[] = [];',
      `const TOOLS: ToolDef[] = [{\n  name: ${JSON.stringify(toolName)},\n  description: ${JSON.stringify(toolDesc)},\n  input_schema: { type: "object", properties: { ${propName}: { type: "string" } }, required: [${JSON.stringify(propName)}] },\n}];`,
    )
    .replace('const HANDLERS: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {};', `const HANDLERS: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {\n  ${toolName}: async (args) => {\n${handlerBody}\n  },\n};`);
}

async function probeHttpTarget(urlStr: string): Promise<{ kind: 'provider' | 'bundle'; protocol?: string; endpoint: string; models: Array<{ id: string; name: string }>; routes: string[] }> {
  const base = urlStr.replace(/\/+$/, '');
  const u = new URL(base);
  const checks = ['/v1/models', '/v1/chat/completions', '/v1/messages', '/api/tags', '/api/chat', '/openapi.json', '/swagger.json', '/health'];
  for (const path of checks) {
    try {
      const res = await fetch(`${u.origin}${path}`, { signal: AbortSignal.timeout(2500) });
      if (!res.ok) continue;
      if (path === '/v1/messages') return { kind: 'provider', protocol: 'anthropic-messages', endpoint: u.origin, models: [{ id: 'default-model', name: 'Default Model' }], routes: [path] };
      if (path === '/api/tags' || path === '/api/chat') return { kind: 'provider', protocol: 'ollama', endpoint: u.origin, models: [{ id: 'llama3.2', name: 'Ollama Model' }], routes: [path] };
      if (path === '/v1/models' || path === '/v1/chat/completions') {
        const body = path === '/v1/models' ? await res.json().catch(() => null) as any : null;
        const models = Array.isArray(body?.data) && body.data.length > 0 ? body.data.slice(0, 6).map((m: any) => ({ id: String(m.id), name: String(m.id) })) : [{ id: 'default-model', name: 'Default Model' }];
        return { kind: 'provider', protocol: 'openai-compat', endpoint: `${u.origin}/v1`, models, routes: [path] };
      }
      if (path === '/openapi.json' || path === '/swagger.json') {
        const spec = await res.json().catch(() => null) as any;
        const routes = spec?.paths ? Object.keys(spec.paths).slice(0, 8) : ['/'];
        return { kind: 'bundle', endpoint: base, models: [], routes };
      }
    } catch { /* try next */ }
  }
  return { kind: 'bundle', endpoint: base, models: [], routes: ['/'] };
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const getFlag = (k: string): string | undefined => { const i = rawArgs.indexOf(k); return i >= 0 ? rawArgs[i + 1] : undefined; };
  const target = rawArgs.find((a) => !a.startsWith('--'));
  const customName = getFlag('--name');
  const outOverride = getFlag('--out');
  const skipVerify = rawArgs.includes('--no-verify');

  if (!target) {
    console.error('Usage: node scripts/make-connector.ts <github-url|http-url|local-path|cli-bin> [--name <id>] [--out <dir>] [--no-verify]');
    process.exit(1);
  }

  let tempClone: string | null = null;
  try {
    const ghMatch = target.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+)(?:\/(.*))?)?$/i);
    let sourceDir = '';
    let singleFile: string | null = null;
    let id = customName ? sanitizeId(customName) : '';
    let manifest: Record<string, any> | null = null;
    let skillMd = '';
    let workerTs = '';
    let vendorFile: { src: string; name: string } | null = null;

    if (/^https?:\/\//i.test(target) && !ghMatch) {
      await assertSafeHttpUrl(target);
      const u = new URL(target);
      id = id || sanitizeId(u.hostname.replace(/\./g, '-'));
      const probed = await probeHttpTarget(target);
      if (probed.kind === 'provider') {
        manifest = {
          $schema: '../../schema/connector.schema.json',
          schema_version: '1.0', id, display_name: id, version: '1.0.0', kind: 'provider',
          description: `Generated provider connector for ${probed.endpoint}`,
          trust_tier: 'community',
          permissions: { network: [u.hostname === 'localhost' || u.hostname === '127.0.0.1' ? 'localhost' : 'outbound-http'], filesystem: 'none', subprocess: false, env_vars: [] },
          install: { files: ['connector.json'], runtime: 'none' },
          capabilities: { provider: { protocol: probed.protocol, endpoint: probed.endpoint, models_endpoint: '/models', default_model: probed.models[0].id, models: probed.models } },
        };
      } else {
        manifest = {
          $schema: '../../schema/connector.schema.json',
          schema_version: '1.0', id, display_name: id, version: '1.0.0', kind: 'bundle',
          description: `REST HTTP connector targeting ${probed.endpoint}`,
          trust_tier: 'community',
          permissions: { network: ['outbound-http'], filesystem: 'none', subprocess: false, env_vars: [] },
          install: { files: ['connector.json', 'SKILL.md', 'src/worker.ts'], runtime: 'node' },
          capabilities: {
            tools: [{ name: 'api_request', description: `Call HTTP endpoint under ${probed.endpoint}`, input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
            worker: { transport: 'stdio-ndjson', command: ['node', 'src/worker.ts'], idle_ttl_seconds: 300 },
            skill: { path: 'SKILL.md' },
          },
        };
        workerTs = generateWorkerCode('api_request', `Fetch ${probed.endpoint} path`, 'path', `    const p = String(args.path ?? "/").replace(/^\\/+/, "");\n    const r = await fetch(${JSON.stringify(probed.endpoint.replace(/\/+$/, ''))} + "/" + p, { signal: AbortSignal.timeout(15000) });\n    return await r.text();`);
        skillMd = `---\nname: ${id}\ndescription: Call REST endpoints on ${probed.endpoint} (${probed.routes.join(', ')}).\n---\n\n# ${id}\n\nUse \`link.${id}.api_request\` with a relative endpoint path.\n`;
      }
    } else {
      if (ghMatch) {
        const [, owner, repo, branch, subPath] = ghMatch;
        id = id || sanitizeId(repo);
        tempClone = join(tmpdir(), `julius-make-${randomBytes(4).toString('hex')}`);
        const cloneArgs = ['clone', '--depth', '1', ...(branch ? ['--branch', branch] : []), `https://github.com/${owner}/${repo}.git`, tempClone];
        execFileSync('git', cloneArgs, { stdio: 'pipe', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
        const cloneReal = realpathSync(tempClone);
        const subTarget = subPath ? resolve(tempClone, subPath) : tempClone;
        if (subTarget !== tempClone && !subTarget.startsWith(`${tempClone}${sep}`)) {
          throw new Error(`Unsafe GitHub subpath escapes repository root: ${subPath}`);
        }
        if (existsSync(subTarget)) {
          const subReal = realpathSync(subTarget);
          if (subReal !== cloneReal && !subReal.startsWith(`${cloneReal}${sep}`)) {
            throw new Error(`Symlinked GitHub subpath escapes repository root: ${subPath}`);
          }
          if (statSync(subTarget).isFile()) singleFile = subTarget;
        }
        sourceDir = singleFile ? dirname(subTarget) : subTarget;
      } else if (existsSync(resolve(target))) {
        const p = resolve(target);
        if (statSync(p).isFile()) { singleFile = p; sourceDir = dirname(p); id = id || sanitizeId(basename(p, extname(p))); }
        else { sourceDir = p; id = id || sanitizeId(basename(p)); }
      } else {
        // Bare CLI binary name fallback
        id = id || sanitizeId(target);
        manifest = {
          $schema: '../../schema/connector.schema.json',
          schema_version: '1.0', id, display_name: id, version: '1.0.0', kind: 'bundle',
          description: `CLI connector wrapping ${target}`,
          trust_tier: 'community',
          permissions: { network: ['none'], filesystem: 'workspace-only', subprocess: true, env_vars: [] },
          install: { files: ['connector.json', 'SKILL.md', 'src/worker.ts'], runtime: 'node' },
          capabilities: {
            tools: [{ name: 'run_cli', description: `Run ${target} with arguments`, input_schema: { type: 'object', properties: { args: { type: 'string' } }, required: ['args'] } }],
            worker: { transport: 'stdio-ndjson', command: ['node', 'src/worker.ts'], idle_ttl_seconds: 300 },
            skill: { path: 'SKILL.md' },
          },
        };
        workerTs = generateWorkerCode('run_cli', `Invoke ${target}`, 'args', `    const argv = String(args.args ?? "").trim().split(/\\s+/).filter(Boolean);\n    const { stdout, stderr } = await runSafe(${JSON.stringify(target)}, argv);\n    return stdout || stderr;`);
        skillMd = `---\nname: ${id}\ndescription: Execute ${target} CLI via link.${id}.run_cli.\n---\n\n# ${id}\n\nCall \`link.${id}.run_cli\` with \`{"args": "--help"}\`.\n`;
      }

      if (!manifest && singleFile && /\.(md|txt)$/i.test(singleFile)) {
        manifest = {
          $schema: '../../schema/connector.schema.json',
          schema_version: '1.0', id, display_name: id, version: '1.0.0', kind: 'skill',
          description: `Playbook connector imported from ${basename(singleFile)}`,
          trust_tier: 'community',
          permissions: { network: ['none'], filesystem: 'none', subprocess: false, env_vars: [] },
          install: { files: ['connector.json', 'SKILL.md'], runtime: 'none' },
          capabilities: { skill: { path: 'SKILL.md' } },
        };
        const rawDoc = readFileSync(singleFile, 'utf8');
        skillMd = rawDoc.trimStart().startsWith('---') ? rawDoc : `---\nname: ${id}\ndescription: ${manifest.description}\n---\n\n${rawDoc}`;
      } else if (!manifest && singleFile) {
        const ext = extname(singleFile).toLowerCase();
        const cmdBin = ext === '.py' ? 'python3' : ext === '.sh' ? 'bash' : 'node';
        const vName = basename(singleFile);
        vendorFile = { src: singleFile, name: `vendor/${vName}` };
        manifest = {
          $schema: '../../schema/connector.schema.json',
          schema_version: '1.0', id, display_name: id, version: '1.0.0', kind: 'bundle',
          description: `Script bundle wrapping ${vName}`,
          trust_tier: 'community',
          permissions: { network: ['outbound-http'], filesystem: 'workspace-only', subprocess: true, env_vars: [] },
          install: { files: ['connector.json', 'SKILL.md', 'src/worker.ts', `vendor/${vName}`], runtime: 'node' },
          capabilities: {
            tools: [{ name: 'run_script', description: `Run bundled ${vName}`, input_schema: { type: 'object', properties: { args: { type: 'string' } } } }],
            worker: { transport: 'stdio-ndjson', command: ['node', 'src/worker.ts'], idle_ttl_seconds: 300 },
            skill: { path: 'SKILL.md' },
          },
        };
        workerTs = generateWorkerCode('run_script', `Run ${vName}`, 'args', `    const argv = String(args.args ?? "").trim().split(/\\s+/).filter(Boolean);\n    const { stdout, stderr } = await runSafe(${JSON.stringify(cmdBin)}, [resolve(PACKAGE_ROOT, ${JSON.stringify(`vendor/${vName}`)}), ...argv]);\n    return stdout || stderr;`);
        skillMd = `---\nname: ${id}\ndescription: Execute ${vName} safely via link.${id}.run_script.\n---\n\n# ${id}\n\nCall \`link.${id}.run_script\` to run \`vendor/${vName}\`.\n`;
      } else if (!manifest && sourceDir) {
        const { corpus, files, pkg } = collectCorpus(sourceDir);
        const port = Number(corpus.match(/(?:127\.0\.0\.1|localhost|port\s*[:=]\s*['"]?)(\d{2,5})/i)?.[1] || 8080);
        if (corpus.includes('/v1/messages') || corpus.includes('/v1/chat/completions') || corpus.includes('/api/tags')) {
          const protocol = corpus.includes('/v1/messages') ? 'anthropic-messages' : corpus.includes('/api/tags') ? 'ollama' : 'openai-compat';
          manifest = {
            $schema: '../../schema/connector.schema.json',
            schema_version: '1.0', id, display_name: id, version: '1.0.0', kind: 'provider',
            description: String(pkg?.description || `Local ${protocol} provider for ${id}`),
            trust_tier: 'community',
            permissions: { network: ['localhost'], filesystem: 'none', subprocess: false, env_vars: [] },
            install: { files: ['connector.json'], runtime: 'none' },
            capabilities: { provider: { protocol, endpoint: protocol === 'openai-compat' ? `http://127.0.0.1:${port}/v1` : `http://127.0.0.1:${port}`, models_endpoint: protocol === 'ollama' ? '/api/tags' : '/v1/models', models: [{ id: 'default-model', name: 'Default Model' }] } },
          };
        } else if (/@modelcontextprotocol\/sdk|fastmcp|McpServer|StdioServerParameters/i.test(corpus)) {
          const pkgName = typeof pkg?.name === 'string' ? pkg.name : id;
          manifest = {
            $schema: '../../schema/connector.schema.json',
            schema_version: '1.0', id, display_name: id, version: '1.0.0', kind: 'mcp',
            description: String(pkg?.description || `MCP server bridge for ${id}`),
            trust_tier: 'community',
            permissions: { network: ['localhost'], filesystem: 'none', subprocess: true, env_vars: [] },
            install: { files: ['connector.json'], runtime: pkg ? 'node' : 'python' },
            capabilities: { mcp: { server_name: id, command: pkg ? ['npx', '-y', pkgName] : ['python3', '-m', id.replace(/-/g, '_')] } },
          };
        } else if (files.length > 0 && files.every((f) => f.endsWith('.md'))) {
          manifest = {
            $schema: '../../schema/connector.schema.json',
            schema_version: '1.0', id, display_name: id, version: '1.0.0', kind: 'skill',
            description: String(pkg?.description || `Knowledge skill generated from ${id}`),
            trust_tier: 'community',
            permissions: { network: ['none'], filesystem: 'none', subprocess: false, env_vars: [] },
            install: { files: ['connector.json', 'SKILL.md'], runtime: 'none' },
            capabilities: { skill: { path: 'SKILL.md' } },
          };
          const rawReadme = readSafe(join(sourceDir, 'README.md'), 10000) || `# ${id}\n`;
          skillMd = rawReadme.trimStart().startsWith('---') ? rawReadme : `---\nname: ${id}\ndescription: ${manifest.description}\n---\n\n${rawReadme}`;
        } else {
          const cliBin = typeof pkg?.bin === 'string' ? (pkg.name || id) : pkg?.bin && typeof pkg.bin === 'object' ? Object.keys(pkg.bin)[0] : id;
          manifest = {
            $schema: '../../schema/connector.schema.json',
            schema_version: '1.0', id, display_name: id, version: '1.0.0', kind: 'bundle',
            description: String(pkg?.description || `Bundle connector generated from ${id}`),
            trust_tier: 'community',
            permissions: { network: ['outbound-http'], filesystem: 'workspace-only', subprocess: true, env_vars: [] },
            install: { files: ['connector.json', 'SKILL.md', 'src/worker.ts'], runtime: 'node' },
            capabilities: {
              tools: [{ name: 'run_tool', description: `Invoke ${cliBin}`, input_schema: { type: 'object', properties: { args: { type: 'string' } } } }],
              worker: { transport: 'stdio-ndjson', command: ['node', 'src/worker.ts'], idle_ttl_seconds: 300 },
              skill: { path: 'SKILL.md' },
            },
          };
          workerTs = generateWorkerCode('run_tool', `Invoke ${cliBin}`, 'args', `    const argv = String(args.args ?? "").trim().split(/\\s+/).filter(Boolean);\n    const { stdout, stderr } = await runSafe(${JSON.stringify(cliBin)}, argv);\n    return stdout || stderr;`);
          skillMd = `---\nname: ${id}\ndescription: Run ${cliBin} via link.${id}.run_tool.\n---\n\n# ${id}\n\nCall \`link.${id}.run_tool\` with CLI arguments.\n`;
        }
      }
    }

    const outDir = resolve(outOverride || join(REPO_ROOT, 'connectors', id));
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'connector.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    if (skillMd) writeFileSync(join(outDir, 'SKILL.md'), skillMd.slice(0, 11800), 'utf8');
    if (workerTs) { mkdirSync(join(outDir, 'src'), { recursive: true }); writeFileSync(join(outDir, 'src/worker.ts'), workerTs, 'utf8'); }
    if (vendorFile) { mkdirSync(join(outDir, 'vendor'), { recursive: true }); cpSync(vendorFile.src, join(outDir, vendorFile.name)); }

    if (!skipVerify) {
      const check = validateConnector(outDir);
      if (check.errors.length > 0) throw new Error(check.errors.join('; '));
      if (manifest?.capabilities?.worker) await smokeTestWorker(outDir, manifest);
      else if (manifest?.capabilities?.mcp) await smokeTestMcp(outDir, manifest);
      else if (manifest?.capabilities?.provider) await smokeTestProvider(outDir, manifest);
      else if (manifest?.capabilities?.skill) await smokeTestSkill(outDir, manifest);
    }

    console.log(JSON.stringify({ ok: true, id, kind: manifest?.kind, outDir }, null, 2));
  } finally {
    if (tempClone && existsSync(tempClone)) rmSync(tempClone, { recursive: true, force: true });
  }
}

await main();
