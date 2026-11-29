import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, posix, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');
const CONNECTORS_DIR = join(REPO_ROOT, 'connectors');

const SHELL_META_RE = /[;&|`$<>()\n\r]/;
const ID_RE = /^[a-z0-9][a-z0-9_-]{1,48}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,48}$/;
const ENV_VAR_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const VALID_KINDS = new Set(['provider', 'tool', 'mcp', 'skill', 'bundle']);
const VALID_TRUST = new Set(['official', 'verified', 'community']);
const VALID_RUNTIMES = new Set(['none', 'node', 'python', 'binary']);
const VALID_PROTOCOLS = new Set(['openai-compat', 'anthropic-messages', 'ollama']);
const VALID_NETWORK = new Set(['none', 'localhost', 'outbound-http']);
const VALID_FS = new Set(['none', 'workspace-only', 'read-only', 'host']);

export interface ValidatedConnectorSummary {
  id: string;
  display_name: string;
  version: string;
  kind: string;
  description: string;
  aliases: string[];
  tags: string[];
  trust_tier: string;
  notice?: string;
  manifest_path: string;
  files: Record<string, string>;
}

function isSafeRelPath(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.startsWith('\\') || /^[A-Za-z]:/.test(rel)) {
    return false;
  }
  const normalized = posix.normalize(rel.replace(/\\/g, '/'));
  return !normalized.startsWith('..') && normalized !== '.';
}

function isInsideDir(baseReal: string, targetPath: string): boolean {
  try {
    const targetReal = realpathSync(targetPath);
    return targetReal === baseReal || targetReal.startsWith(`${baseReal}/`) || targetReal.startsWith(`${baseReal}\\`);
  } catch {
    return false;
  }
}

function isLoopbackHttpUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
    return host === 'localhost' || host === '::1' || /^127\./.test(host) || /^::ffff:127\./.test(host);
  } catch {
    return false;
  }
}

function validateArgvArray(argv: unknown, label: string, errors: string[]): void {
  if (!Array.isArray(argv) || argv.length === 0) {
    errors.push(`${label} must be a non-empty string array`);
    return;
  }
  for (const item of argv) {
    if (typeof item !== 'string' || !item.trim()) {
      errors.push(`${label} contains an empty or non-string argument`);
      return;
    }
    if (SHELL_META_RE.test(item)) {
      errors.push(`${label} contains unsafe shell metacharacter in "${item}"`);
    }
  }
}

export function sha256Hex(filePath: string): string {
  const bytes = readFileSync(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

export function validateAllConnectors(): {
  errors: string[];
  entries: ValidatedConnectorSummary[];
} {
  const errors: string[] = [];
  const entries: ValidatedConnectorSummary[] = [];
  const seenIds = new Set<string>();
  const seenAliases = new Map<string, string>();

  if (!existsSync(CONNECTORS_DIR)) {
    return { errors: [`Missing connectors directory at ${CONNECTORS_DIR}`], entries };
  }

  const dirs = readdirSync(CONNECTORS_DIR)
    .filter((name) => statSync(join(CONNECTORS_DIR, name)).isDirectory())
    .sort();

  for (const dirName of dirs) {
    const connDir = join(CONNECTORS_DIR, dirName);
    const manifestPath = join(connDir, 'connector.json');
    if (!existsSync(manifestPath)) {
      errors.push(`connectors/${dirName}: missing connector.json`);
      continue;
    }

    let manifest: Record<string, any>;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      errors.push(`connectors/${dirName}/connector.json: invalid JSON (${String(err)})`);
      continue;
    }

    if (manifest.schema_version !== '1.0') {
      errors.push(`connectors/${dirName}: schema_version must equal "1.0"`);
    }
    if (typeof manifest.id !== 'string' || !ID_RE.test(manifest.id) || manifest.id !== dirName) {
      errors.push(`connectors/${dirName}: manifest id "${manifest.id}" must match directory name and pattern`);
    } else if (seenIds.has(manifest.id)) {
      errors.push(`connectors/${dirName}: duplicate id "${manifest.id}"`);
    } else {
      seenIds.add(manifest.id);
    }

    if (typeof manifest.display_name !== 'string' || manifest.display_name.trim().length < 2 || manifest.display_name.length > 80) {
      errors.push(`connectors/${dirName}: display_name must be 2-80 characters`);
    }
    if (typeof manifest.description !== 'string' || manifest.description.trim().length < 5 || manifest.description.length > 400) {
      errors.push(`connectors/${dirName}: description must be 5-400 characters`);
    }
    if (typeof manifest.version !== 'string' || !SEMVER_RE.test(manifest.version)) {
      errors.push(`connectors/${dirName}: invalid semver version "${manifest.version}"`);
    }
    if (!VALID_KINDS.has(manifest.kind)) {
      errors.push(`connectors/${dirName}: invalid kind "${manifest.kind}"`);
    }
    if (!VALID_TRUST.has(manifest.trust_tier)) {
      errors.push(`connectors/${dirName}: invalid trust_tier "${manifest.trust_tier}"`);
    }

    const aliases = Array.isArray(manifest.aliases) ? manifest.aliases : [];
    for (const alias of aliases) {
      if (typeof alias !== 'string' || !ID_RE.test(alias)) {
        errors.push(`connectors/${dirName}: invalid alias "${alias}"`);
      } else {
        const owner = seenAliases.get(alias);
        if (owner && owner !== dirName) {
          errors.push(`connectors/${dirName}: alias "${alias}" collides with ${owner}`);
        }
        seenAliases.set(alias, dirName);
      }
    }

    if (manifest.tags !== undefined) {
      if (!Array.isArray(manifest.tags) || manifest.tags.some((t: unknown) => typeof t !== 'string' || !t.trim() || t.length > 40)) {
        errors.push(`connectors/${dirName}: tags must be an array of non-empty strings (max 40 chars)`);
      }
    }

    const perms = manifest.permissions;
    if (!perms || typeof perms !== 'object' || Array.isArray(perms)) {
      errors.push(`connectors/${dirName}: permissions block is required`);
    } else {
      if (!Array.isArray(perms.network) || perms.network.length === 0 || perms.network.some((n: unknown) => typeof n !== 'string' || !VALID_NETWORK.has(n))) {
        errors.push(`connectors/${dirName}: permissions.network must be a non-empty array of none|localhost|outbound-http`);
      }
      if (typeof perms.filesystem !== 'string' || !VALID_FS.has(perms.filesystem)) {
        errors.push(`connectors/${dirName}: invalid permissions.filesystem "${perms.filesystem}"`);
      }
      if (typeof perms.subprocess !== 'boolean') {
        errors.push(`connectors/${dirName}: permissions.subprocess must be a boolean`);
      }
      if (!Array.isArray(perms.env_vars) || perms.env_vars.some((v: unknown) => typeof v !== 'string' || !ENV_VAR_RE.test(v))) {
        errors.push(`connectors/${dirName}: permissions.env_vars must be an array of uppercase env var names`);
      }
    }

    const connDirReal = realpathSync(connDir);
    const install = manifest.install;
    const filesMap: Record<string, string> = {};
    const listedFiles = new Set<string>();
    if (!install || !Array.isArray(install.files) || install.files.length === 0) {
      errors.push(`connectors/${dirName}: install.files must be a non-empty array`);
    } else {
      if (!VALID_RUNTIMES.has(install.runtime)) {
        errors.push(`connectors/${dirName}: invalid install.runtime "${install.runtime}"`);
      }
      if (!install.files.includes('connector.json')) {
        errors.push(`connectors/${dirName}: install.files must include "connector.json"`);
      }
      if (install.bootstrap_cmd !== undefined) {
        validateArgvArray(install.bootstrap_cmd, `connectors/${dirName}.install.bootstrap_cmd`, errors);
      }
      for (const rel of install.files) {
        if (typeof rel !== 'string' || !isSafeRelPath(rel)) {
          errors.push(`connectors/${dirName}: unsafe install file path "${rel}"`);
          continue;
        }
        if (rel.includes('node_modules')) {
          errors.push(`connectors/${dirName}: node_modules disallowed in install.files ("${rel}")`);
          continue;
        }
        const full = join(connDir, rel);
        if (!existsSync(full) || !statSync(full).isFile()) {
          errors.push(`connectors/${dirName}: declared install file missing "${rel}"`);
          continue;
        }
        if (!isInsideDir(connDirReal, full)) {
          errors.push(`connectors/${dirName}: symlink escapes connector directory ("${rel}")`);
          continue;
        }
        listedFiles.add(rel);
        filesMap[rel] = sha256Hex(full);
      }
    }

    const caps = manifest.capabilities;
    if (!caps || typeof caps !== 'object' || Array.isArray(caps)) {
      errors.push(`connectors/${dirName}: capabilities block is required`);
    } else {
      if (manifest.kind === 'provider' && !caps.provider) {
        errors.push(`connectors/${dirName}: provider connector must define capabilities.provider`);
      }
      if (caps.provider) {
        if (!VALID_PROTOCOLS.has(caps.provider.protocol)) {
          errors.push(`connectors/${dirName}: invalid provider.protocol "${caps.provider.protocol}"`);
        }
        if (typeof caps.provider.endpoint !== 'string' || !/^https?:\/\//.test(caps.provider.endpoint)) {
          errors.push(`connectors/${dirName}: provider.endpoint must be an http(s) URL`);
        } else if (Array.isArray(perms?.network)) {
          const netSet = new Set<string>(perms.network);
          const local = isLoopbackHttpUrl(caps.provider.endpoint);
          if (!local && !netSet.has('outbound-http')) {
            errors.push(`connectors/${dirName}: remote provider endpoint requires "outbound-http" in permissions.network`);
          }
          if (local && !netSet.has('localhost') && !netSet.has('outbound-http')) {
            errors.push(`connectors/${dirName}: loopback provider endpoint requires "localhost" or "outbound-http" in permissions.network`);
          }
        }
        if (!Array.isArray(caps.provider.models)) {
          errors.push(`connectors/${dirName}: capabilities.provider.models must be an array`);
        } else {
          for (const m of caps.provider.models) {
            if (!m || typeof m.id !== 'string' || !m.id.trim() || typeof m.name !== 'string' || !m.name.trim()) {
              errors.push(`connectors/${dirName}: each provider model must have non-empty id and name`);
            }
          }
        }
        if (caps.provider.lifecycle?.start_command) {
          validateArgvArray(caps.provider.lifecycle.start_command, `connectors/${dirName}.provider.lifecycle.start_command`, errors);
        }
      }
      if (caps.tools !== undefined) {
        if (!Array.isArray(caps.tools)) {
          errors.push(`connectors/${dirName}: capabilities.tools must be an array`);
        } else {
          for (const t of caps.tools) {
            if (!t || typeof t.name !== 'string' || !TOOL_NAME_RE.test(t.name)) {
              errors.push(`connectors/${dirName}: invalid tool name "${String(t?.name)}"`);
            }
            if (!t || typeof t.description !== 'string' || t.description.trim().length < 3 || t.description.length > 400) {
              errors.push(`connectors/${dirName}: tool "${String(t?.name)}" description must be 3-400 characters`);
            }
            if (!t || !t.input_schema || typeof t.input_schema !== 'object' || Array.isArray(t.input_schema)) {
              errors.push(`connectors/${dirName}: tool "${String(t?.name)}" requires an object input_schema`);
            }
          }
        }
      }
      if (manifest.kind === 'tool' && (!Array.isArray(caps.tools) || caps.tools.length === 0 || !caps.worker)) {
        errors.push(`connectors/${dirName}: tool connector must define non-empty capabilities.tools and capabilities.worker`);
      }
      if (Array.isArray(caps.tools) && caps.tools.length > 0 && !caps.worker) {
        errors.push(`connectors/${dirName}: connectors exposing tools must define capabilities.worker`);
      }
      if (caps.worker) {
        if (caps.worker.transport !== 'stdio-ndjson') {
          errors.push(`connectors/${dirName}: worker.transport must be "stdio-ndjson"`);
        }
        validateArgvArray(caps.worker.command, `connectors/${dirName}.worker.command`, errors);
        if (Array.isArray(caps.worker.command)) {
          for (let i = 1; i < caps.worker.command.length; i++) {
            const tok = caps.worker.command[i];
            if (typeof tok === 'string' && !tok.startsWith('-') && isSafeRelPath(tok)) {
              const full = join(connDir, tok);
              if (existsSync(full) && !listedFiles.has(tok)) {
                errors.push(`connectors/${dirName}: worker entrypoint "${tok}" must be listed in install.files`);
              }
            }
          }
        }
      }
      if (manifest.kind === 'mcp' && !caps.mcp) {
        errors.push(`connectors/${dirName}: mcp connector must define capabilities.mcp`);
      }
      if (caps.mcp) {
        if (typeof caps.mcp.server_name !== 'string' || !ID_RE.test(caps.mcp.server_name)) {
          errors.push(`connectors/${dirName}: invalid capabilities.mcp.server_name "${String(caps.mcp.server_name)}"`);
        }
        validateArgvArray(caps.mcp.command, `connectors/${dirName}.mcp.command`, errors);
        if (Array.isArray(caps.mcp.command)) {
          for (let i = 1; i < caps.mcp.command.length; i++) {
            const tok = caps.mcp.command[i];
            if (typeof tok === 'string' && !tok.startsWith('-') && isSafeRelPath(tok)) {
              const full = join(connDir, tok);
              if (existsSync(full) && !listedFiles.has(tok)) {
                errors.push(`connectors/${dirName}: mcp entrypoint "${tok}" must be listed in install.files`);
              }
            }
          }
        }
      }
      if (manifest.kind === 'skill' && !caps.skill) {
        errors.push(`connectors/${dirName}: skill connector must define capabilities.skill`);
      }
      if (caps.skill) {
        if (typeof caps.skill.path !== 'string' || !isSafeRelPath(caps.skill.path) || !existsSync(join(connDir, caps.skill.path)) || !statSync(join(connDir, caps.skill.path)).isFile()) {
          errors.push(`connectors/${dirName}: missing or unsafe skill path "${caps.skill.path}"`);
        } else if (!listedFiles.has(caps.skill.path)) {
          errors.push(`connectors/${dirName}: skill path "${caps.skill.path}" must be listed in install.files`);
        }
      }
    }

    entries.push({
      id: manifest.id,
      display_name: String(manifest.display_name || manifest.id),
      version: String(manifest.version || '1.0.0'),
      kind: String(manifest.kind),
      description: String(manifest.description || ''),
      aliases,
      tags: Array.isArray(manifest.tags) ? manifest.tags : [],
      trust_tier: String(manifest.trust_tier || 'community'),
      ...(manifest.notice ? { notice: String(manifest.notice) } : {}),
      manifest_path: `connectors/${dirName}/connector.json`,
      files: filesMap,
    });
  }

  return { errors, entries };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === __filename;
if (isMain) {
  const { errors, entries } = validateAllConnectors();
  if (errors.length > 0) {
    console.error('Registry validation failed:');
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(`Validated ${entries.length} connector(s) cleanly.`);
}
