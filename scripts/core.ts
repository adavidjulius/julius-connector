/**
 * core.ts — Single-source-of-truth Schema v1.0 validator, security scanner,
 * and live protocol verifier for julius-connector. Zero npm dependencies.
 */
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { dirname, join, relative, resolve, sep } from 'node:path';

const ID_RE = /^[a-z0-9][a-z0-9_-]{1,48}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,48}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHELL_META_RE = /[;&|`$<>()\r\n]/;

const VALID_KINDS = new Set(['provider', 'tool', 'mcp', 'skill', 'bundle']);
const VALID_TRUST = new Set(['official', 'verified', 'community']);
const VALID_RUNTIMES = new Set(['none', 'node', 'python', 'binary']);
const VALID_PROTOCOLS = new Set(['openai-compat', 'anthropic-messages', 'ollama']);
const VALID_NETWORK = new Set(['none', 'localhost', 'outbound-http']);
const VALID_FS = new Set(['none', 'workspace-only', 'read-only', 'host']);

const SECRET_PATTERNS = [
  /\bsk-[a-zA-Z0-9]{20,}\b/,
  /\bsk-ant-[a-zA-Z0-9_-]{20,}\b/,
  /\bghp_[a-zA-Z0-9]{36}\b/,
  /\bgithub_pat_[a-zA-Z0-9_]{20,}\b/,
  /\bnvapi-[a-zA-Z0-9_-]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

const BRANDING_RE = /\bclaude(?:\s+code)?\b/i;

export const MAX_TOTAL_BYTES = 250 * 1024;
export const MAX_SCHEMA_TOKENS = 2000;
export const MAX_SKILL_BYTES = 12 * 1024;

export interface ValidateResult {
  errors: string[];
  manifest: Record<string, any>;
  filesMap: Record<string, { sha256: string; bytes: number }>;
  totalBytes: number;
  estimatedSchemaTokens: number;
}

export interface ConnectorIndexEntry {
  id: string;
  display_name: string;
  version: string;
  kind: string;
  description: string;
  aliases: string[];
  tags: string[];
  homepage?: string;
  trust_tier: string;
  notice?: string | null;
  runtime: string;
  permissions: Record<string, unknown>;
  tools: string[];
  models: string[];
  total_bytes: number;
  estimated_schema_tokens: number;
  path: string;
  files: Record<string, { sha256: string; bytes: number }>;
}

export function sha256Hex(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function isSafeRelativePath(rel: string): boolean {
  if (!rel || typeof rel !== 'string') return false;
  if (rel.startsWith('/') || rel.startsWith('\\') || /^[A-Za-z]:/.test(rel)) return false;
  return !rel.replace(/\\/g, '/').split('/').some((p) => p === '..' || p === '');
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
    return h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
  } catch {
    return false;
  }
}

function isInsideDir(baseDirReal: string, targetPath: string): boolean {
  try {
    const real = realpathSync(targetPath);
    return real === baseDirReal || real.startsWith(`${baseDirReal}${sep}`);
  } catch {
    return false;
  }
}

function checkArgv(label: string, arr: unknown, errors: string[]): void {
  if (!Array.isArray(arr) || arr.length === 0) {
    errors.push(`${label} must be a non-empty string array`);
    return;
  }
  for (const item of arr) {
    if (typeof item !== 'string' || !item.trim()) errors.push(`${label} contains empty/non-string argument`);
    else if (SHELL_META_RE.test(item)) errors.push(`${label} contains shell metacharacter in "${item}"`);
  }
}

function checkCommandFilesListed(cmd: unknown, label: string, pkgDir: string, listed: Set<string>, errors: string[]): void {
  if (!Array.isArray(cmd)) return;
  for (let i = 1; i < cmd.length; i++) {
    const tok = cmd[i];
    if (typeof tok === 'string' && !tok.startsWith('-') && isSafeRelativePath(tok) && existsSync(join(pkgDir, tok)) && !listed.has(tok)) {
      errors.push(`${label} entrypoint "${tok}" must be listed in install.files`);
    }
  }
}

/** Validate manifest schema, file digests, anti-bloat budgets, and static security rules. */
export function validateConnector(pkgDir: string, dirName?: string): ValidateResult {
  const errors: string[] = [];
  const filesMap: Record<string, { sha256: string; bytes: number }> = {};
  let totalBytes = 0;
  let estimatedSchemaTokens = 0;

  const manifestPath = join(pkgDir, 'connector.json');
  if (!existsSync(manifestPath)) return { errors: ['connector.json missing'], manifest: {}, filesMap, totalBytes, estimatedSchemaTokens };

  let m: Record<string, any>;
  try {
    m = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (!m || typeof m !== 'object' || Array.isArray(m)) return { errors: ['connector.json must be a JSON object'], manifest: {}, filesMap, totalBytes, estimatedSchemaTokens };
  } catch (err) {
    return { errors: [`connector.json invalid JSON: ${err instanceof Error ? err.message : String(err)}`], manifest: {}, filesMap, totalBytes, estimatedSchemaTokens };
  }

  if (m.schema_version !== '1.0') errors.push(`schema_version must be "1.0" (got "${String(m.schema_version)}")`);
  if (typeof m.id !== 'string' || !ID_RE.test(m.id)) errors.push(`Invalid connector id: "${String(m.id)}"`);
  if (dirName && m.id !== dirName) errors.push(`Manifest id "${m.id}" must match directory name "${dirName}"`);
  if (typeof m.display_name !== 'string' || m.display_name.trim().length < 2 || m.display_name.length > 80) errors.push('display_name must be 2-80 chars');
  if (typeof m.version !== 'string' || !SEMVER_RE.test(m.version)) errors.push(`Invalid semver version: "${String(m.version)}"`);
  if (!VALID_KINDS.has(m.kind)) errors.push(`Invalid kind: "${String(m.kind)}"`);
  if (typeof m.description !== 'string' || m.description.trim().length < 5 || m.description.length > 400) errors.push('description must be 5-400 chars');
  if (!VALID_TRUST.has(m.trust_tier)) errors.push(`Invalid trust_tier: "${String(m.trust_tier)}"`);

  if (m.aliases !== undefined) {
    if (!Array.isArray(m.aliases)) errors.push('aliases must be an array');
    else m.aliases.forEach((a: unknown) => { if (typeof a !== 'string' || !ID_RE.test(a)) errors.push(`Invalid alias: "${String(a)}"`); });
  }
  if (m.tags !== undefined) {
    if (!Array.isArray(m.tags) || m.tags.some((t: unknown) => typeof t !== 'string' || !t.trim() || t.length > 40)) {
      errors.push('tags must be an array of non-empty strings (max 40 chars)');
    }
  }

  const perms = m.permissions;
  if (!perms || typeof perms !== 'object' || Array.isArray(perms)) {
    errors.push('permissions block is required');
  } else {
    if (!Array.isArray(perms.network) || perms.network.length === 0 || perms.network.some((n: unknown) => !VALID_NETWORK.has(String(n)))) {
      errors.push('permissions.network must be a non-empty array of none|localhost|outbound-http');
    }
    if (!VALID_FS.has(perms.filesystem)) errors.push(`Invalid permissions.filesystem: "${String(perms.filesystem)}"`);
    if (typeof perms.subprocess !== 'boolean') errors.push('permissions.subprocess must be boolean');
    if (!Array.isArray(perms.env_vars) || perms.env_vars.some((v: unknown) => typeof v !== 'string')) errors.push('permissions.env_vars must be string[]');
  }

  const install = m.install;
  const listed = new Set<string>();
  if (!install || typeof install !== 'object' || Array.isArray(install)) {
    errors.push('install block is required');
  } else {
    if (!VALID_RUNTIMES.has(install.runtime)) errors.push(`Invalid install.runtime: "${String(install.runtime)}"`);
    if (!Array.isArray(install.files) || install.files.length === 0) {
      errors.push('install.files must be a non-empty array');
    } else {
      if (!install.files.includes('connector.json')) errors.push('install.files must include "connector.json"');
      const pkgReal = realpathSync(pkgDir);
      for (const rel of install.files) {
        if (!isSafeRelativePath(rel)) { errors.push(`Unsafe path in install.files: "${String(rel)}"`); continue; }
        if (rel.includes('node_modules')) { errors.push(`node_modules disallowed in install.files: "${rel}"`); continue; }
        listed.add(rel);
        const full = join(pkgDir, rel);
        if (!existsSync(full) || !statSync(full).isFile()) errors.push(`Missing install file: "${rel}"`);
        else if (!isInsideDir(pkgReal, full)) errors.push(`Symlink escape detected: "${rel}"`);
        else {
          const bytes = statSync(full).size;
          filesMap[rel] = { sha256: sha256Hex(full), bytes };
          totalBytes += bytes;
        }
      }
    }
    if (install.bootstrap_cmd !== undefined) checkArgv('install.bootstrap_cmd', install.bootstrap_cmd, errors);
  }
  if (totalBytes > MAX_TOTAL_BYTES) errors.push(`Total install size ${totalBytes} bytes exceeds ${MAX_TOTAL_BYTES} byte budget`);

  const caps = m.capabilities;
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) {
    errors.push('capabilities block is required');
  } else {
    if (m.kind === 'provider' && !caps.provider) errors.push('provider connector requires capabilities.provider');
    if (caps.provider) {
      const p = caps.provider;
      if (!VALID_PROTOCOLS.has(p.protocol)) errors.push(`Invalid provider protocol: "${String(p.protocol)}"`);
      const ep = typeof p.endpoint === 'string' ? p.endpoint : (p.endpoint?.base_url || p.endpoint?.url || '');
      if (!ep || !/^https?:\/\//i.test(ep)) {
        errors.push('capabilities.provider.endpoint must be an http(s) URL');
      } else if (Array.isArray(perms?.network)) {
        const net = new Set<string>(perms.network);
        if (!isLoopbackUrl(ep) && !net.has('outbound-http')) errors.push('Remote provider endpoint requires "outbound-http" network permission');
        if (isLoopbackUrl(ep) && !net.has('localhost') && !net.has('outbound-http')) errors.push('Loopback provider endpoint requires "localhost" or "outbound-http" network permission');
      }
      if (!Array.isArray(p.models)) {
        errors.push('capabilities.provider.models must be an array');
      } else {
        for (const mod of p.models) {
          if (!mod || typeof mod.id !== 'string' || !mod.id.trim() || typeof mod.name !== 'string' || !mod.name.trim()) {
            errors.push('Each provider model must have non-empty id and name');
          }
        }
      }
      if (p.lifecycle?.start_command) checkArgv('provider.lifecycle.start_command', p.lifecycle.start_command, errors);
    }

    if (caps.tools !== undefined) {
      if (!Array.isArray(caps.tools)) errors.push('capabilities.tools must be an array');
      else {
        for (const t of caps.tools) {
          if (!t || typeof t.name !== 'string' || !TOOL_NAME_RE.test(t.name)) errors.push(`Invalid tool name: "${String(t?.name)}"`);
          if (!t || typeof t.description !== 'string' || !t.description.trim()) errors.push(`Tool "${String(t?.name)}" requires description`);
          if (!t || typeof t.input_schema !== 'object' || Array.isArray(t.input_schema)) errors.push(`Tool "${String(t?.name)}" requires object input_schema`);
        }
        estimatedSchemaTokens = Math.ceil(JSON.stringify(caps.tools).length / 4);
        if (estimatedSchemaTokens > MAX_SCHEMA_TOKENS) errors.push(`Tool schema ~${estimatedSchemaTokens} tokens exceeds ${MAX_SCHEMA_TOKENS} token budget`);
      }
    }

    if (m.kind === 'tool' && (!caps.tools?.length || !caps.worker)) errors.push('tool connector requires capabilities.tools and capabilities.worker');
    if (Array.isArray(caps.tools) && caps.tools.length > 0 && !caps.worker) errors.push('connectors with tools must define capabilities.worker');
    if (caps.worker) {
      if (caps.worker.transport !== 'stdio-ndjson') errors.push('worker.transport must be "stdio-ndjson"');
      checkArgv('worker.command', caps.worker.command, errors);
      checkCommandFilesListed(caps.worker.command, 'worker.command', pkgDir, listed, errors);
    }

    if (m.kind === 'mcp' && !caps.mcp) errors.push('mcp connector requires capabilities.mcp');
    if (caps.mcp) {
      if (typeof caps.mcp.server_name !== 'string' || !ID_RE.test(caps.mcp.server_name)) errors.push(`Invalid mcp.server_name: "${String(caps.mcp.server_name)}"`);
      checkArgv('mcp.command', caps.mcp.command, errors);
      checkCommandFilesListed(caps.mcp.command, 'mcp.command', pkgDir, listed, errors);
    }

    if (m.kind === 'skill' && !caps.skill) errors.push('skill connector requires capabilities.skill');
    if (caps.skill) {
      if (!isSafeRelativePath(caps.skill.path)) {
        errors.push(`Unsafe skill path: "${String(caps.skill.path)}"`);
      } else {
        const skillTarget = join(pkgDir, caps.skill.path);
        const skillFull = existsSync(skillTarget) && statSync(skillTarget).isDirectory() ? join(skillTarget, 'SKILL.md') : skillTarget;
        if (!existsSync(skillFull) || !statSync(skillFull).isFile()) {
          errors.push(`Missing skill file: "${caps.skill.path}"`);
        } else {
          const text = readFileSync(skillFull, 'utf8').trim();
          if (!text) errors.push(`Skill file "${caps.skill.path}" is empty`);
          if (!text.startsWith('---')) errors.push(`Skill file "${caps.skill.path}" must start with YAML frontmatter (---)`);
          if (statSync(skillFull).size > MAX_SKILL_BYTES) errors.push(`SKILL.md exceeds ${MAX_SKILL_BYTES} byte budget`);
          const relSkill = relative(pkgDir, skillFull).replace(/\\/g, '/');
          if (!listed.has(caps.skill.path) && !listed.has(relSkill)) errors.push(`Skill file "${relSkill}" must be listed in install.files`);
        }
      }
    }
  }

  for (const rel of new Set<string>(['connector.json', ...listed])) {
    const full = join(pkgDir, rel);
    if (!existsSync(full) || !statSync(full).isFile()) continue;
    const text = readFileSync(full, 'utf8');
    if (BRANDING_RE.test(text)) errors.push(`Competitor branding detected in "${rel}"`);
    for (const pat of SECRET_PATTERNS) {
      if (pat.test(text)) errors.push(`Potential plaintext secret detected in "${rel}"`);
    }
    if (/\.(ts|tsx|js|mjs|cjs)$/.test(rel)) {
      const code = text.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
      if (/\bshell\s*:\s*true\b/.test(code)) errors.push(`Forbidden "shell: true" in "${rel}"`);
      if (/(?:(?<![a-zA-Z0-9_.])exec(?:Sync)?|child_process\.exec(?:Sync)?)\s*\(/.test(code) && /child_process/.test(code)) {
        errors.push(`Forbidden shell exec/execSync in "${rel}"; use execFile with shell: false`);
      }
    }
  }

  return { errors, manifest: m, filesMap, totalBytes, estimatedSchemaTokens };
}

/** Resolve node / npm / npx / tsx commands cleanly to .js/.mjs entrypoints so shell: false never hits EINVAL on Windows. */
export function resolveSafeSpawnCmd(rawCmd: string[], pkgDir: string): { bin: string; args: string[] } {
  const [rawBin, ...rest] = rawCmd;
  const nodeRoot = dirname(process.execPath);
  const npmEntries: Record<string, string[]> = {
    npm: [join(nodeRoot, 'node_modules/npm/bin/npm-cli.js'), join(nodeRoot, '../lib/node_modules/npm/bin/npm-cli.js')],
    npx: [join(nodeRoot, 'node_modules/npm/bin/npx-cli.js'), join(nodeRoot, '../lib/node_modules/npm/bin/npx-cli.js')],
    tsx: [join(pkgDir, 'node_modules/tsx/dist/cli.mjs'), join(nodeRoot, '../lib/node_modules/tsx/dist/cli.mjs')],
  };
  if (rawBin === 'node') return { bin: process.execPath, args: rest };
  for (const cand of npmEntries[rawBin] ?? []) {
    if (existsSync(cand)) return { bin: process.execPath, args: [cand, ...rest] };
  }
  return { bin: rawBin, args: rest };
}

/** Run live ping + list_tools + optional web_scraping functional tests + shutdown against a stdio-ndjson worker. */
export async function smokeTestWorker(pkgDir: string, manifest: Record<string, any>): Promise<{ status: string; tools: string[] }> {
  const { bin, args } = resolveSafeSpawnCmd(manifest.capabilities.worker.command, pkgDir);
  const declaredTools: string[] = (manifest.capabilities.tools ?? []).map((t: { name: string }) => t.name);

  return new Promise((resolveP, rejectP) => {
    const child = spawn(bin, args, { cwd: pkgDir, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
    let stderrBuf = '';
    let stdoutBuf = '';
    let settled = false;
    const waiters = new Map<string, { ok: (m: Record<string, any>) => void; err: (e: Error) => void }>();

    child.stderr?.on('data', (c: Buffer) => { stderrBuf += c.toString('utf8'); });
    const cleanup = () => { try { child.kill('SIGKILL'); } catch { /* */ } };
    const timer = setTimeout(() => {
      if (!settled) { settled = true; cleanup(); rejectP(new Error(`Worker timeout${stderrBuf ? `. stderr: ${stderrBuf.trim()}` : ''}`)); }
    }, 10000);

    const request = (payload: Record<string, unknown>): Promise<Record<string, any>> =>
      new Promise((ok, err) => {
        waiters.set(String(payload.id), { ok, err });
        child.stdin?.write(`${JSON.stringify(payload)}\n`);
      });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        let msg: Record<string, any>;
        try { msg = JSON.parse(line); } catch {
          for (const w of waiters.values()) w.err(new Error(`Non-JSON stdout: "${line.slice(0, 120)}"`));
          waiters.clear();
          return;
        }
        const w = waiters.get(String(msg.id ?? ''));
        if (w) { waiters.delete(String(msg.id)); w.ok(msg); }
      }
    });

    const exitPromise = new Promise<number | null>((res) => child.on('close', res));
    child.on('error', (e) => {
      if (!settled) { settled = true; clearTimeout(timer); rejectP(new Error(`spawn error: ${e.message}`)); }
    });

    void (async () => {
      try {
        const ping = await request({ id: 'smoke-1', method: 'ping' });
        if (!ping.ok) throw new Error(`ping failed: ${String(ping.error)}`);

        const list = await request({ id: 'smoke-2', method: 'list_tools' });
        const tp = list.data?.tools ?? list.result?.tools;
        if (!list.ok || !Array.isArray(tp)) throw new Error(`list_tools failed: ${JSON.stringify(list)}`);
        const discovered = tp.map((t: any) => t?.name).filter(Boolean);
        const missing = declaredTools.filter((d) => !discovered.includes(d));
        if (missing.length > 0) throw new Error(`list_tools missing: ${missing.join(', ')}`);

        if (manifest.id === 'web_scraping') await verifyWebScrapingLive(request);

        const bye = await request({ id: 'smoke-3', method: 'shutdown' });
        if (!bye.ok) throw new Error(`shutdown failed: ${JSON.stringify(bye)}`);
        child.stdin?.end();
        const code = await exitPromise;
        if (code !== 0) throw new Error(`Worker exited (${String(code)})${stderrBuf ? `. stderr: ${stderrBuf.trim()}` : ''}`);
        if (!settled) { settled = true; clearTimeout(timer); resolveP({ status: 'worker_verified', tools: discovered }); }
      } catch (err) {
        if (!settled) { settled = true; clearTimeout(timer); cleanup(); rejectP(err instanceof Error ? err : new Error(String(err))); }
      }
    })();
  });
}

async function verifyWebScrapingLive(request: (p: Record<string, unknown>) => Promise<Record<string, any>>): Promise<void> {
  const srv = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(req.url === '/docs'
      ? '<html><head><title>Docs</title></head><body><main><p>Ref</p></main></body></html>'
      : '<html><head><title>Home</title><meta name="description" content="Smoke Desc"></head><body><div class="box"><div class="inner">Smoke Content</div></div><nav><a href="/docs#intro">Docs</a></nav></body></html>');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const s = await request({ id: 'fn-1', method: 'call_tool', tool: 'scrape_url', args: { url: `${base}/`, selector: 'div.box' } });
    if (!s.ok || !/Smoke Content/.test(String(s.data?.text ?? ''))) throw new Error(`web_scraping scrape_url failed: ${JSON.stringify(s)}`);
    const d = await request({ id: 'fn-2', method: 'call_tool', tool: 'extract_dom', args: { url: `${base}/`, selectors: { desc: 'meta[name="description"]@content', links: 'nav a@href' } } });
    if (!d.ok || d.data?.extracted?.desc?.[0] !== 'Smoke Desc' || d.data?.extracted?.links?.[0] !== '/docs#intro') throw new Error(`web_scraping extract_dom failed: ${JSON.stringify(d)}`);
    const c = await request({ id: 'fn-3', method: 'call_tool', tool: 'crawl_site', args: { url: `${base}/`, max_pages: 4, max_depth: 1 } });
    if (!c.ok || c.data?.crawled !== 2) throw new Error(`web_scraping crawl_site failed: ${JSON.stringify(c)}`);
    const ssrf = await request({ id: 'fn-4', method: 'call_tool', tool: 'scrape_url', args: { url: 'http://169.254.169.254/latest/meta-data/' } });
    if (ssrf.ok) throw new Error('web_scraping failed to block metadata SSRF URL');
  } finally {
    srv.close();
  }
}

export async function smokeTestSkill(pkgDir: string, manifest: Record<string, any>): Promise<{ status: string }> {
  const target = join(pkgDir, manifest.capabilities.skill.path);
  const skillPath = existsSync(target) && statSync(target).isDirectory() ? join(target, 'SKILL.md') : target;
  if (!existsSync(skillPath) || !statSync(skillPath).isFile()) throw new Error(`Missing skill file: ${skillPath}`);
  if (!readFileSync(skillPath, 'utf8').trim()) throw new Error('Skill file is empty');
  return { status: 'skill_verified' };
}

function isPrivateIpAddr(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (ip === 'localhost' || ip === '::1' || ip === '127.0.0.1') return false;
  const v4 = ip.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const v4Mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Mapped) return isPrivateIpAddr(v4Mapped[1]);
  const v4HexMapped = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (v4HexMapped) {
    const hi = parseInt(v4HexMapped[1], 16);
    const lo = parseInt(v4HexMapped[2], 16);
    return isPrivateIpAddr(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }
  return ip === '::' || ip === '::0' || ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd');
}

export async function assertSafeHttpUrl(rawUrl: string): Promise<void> {
  const u = new URL(rawUrl);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`Unsupported protocol: ${u.protocol}`);
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) throw new Error('URL missing host');
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return;
  if (h === 'metadata.google.internal' || h === 'metadata' || h.endsWith('.internal')) throw new Error(`Blocked internal host: ${h}`);
  if (net.isIP(h)) {
    if (isPrivateIpAddr(h)) throw new Error(`Blocked private probe IP: ${h}`);
    return;
  }
  const addrs = await dns.lookup(h, { all: true }).catch(() => []);
  for (const entry of addrs) {
    if (entry.address === '127.0.0.1' || entry.address === '::1' || isPrivateIpAddr(entry.address)) {
      throw new Error(`Blocked DNS IP '${entry.address}' for host '${h}'`);
    }
  }
}

function hasExecutable(cmd: string, cwd: string): boolean {
  if (!cmd) return false;
  if (cmd === 'node') return true;
  if (cmd.includes('/') || cmd.includes('\\')) return existsSync(resolve(cwd, cmd));
  const dirs = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean);
  const exts = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  return dirs.some((d) => exts.some((ext) => existsSync(join(d, `${cmd}${ext}`))));
}

export async function smokeTestProvider(pkgDir: string, manifest: Record<string, any>): Promise<{ status: string; url?: string }> {
  const p = manifest.capabilities.provider;
  const rawEp = typeof p.endpoint === 'string' ? p.endpoint : (p.endpoint?.base_url || p.endpoint?.url || '');
  const base = rawEp.replace(/\/+$/, '');
  const epModel = p.models_endpoint || p.endpoint?.models_path || '';
  const probeUrl = epModel ? (/^https?:/i.test(epModel) ? epModel : `${base.replace(/\/v1$/, '')}${epModel.startsWith('/') ? epModel : `/${epModel}`}`) : `${new URL(base).origin}${p.protocol === 'ollama' ? '/api/tags' : '/v1/models'}`;
  await assertSafeHttpUrl(probeUrl);
  try {
    const res = await fetch(probeUrl, { redirect: 'manual', signal: AbortSignal.timeout(2000) });
    if (res.ok) return { status: 'live_online', url: probeUrl };
  } catch { /* offline */ }
  const startBin = p.lifecycle?.start_command?.[0];
  return { status: startBin && hasExecutable(startBin, pkgDir) ? 'offline_binary_found' : 'offline_needs_user_setup', url: probeUrl };
}

export async function smokeTestMcp(pkgDir: string, manifest: Record<string, any>): Promise<{ status: string; tools?: string[] }> {
  const rawCmd: string[] = manifest.capabilities.mcp.command;
  const reqEnv: string[] = manifest.permissions?.env_vars ?? [];
  if (!hasExecutable(rawCmd[0], pkgDir) || reqEnv.some((k) => !process.env[k])) {
    return { status: 'needs_user_setup' };
  }
  const { bin, args } = resolveSafeSpawnCmd(rawCmd, pkgDir);
  return new Promise((resolveP, rejectP) => {
    const child = spawn(bin, args, { cwd: pkgDir, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
    let buf = '', errBuf = '', settled = false, triedFallback = false;
    const done = (ok: boolean, resOrErr: { status: string; tools: string[] } | string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill('SIGTERM'); } catch { /* */ }
      ok ? resolveP(resOrErr as { status: string; tools: string[] }) : rejectP(new Error(String(resOrErr)));
    };
    const timer = setTimeout(() => done(false, `MCP handshake timed out${errBuf ? `: ${errBuf.trim()}` : ''}`), 8000);
    child.stderr?.on('data', (c: Buffer) => { errBuf += c.toString('utf8'); });
    child.on('error', (e) => done(false, `MCP spawn error: ${e.message}`));
    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      for (let nl: number; (nl = buf.indexOf('\n')) !== -1; ) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: Record<string, any>;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          if (msg.error && !triedFallback) {
            triedFallback = true;
            child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'julius-verify', version: '1.0.0' } } })}\n`);
            return;
          }
          if (msg.error) return done(false, `MCP initialize error: ${JSON.stringify(msg.error)}`);
          child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
          child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
        } else if (msg.id === 2) {
          if (msg.error || !Array.isArray(msg.result?.tools)) return done(false, `MCP tools/list failed: ${line}`);
          done(true, { status: 'mcp_verified', tools: msg.result.tools.map((t: any) => String(t?.name || '')).filter(Boolean) });
        }
      }
    });
    child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'julius-verify', version: '1.0.0' } } })}\n`);
  });
}

/** Validate all packages in connectors/ for index building. */
export function validateAllConnectors(connectorsDir: string): { errors: string[]; entries: ConnectorIndexEntry[] } {
  const errors: string[] = [];
  const entries: ConnectorIndexEntry[] = [];
  const seenIds = new Set<string>();
  const seenAliases = new Map<string, string>();

  if (!existsSync(connectorsDir)) return { errors: [`Missing connectors dir: ${connectorsDir}`], entries };
  const dirs = readdirSync(connectorsDir).filter((n) => statSync(join(connectorsDir, n)).isDirectory()).sort();

  for (const dirName of dirs) {
    const result = validateConnector(join(connectorsDir, dirName), dirName);
    if (result.errors.length > 0) {
      result.errors.forEach((e) => errors.push(`connectors/${dirName}: ${e}`));
      continue;
    }
    const m = result.manifest;
    if (seenIds.has(m.id)) { errors.push(`connectors/${dirName}: duplicate id "${m.id}"`); continue; }
    seenIds.add(m.id);

    const aliases: string[] = Array.isArray(m.aliases) ? m.aliases : [];
    for (const a of aliases) {
      const owner = seenAliases.get(a);
      if (owner && owner !== dirName) errors.push(`connectors/${dirName}: alias "${a}" collides with ${owner}`);
      seenAliases.set(a, dirName);
    }

    entries.push({
      id: m.id,
      display_name: String(m.display_name || m.id),
      version: String(m.version || '1.0.0'),
      kind: String(m.kind),
      description: String(m.description || ''),
      aliases,
      tags: Array.isArray(m.tags) ? m.tags : [],
      ...(m.homepage ? { homepage: String(m.homepage) } : {}),
      trust_tier: String(m.trust_tier || 'community'),
      notice: m.notice ? String(m.notice) : null,
      runtime: String(m.install?.runtime || 'none'),
      permissions: m.permissions || {},
      tools: Array.isArray(m.capabilities?.tools) ? m.capabilities.tools.map((t: any) => t.name) : [],
      models: Array.isArray(m.capabilities?.provider?.models) ? m.capabilities.provider.models.map((mod: any) => mod.id) : [],
      total_bytes: result.totalBytes,
      estimated_schema_tokens: result.estimatedSchemaTokens,
      path: `connectors/${dirName}`,
      files: result.filesMap,
    });
  }

  return { errors, entries };
}
