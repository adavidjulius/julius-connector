import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const CONNECTORS_DIR = path.join(ROOT, 'connectors');
const TEMPLATES_DIR = path.join(ROOT, 'templates');

const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9]{20,}/,
  /sk-ant-[A-Za-z0-9_-]{20,}/,
  /ghp_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /nvapi-[A-Za-z0-9_-]{20,}/,
  /xox[baprs]-[0-9A-Za-z-]{10,}/,
  /AIza[0-9A-Za-z_-]{35}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

const WINDOWS_CMD_BINS = new Set(['npm', 'npx', 'pnpm', 'yarn', 'tsx']);

interface WorkerRpcClient {
  request: (payload: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, any>>;
  close: () => Promise<number | null>;
}

function startWorkerClient(command: string[], cwd: string): WorkerRpcClient {
  const [rawBin, ...args] = command;
  const bin =
    rawBin === 'node'
      ? process.execPath
      : process.platform === 'win32' && WINDOWS_CMD_BINS.has(rawBin)
        ? `${rawBin}.cmd`
        : rawBin;
  const child = spawn(bin, args, {
    cwd,
    shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  const pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  const exitPromise = new Promise<number | null>((resolve) => {
    child.on('exit', (code) => resolve(code));
  });

  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nlIdx: number;
    while ((nlIdx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nlIdx).trim();
      stdoutBuf = stdoutBuf.slice(nlIdx + 1);
      if (!line) continue;
      let parsed: Record<string, any>;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        for (const [id, waiter] of pending.entries()) {
          clearTimeout(waiter.timer);
          pending.delete(id);
          waiter.reject(new Error(`Invalid JSON line from worker (${line}): ${String(err)}`));
        }
        return;
      }
      const id = String(parsed.id ?? '');
      const waiter = pending.get(id);
      if (waiter) {
        clearTimeout(waiter.timer);
        pending.delete(id);
        waiter.resolve(parsed);
      }
    }
  });

  child.on('error', (err) => {
    for (const [id, waiter] of pending.entries()) {
      clearTimeout(waiter.timer);
      pending.delete(id);
      waiter.reject(new Error(`Worker process error: ${err.message}\n${stderrBuf}`));
    }
  });

  return {
    request(payload: Record<string, unknown>, timeoutMs = 10000): Promise<Record<string, any>> {
      const id = String(payload.id ?? '');
      assert.ok(id, 'Worker request requires non-empty id');
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for worker response id=${id}. stderr=${stderrBuf}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(JSON.stringify(payload) + '\n');
      });
    },
    async close(): Promise<number | null> {
      const resp = await this.request({ id: 'shutdown-1', method: 'shutdown' }, 5000);
      assert.equal(resp.ok, true, `shutdown failed: ${JSON.stringify(resp)}`);
      const code = await Promise.race([
        exitPromise,
        new Promise<number | null>((_, reject) =>
          setTimeout(() => reject(new Error('Worker did not exit cleanly after shutdown')), 5000),
        ),
      ]);
      assert.equal(code, 0, `Worker exited with non-zero code ${String(code)}; stderr=${stderrBuf}`);
      return code;
    },
  };
}

function scanConnectorFiles(connectorDir: string, id: string, installFiles: string[]): void {
  const resolvedRoot = fs.realpathSync(path.resolve(connectorDir));
  for (const rel of installFiles) {
    assert.ok(!path.isAbsolute(rel) && !rel.split(/[\\/]/).includes('..'), `${id}: unsafe install path ${rel}`);
    assert.ok(!rel.includes('node_modules'), `${id}: node_modules disallowed in install.files (${rel})`);
    const full = path.resolve(resolvedRoot, rel);
    assert.ok(full.startsWith(resolvedRoot + path.sep), `${id}: path escape detected for ${rel}`);
    assert.ok(fs.existsSync(full), `${id}: missing install file ${rel}`);
    const fullReal = fs.realpathSync(full);
    assert.ok(fullReal.startsWith(resolvedRoot + path.sep), `${id}: symlink escape detected for ${rel}`);

    const content = fs.readFileSync(full, 'utf8');
    for (const pattern of SECRET_PATTERNS) {
      assert.equal(pattern.test(content), false, `${id}: secret-like token detected in ${rel}`);
    }
    if (rel.endsWith('.ts') || rel.endsWith('.tsx') || rel.endsWith('.js') || rel.endsWith('.mjs') || rel.endsWith('.cjs')) {
      const codeOnly = content.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
      assert.equal(/\bshell\s*:\s*true\b/.test(codeOnly), false, `${id}: shell: true is forbidden (${rel})`);
      if (/(?:(?<![a-zA-Z0-9_.])exec(?:Sync)?|child_process\.exec(?:Sync)?)\s*\(/.test(codeOnly) && /node:child_process|['"]child_process['"]/.test(codeOnly)) {
        assert.fail(`${id}: shell exec/execSync is forbidden (${rel}); use execFile/execFileSync with shell: false`);
      }
    }
  }
}

async function verifyWebScrapingFunctional(client: WorkerRpcClient): Promise<void> {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url === '/docs') {
      res.end('<html><head><title>Docs</title></head><body><main><p>Reference Docs</p></main></body></html>');
      return;
    }
    res.end(
      '<html><head><title>Home</title><meta name="description" content="Smoke Desc"></head>' +
        '<body><div class="box"><div class="inner">Smoke Content</div></div>' +
        '<nav><a href="/docs#intro">Docs</a></nav></body></html>',
    );
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object', 'Failed to bind local test HTTP server');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const scrapeRes = await client.request({
      id: 'fn-scrape',
      method: 'call_tool',
      tool: 'scrape_url',
      args: { url: `${baseUrl}/`, selector: 'div.box' },
    });
    assert.equal(scrapeRes.ok, true, `scrape_url failed: ${JSON.stringify(scrapeRes)}`);
    assert.match(String(scrapeRes.data?.text ?? ''), /Smoke Content/);

    const domRes = await client.request({
      id: 'fn-dom',
      method: 'call_tool',
      params: {
        name: 'extract_dom',
        args: {
          url: `${baseUrl}/`,
          selectors: {
            desc: 'meta[name="description"]@content',
            links: 'nav a@href',
          },
        },
      },
    });
    assert.equal(domRes.ok, true, `extract_dom failed: ${JSON.stringify(domRes)}`);
    assert.deepEqual(domRes.data?.extracted?.desc, ['Smoke Desc']);
    assert.deepEqual(domRes.data?.extracted?.links, ['/docs#intro']);

    const crawlRes = await client.request({
      id: 'fn-crawl',
      method: 'call_tool',
      tool: 'crawl_site',
      args: { url: `${baseUrl}/`, max_pages: 4, max_depth: 1 },
    });
    assert.equal(crawlRes.ok, true, `crawl_site failed: ${JSON.stringify(crawlRes)}`);
    assert.equal(crawlRes.data?.crawled, 2);

    const ssrfRes = await client.request({
      id: 'fn-ssrf',
      method: 'call_tool',
      tool: 'scrape_url',
      args: { url: 'http://169.254.169.254/latest/meta-data/' },
    });
    assert.equal(ssrfRes.ok, false, 'Metadata SSRF target must be rejected');
  } finally {
    server.close();
  }
}

async function main(): Promise<void> {
  if (fs.existsSync(TEMPLATES_DIR)) {
    for (const entry of fs.readdirSync(TEMPLATES_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const tmplManifest = path.join(TEMPLATES_DIR, entry.name, 'connector.json');
      assert.ok(fs.existsSync(tmplManifest), `Missing connector.json in template ${entry.name}`);
      const tmpl = JSON.parse(fs.readFileSync(tmplManifest, 'utf8')) as Record<string, unknown>;
      assert.equal(tmpl.schema_version, '1.0', `Template ${entry.name} must declare schema_version "1.0"`);
      assert.equal(tmpl.kind, entry.name, `Template ${entry.name} kind must match directory name`);
    }
  }

  const dirs = fs
    .readdirSync(CONNECTORS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  assert.ok(dirs.length > 0, 'No connectors found in connectors/');

  for (const dirName of dirs) {
    const connectorDir = path.join(CONNECTORS_DIR, dirName);
    const manifestPath = path.join(connectorDir, 'connector.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, any>;
    const id = String(manifest.id || dirName);

    const installFiles: string[] = Array.isArray(manifest.install?.files) ? manifest.install.files : [];
    assert.ok(installFiles.includes('connector.json'), `${id}: install.files must include connector.json`);
    scanConnectorFiles(connectorDir, id, installFiles);

    if (manifest.capabilities?.skill?.path) {
      const skillRel = String(manifest.capabilities.skill.path);
      assert.ok(installFiles.includes(skillRel), `${id}: skill path ${skillRel} missing from install.files`);
      const skillText = fs.readFileSync(path.join(connectorDir, skillRel), 'utf8').trim();
      assert.ok(skillText.startsWith('---'), `${id}: ${skillRel} must start with YAML frontmatter`);
    }

    if (manifest.capabilities?.worker) {
      const cmd: string[] = manifest.capabilities.worker.command;
      assert.ok(Array.isArray(cmd) && cmd.length > 0, `${id}: worker.command must be non-empty`);
      const client = startWorkerClient(cmd, connectorDir);
      try {
        const ping = await client.request({ id: 'ping-1', method: 'ping' });
        assert.equal(ping.ok, true, `${id}: ping failed: ${JSON.stringify(ping)}`);

        const list = await client.request({ id: 'list-1', method: 'list_tools' });
        assert.equal(list.ok, true, `${id}: list_tools failed: ${JSON.stringify(list)}`);
        const returnedNames = new Set((list.data?.tools || []).map((t: any) => t.name));
        for (const declared of manifest.capabilities.tools || []) {
          assert.ok(
            returnedNames.has(declared.name),
            `${id}: list_tools missing declared tool ${declared.name}`,
          );
        }

        if (id === 'web_scraping') {
          await verifyWebScrapingFunctional(client);
        }
      } finally {
        await client.close();
      }
    }

    console.log(`SMOKE PASS: ${id} (${manifest.kind})`);
  }
}

await main();
