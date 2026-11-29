import * as readline from 'node:readline';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface ToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  timeout_ms?: number;
}

// 1. Declare tools exposed by this connector (must match connector.json capabilities.tools)
// Example: const TOOLS: ToolDef[] = [{ name: "run", description: "...", input_schema: { type: "object", properties: { input: { type: "string" } }, required: ["input"] } }];
const TOOLS: ToolDef[] = [];

// 2. Implement table-driven tool handlers (always invoke external commands via runSafe)
const HANDLERS: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {};

const active = new Set<AbortController>();

/** Resolve Node CLI entrypoints directly so Windows never spawns .cmd wrappers under shell: false. */
function resolveSafeBin(bin: string): { cmd: string; prefix: string[] } {
  const dir = dirname(process.execPath);
  const map: Record<string, string[]> = {
    npm: [join(dir, 'node_modules/npm/bin/npm-cli.js'), join(dir, '../lib/node_modules/npm/bin/npm-cli.js')],
    npx: [join(dir, 'node_modules/npm/bin/npx-cli.js'), join(dir, '../lib/node_modules/npm/bin/npx-cli.js')],
    tsx: [join(PACKAGE_ROOT, 'node_modules/tsx/dist/cli.mjs'), join(dir, '../lib/node_modules/tsx/dist/cli.mjs')],
  };
  if (bin === 'node') return { cmd: process.execPath, prefix: [] };
  for (const c of map[bin] ?? []) {
    if (existsSync(c)) return { cmd: process.execPath, prefix: [c] };
  }
  return { cmd: bin, prefix: [] };
}

export async function runSafe(bin: string, argv: string[], timeoutMs = 30_000, cwd = PACKAGE_ROOT): Promise<{ stdout: string; stderr: string }> {
  const { cmd, prefix } = resolveSafeBin(bin);
  const controller = new AbortController();
  active.add(controller);
  try {
    const { stdout, stderr } = await execFileAsync(cmd, [...prefix, ...argv], {
      cwd, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, shell: false, windowsHide: true, signal: controller.signal,
    });
    return { stdout: String(stdout), stderr: String(stderr) };
  } finally {
    active.delete(controller);
  }
}

const send = (p: Record<string, unknown>): void => { process.stdout.write(`${JSON.stringify(p)}\n`); };
let inFlight = 0, closed = false, stopping = false;
const maybeExit = (): void => { if ((closed || stopping) && inFlight === 0) process.exit(0); };

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (raw: string) => {
  const line = raw.trim();
  if (!line) return;
  let req: { id?: string | number | null; method?: string; tool?: string; args?: unknown; params?: { name?: string; args?: unknown } };
  try { req = JSON.parse(line); } catch { send({ id: null, ok: false, error: 'Invalid JSON request' }); return; }

  const id = req.id ?? null;
  inFlight += 1;
  void (async () => {
    try {
      if (req.method === 'ping') send({ id, ok: true, output: 'pong', data: { pong: true } });
      else if (req.method === 'list_tools') send({ id, ok: true, output: JSON.stringify(TOOLS), data: { tools: TOOLS } });
      else if (req.method === 'shutdown') { stopping = true; send({ id, ok: true, output: 'shutdown' }); rl.close(); }
      else if (req.method === 'call_tool') {
        const name = String(req.tool ?? req.params?.name ?? '').trim();
        const rawArgs = req.args ?? req.params?.args ?? {};
        if (!name || rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
          send({ id, ok: false, error: !name ? 'Missing tool name' : 'args must be a JSON object' });
          return;
        }
        const handler = HANDLERS[name];
        if (!handler) throw new Error(`Unknown tool: ${name}`);
        const res = await handler(rawArgs as Record<string, unknown>);
        const obj = res !== null && typeof res === 'object' && !Array.isArray(res) && typeof (res as { output?: unknown }).output === 'string'
          ? (res as { output: string; data?: unknown })
          : { output: typeof res === 'string' ? res : JSON.stringify(res ?? ''), data: typeof res === 'string' ? undefined : res };
        send({ id, ok: true, output: obj.output, ...(obj.data !== undefined ? { data: obj.data } : {}) });
      } else send({ id, ok: false, error: `Unsupported method: ${String(req.method)}` });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[worker] ${String(id)} failed: ${msg}\n`);
      send({ id, ok: false, error: msg });
    } finally { inFlight -= 1; maybeExit(); }
  })();
});

rl.on('close', () => { closed = true; maybeExit(); });
const stop = (): void => { stopping = true; rl.close(); active.forEach((c) => c.abort()); maybeExit(); setTimeout(() => process.exit(0), 1500).unref(); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
