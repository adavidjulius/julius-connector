import * as readline from "node:readline";
import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface RpcRequest {
  id: string | number | null;
  method: "ping" | "list_tools" | "call_tool" | "shutdown";
  tool?: string;
  args?: Record<string, unknown>;
  params?: { name?: string; args?: Record<string, unknown> };
}

export interface ToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  timeout_ms?: number;
}

export interface StructuredToolOutput {
  output: string;
  data?: unknown;
}

export interface SafeCommandOptions {
  timeoutMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
}

// ══════════════════════════════════════════════════════════════════════
// 1. DECLARE YOUR TOOLS HERE (must match connector.json capabilities.tools)
// ══════════════════════════════════════════════════════════════════════
const TOOLS: ToolDef[] = [
  // Example:
  // {
  //   name: "my_tool",
  //   description: "Describe what this tool does.",
  //   input_schema: {
  //     type: "object",
  //     properties: { input: { type: "string" } },
  //     required: ["input"],
  //   },
  //   timeout_ms: 30000,
  // },
];

// ══════════════════════════════════════════════════════════════════════
// 2. IMPLEMENT YOUR TOOL HANDLERS HERE (always keep shell: false)
// ══════════════════════════════════════════════════════════════════════
async function handleTool(
  name: string,
  args: Record<string, unknown>,
): Promise<string | StructuredToolOutput | unknown> {
  switch (name) {
    // Example:
    // case "my_tool": {
    //   const input = String(args.input ?? "");
    //   const { stdout } = await runSafeCommand("echo", [input]);
    //   return { output: stdout };
    // }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ══════════════════════════════════════════════════════════════════════
// HELPER: Safe command execution (shell: false enforced)
// ══════════════════════════════════════════════════════════════════════
const WINDOWS_CMD_BINS = new Set(["npm", "npx", "pnpm", "yarn", "tsx"]);
const activeControllers = new Set<AbortController>();

function resolveWindowsCmd(bin: string): string {
  if (process.platform === "win32" && WINDOWS_CMD_BINS.has(bin)) {
    return `${bin}.cmd`;
  }
  return bin;
}

export async function runSafeCommand(
  bin: string,
  argv: string[],
  options: SafeCommandOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const resolvedBin = resolveWindowsCmd(bin);
  const controller = new AbortController();
  activeControllers.add(controller);
  try {
    const { stdout, stderr } = await execFileAsync(resolvedBin, argv, {
      cwd: options.cwd ?? PACKAGE_ROOT,
      env: options.env ?? process.env,
      timeout: options.timeoutMs ?? 30_000,
      maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
      shell: false,
      windowsHide: true,
      signal: controller.signal,
    });
    return { stdout: String(stdout), stderr: String(stderr) };
  } finally {
    activeControllers.delete(controller);
  }
}

// ══════════════════════════════════════════════════════════════════════
// NDJSON PROTOCOL ENGINE (do not modify below this line)
// ══════════════════════════════════════════════════════════════════════
function send(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function logErr(message: string): void {
  process.stderr.write(`[worker] ${message}\n`);
}

function normalizeToolResult(res: unknown): StructuredToolOutput {
  if (
    res !== null &&
    typeof res === "object" &&
    !Array.isArray(res) &&
    "output" in res &&
    typeof (res as { output: unknown }).output === "string"
  ) {
    const typed = res as { output: string; data?: unknown };
    return { output: typed.output, data: typed.data };
  }
  if (typeof res === "string") {
    return { output: res };
  }
  return {
    output: res === undefined ? "" : JSON.stringify(res),
    data: res,
  };
}

let inFlight = 0;
let stdinClosed = false;
let shuttingDown = false;

function maybeExit(): void {
  if ((stdinClosed || shuttingDown) && inFlight === 0) {
    process.exit(0);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (raw: string) => {
  const line = raw.trim();
  if (!line) return;

  let req: RpcRequest;
  try {
    req = JSON.parse(line) as RpcRequest;
  } catch {
    send({ id: null, ok: false, error: "Invalid JSON request" });
    return;
  }

  const reqId = req.id ?? null;
  inFlight += 1;

  void (async () => {
    try {
      if (req.method === "ping") {
        send({ id: reqId, ok: true, output: "pong", data: { pong: true } });
      } else if (req.method === "list_tools") {
        send({
          id: reqId,
          ok: true,
          output: JSON.stringify(TOOLS),
          data: { tools: TOOLS },
        });
      } else if (req.method === "call_tool") {
        const toolName = String(req.tool ?? req.params?.name ?? "").trim();
        const rawArgs = req.args ?? req.params?.args ?? {};
        if (
          rawArgs === null ||
          typeof rawArgs !== "object" ||
          Array.isArray(rawArgs)
        ) {
          send({ id: reqId, ok: false, error: "Tool args must be a plain JSON object" });
          return;
        }
        const toolArgs = rawArgs as Record<string, unknown>;
        if (!toolName) {
          send({ id: reqId, ok: false, error: "Missing tool name" });
          return;
        }
        const rawResult = await handleTool(toolName, toolArgs);
        const normalized = normalizeToolResult(rawResult);
        send({
          id: reqId,
          ok: true,
          output: normalized.output,
          ...(normalized.data !== undefined ? { data: normalized.data } : {}),
        });
      } else if (req.method === "shutdown") {
        shuttingDown = true;
        send({ id: reqId, ok: true, output: "shutdown" });
        rl.close();
      } else {
        send({
          id: reqId,
          ok: false,
          error: `Unsupported method: ${String(req.method)}`,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logErr(`Request ${String(reqId)} failed: ${message}`);
      send({ id: reqId, ok: false, error: message });
    } finally {
      inFlight -= 1;
      maybeExit();
    }
  })();
});

rl.on("close", () => {
  stdinClosed = true;
  maybeExit();
});

function handleTerminationSignal(): void {
  shuttingDown = true;
  rl.close();
  for (const controller of activeControllers) {
    controller.abort();
  }
  maybeExit();
  setTimeout(() => {
    process.exit(0);
  }, 1500).unref();
}

process.once("SIGINT", handleTerminationSignal);
process.once("SIGTERM", handleTerminationSignal);
