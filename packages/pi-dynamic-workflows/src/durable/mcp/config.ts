import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CONFIG_DIR_NAME,
  getAgentDir,
  getShellConfig,
  type McpServerConfig,
  SHELL_COMMAND_ENV_VAR
} from '@earendil-works/pi-coding-agent';
import {
  createMcpToolName,
  isMcpServerOverride,
  mcpNamespace,
  validateMcpServerConfig
} from '@earendil-works/pi-mcp';
import { terminalInput } from '../../shared/terminal-text.js';

/**
 * Two files cooperate:
 *
 * - Pi's own `mcp.json` (user-level, plus `.pi/mcp.json` in trusted projects) says how to reach each
 *   MCP server. It is read, never written.
 * - `<agentDir>/pi-dynamic-workflows/mcp.json` says which of those servers (and which of their
 *   tools) workflow subagents may use. Subagents run unattended with shell and edit access, so
 *   nothing is shared with them by default.
 */

const SERVER_NAME = /^[A-Za-z0-9_-]+$/;
const COMMAND_TIMEOUT_MS = 10_000;
const OVERRIDE_KEYS = ['enabled', 'exposure', 'toolExposure'];
const EXPOSURES = ['codemode', 'deferred', 'direct', 'hidden'];
/** Exposure aliases Pi accepts and replaces with the current name when it loads the config. */
const EXPOSURE_ALIASES: Record<string, string> = { 'codemode-deferred': 'codemode' };

/* ───────────────────────── workflows allowlist ───────────────────────── */

export interface WorkflowMcpServerApproval {
  /** Server tool names or `*` patterns subagents may call. Absent: every tool Pi has not hidden. */
  tools?: string[];
}

export interface WorkflowMcpAllowlist {
  servers: Record<string, WorkflowMcpServerApproval>;
}

export function workflowMcpPath(agentDir = getAgentDir()): string {
  return join(agentDir, 'pi-dynamic-workflows', 'mcp.json');
}

/** Loads approved servers; a missing file approves none. Malformed files fail loudly, like profiles. */
export function loadWorkflowMcpAllowlist(agentDir = getAgentDir()): WorkflowMcpAllowlist {
  const path = workflowMcpPath(agentDir);
  if (!existsSync(path)) return { servers: {} };
  let config: unknown;
  try {
    config = JSON.parse(stripBom(readFileSync(path, 'utf8')));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw allowlistError(path, `invalid JSON: ${text(message)}`);
  }
  return parseWorkflowMcpAllowlist(config, path);
}

export function parseWorkflowMcpAllowlist(config: unknown, path: string): WorkflowMcpAllowlist {
  if (!isRecord(config)) throw allowlistError(path, 'expected an object');
  for (const key of Object.keys(config)) {
    if (key !== 'servers') throw allowlistError(path, `unknown key ${quote(key)}`);
  }
  if (!isRecord(config.servers)) throw allowlistError(path, '"servers" must be an object');
  const servers: Record<string, WorkflowMcpServerApproval> = {};
  const namespaces = new Map<string, string>();
  for (const [name, value] of Object.entries(config.servers)) {
    if (!SERVER_NAME.test(name)) {
      throw allowlistError(
        path,
        `server name ${quote(name)} may use only letters, digits, "_" and "-"`
      );
    }
    const namespace = name.replace(/-/g, '_');
    const clash = namespaces.get(namespace);
    if (clash)
      throw allowlistError(path, `servers ${quote(clash)} and ${quote(name)} are the same server`);
    namespaces.set(namespace, name);
    if (!isRecord(value)) throw allowlistError(path, `server ${quote(name)} must be an object`);
    for (const key of Object.keys(value)) {
      if (key !== 'tools') {
        throw allowlistError(path, `server ${quote(name)} has unknown key ${quote(key)}`);
      }
    }
    if (value.tools === undefined) {
      servers[name] = {};
      continue;
    }
    if (
      !Array.isArray(value.tools) ||
      !value.tools.every((tool) => typeof tool === 'string' && tool.trim() && text(tool) === tool)
    ) {
      throw allowlistError(
        path,
        `server ${quote(name)}: "tools" must be an array of tool names or patterns`
      );
    }
    servers[name] = { tools: [...new Set((value.tools as string[]).map((tool) => tool.trim()))] };
  }
  return { servers };
}

/* ───────────────────────── Pi's mcp.json (read-only subset) ───────────────────────── */

export interface PiMcpServer {
  name: string;
  config: McpServerConfig;
  source: string;
  scope: 'global' | 'project';
}

export interface LoadedPiMcpServers {
  servers: Map<string, PiMcpServer>;
  errors: string[];
}

/**
 * Pi's `loadMcpConfig` is not exported, so this reads the documented format: `mcpServers` in the
 * agent directory and, for trusted projects, `<cwd>/.pi/mcp.json`. Project entries replace global
 * ones, and a project entry with only `enabled`/`exposure`/`toolExposure` overrides the global
 * server of that name. Entries go through pi-mcp's `validateMcpServerConfig`, the validator Pi
 * uses, plus Pi's `exposure`, `toolExposure` and project `auth` rules.
 */
export function loadPiMcpServers(options: {
  agentDir: string;
  cwd: string;
  projectTrusted: boolean;
}): LoadedPiMcpServers {
  const state: LoadedPiMcpServers = { servers: new Map(), errors: [] };
  readPiMcpFile(join(options.agentDir, 'mcp.json'), 'global', state);
  if (options.projectTrusted) {
    readPiMcpFile(join(options.cwd, CONFIG_DIR_NAME, 'mcp.json'), 'project', state);
  }
  return state;
}

function readPiMcpFile(path: string, scope: 'global' | 'project', state: LoadedPiMcpServers): void {
  if (!existsSync(path)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(readFileSync(path, 'utf8')));
  } catch {
    // JSON parser messages may quote credentials from the source file.
    state.errors.push(`${path}: unreadable or invalid JSON`);
    return;
  }
  if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
    state.errors.push(`${path}: expected an object with an "mcpServers" object`);
    return;
  }
  if (parsed.autoEnableCodemode !== undefined && typeof parsed.autoEnableCodemode !== 'boolean') {
    state.errors.push(`${path}: autoEnableCodemode must be a boolean`);
  }
  for (const [name, value] of Object.entries(parsed.mcpServers ?? {})) {
    if (scope === 'project' && isRecord(value) && isMcpServerOverride(value)) {
      const base = state.servers.get(name);
      const extra = Object.keys(value).filter((key) => !OVERRIDE_KEYS.includes(key));
      if (!base) {
        state.errors.push(
          `${path}: server "${name}" needs "command" or "url", or a global server to override`
        );
      } else if (extra.length > 0) {
        state.errors.push(
          `${path}: server "${name}": an override can only set ${OVERRIDE_KEYS.join(', ')}`
        );
      } else {
        const config = validateServer(name, { ...base.config, ...value });
        if (typeof config === 'string') state.errors.push(`${path}: ${config}`);
        else state.servers.set(name, { ...base, config });
      }
      continue;
    }
    const config = validateServer(name, value);
    if (typeof config === 'string') {
      state.errors.push(`${path}: ${config}`);
      continue;
    }
    const clash = [...state.servers.keys()].find(
      (other) => other !== name && mcpNamespace(other) === mcpNamespace(name)
    );
    if (clash) {
      state.errors.push(`${path}: server "${name}" conflicts with "${clash}"`);
      continue;
    }
    // A repository must not choose where a stored provider credential is sent.
    if (scope === 'project' && 'url' in config && config.auth) {
      state.errors.push(`${path}: server "${name}": auth is only allowed in the global mcp.json`);
      continue;
    }
    state.servers.set(name, { name, config, source: path, scope });
  }
}

/** Resolves exposure aliases in `exposure` and `toolExposure`, as Pi does before validating. */
function resolveExposureAliases(entry: Record<string, unknown>): Record<string, unknown> {
  const resolve = (value: unknown) =>
    typeof value === 'string' ? (EXPOSURE_ALIASES[value] ?? value) : value;
  const resolved: Record<string, unknown> = { ...entry };
  if (entry.exposure !== undefined) resolved.exposure = resolve(entry.exposure);
  if (isRecord(entry.toolExposure)) {
    resolved.toolExposure = Object.fromEntries(
      Object.entries(entry.toolExposure).map(([tool, exposure]) => [tool, resolve(exposure)])
    );
  }
  return resolved;
}

function exposureError(entry: Record<string, unknown>): string | undefined {
  const { exposure, toolExposure } = entry;
  const allowed = EXPOSURES.map((item) => `"${item}"`).join(', ');
  if (exposure !== undefined && !EXPOSURES.includes(exposure as string)) {
    return `exposure must be one of ${allowed}`;
  }
  if (toolExposure === undefined) return undefined;
  if (!isRecord(toolExposure)) return 'toolExposure must map tool names to exposures';
  for (const [tool, item] of Object.entries(toolExposure)) {
    if (!EXPOSURES.includes(item as string)) {
      return `toolExposure "${tool}" must be one of ${allowed}`;
    }
  }
  return undefined;
}

/**
 * Validates an entry the way Pi does; returns the entry, or a message naming the problem. pi-mcp
 * validates the shared fields, including the rejection of legacy SSE, and keeps the rest.
 */
function validateServer(name: string, raw: unknown): McpServerConfig | string {
  const result = validateMcpServerConfig(name, isRecord(raw) ? resolveExposureAliases(raw) : raw, {
    // Workflows never sign in with OAuth (see `unsupportedReason`), so a `cimd` entry is reported
    // as unsupported, not invalid.
    checkMetadataDocumentCallback: () => undefined
  });
  if (result.kind === 'invalid') return result.error;
  const error = exposureError(result.config);
  if (error) return `server "${name}": ${error}`;
  return result.config as unknown as McpServerConfig;
}

/** Why workflows cannot connect to this server at all, if they cannot. */
export function unsupportedReason(config: McpServerConfig): string | undefined {
  const value = config as unknown as Record<string, unknown>;
  if (value.oauth !== undefined) return 'it uses OAuth sign-in, which workflows do not support yet';
  if (value.auth !== undefined)
    return 'it uses a /login provider token, which workflows do not support yet';
  return undefined;
}

/* ───────────────────────── values, names, matching ───────────────────────── */

/** `~` and `~/…` name the home directory, like in a shell. */
export function expandHome(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\'))) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

/**
 * Whether a stdio `command` holds arguments, such as `"npx -y foo"`, instead of one executable.
 * cross-spawn quotes such a command as a single program name, so it fails on Windows as on other
 * platforms, and the bridge refuses it everywhere for one outcome. Spaces in a real path
 * (`C:\Program Files\nodejs\node.exe`) are fine, hence the file check, relative to `cwd`.
 */
export function commandHoldsArguments(
  command: string,
  args: readonly string[] | undefined,
  cwd: string
): boolean {
  if (args?.length || !/\s/.test(command)) return false;
  return !existsSync(resolve(cwd, expandHome(command)));
}

/**
 * Resolve an `env`/`headers` value as Pi does: a leading `!` runs the rest as a command and uses its
 * trimmed output; otherwise `${NAME}` and `$NAME` read the environment, `$$` and `$!` are literal.
 * Errors name the variable or setting, never the value or the command output.
 */
export function resolveConfigValue(
  config: string,
  description: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (config.startsWith('!')) {
    const invocation = shellInvocation(config.slice(1), env);
    const result =
      invocation &&
      spawnSync(invocation.file, invocation.args, {
        encoding: 'utf8',
        timeout: COMMAND_TIMEOUT_MS,
        env: invocation.env,
        stdio: [invocation.input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
        windowsHide: true,
        ...(invocation.input === undefined ? {} : { input: invocation.input })
      });
    const output = result?.stdout?.trim();
    if (!result || result.error || result.status !== 0 || !output) {
      throw new Error(`${description}: the command did not produce a value`);
    }
    return output;
  }
  let resolved = '';
  let index = 0;
  while (index < config.length) {
    const dollar = config.indexOf('$', index);
    if (dollar < 0) {
      resolved += config.slice(index);
      break;
    }
    resolved += config.slice(index, dollar);
    const next = config[dollar + 1];
    if (next === '$' || next === '!') {
      resolved += next;
      index = dollar + 2;
      continue;
    }
    let name: string | undefined;
    let end = dollar + 1;
    if (next === '{') {
      const close = config.indexOf('}', dollar + 2);
      const candidate = close < 0 ? undefined : config.slice(dollar + 2, close);
      if (candidate !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(candidate)) {
        name = candidate;
        end = close + 1;
      }
    } else {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(config.slice(dollar + 1));
      if (match) {
        name = match[0];
        end = dollar + 1 + match[0].length;
      }
    }
    if (name === undefined) {
      resolved += '$';
      index = dollar + 1;
      continue;
    }
    const value = env[name];
    if (!value) throw new Error(`${description}: environment variable ${name} is not set`);
    resolved += value;
    index = end;
  }
  return resolved;
}

/**
 * Same result as `resolveConfigValue`, but a `!command` runs without blocking Pi's event loop
 * (a secret-manager lookup can take seconds). Errors still never include the command's output.
 */
export async function resolveConfigValueAsync(
  config: string,
  description: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  if (!config.startsWith('!')) return resolveConfigValue(config, description, env);
  const output = await runCommand(config.slice(1), env);
  if (!output) throw new Error(`${description}: the command did not produce a value`);
  return output;
}

function runCommand(command: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const invocation = shellInvocation(command, env);
  if (!invocation) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const finish = (value: string | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const child = spawn(invocation.file, invocation.args, {
      env: invocation.env,
      stdio: [invocation.input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
      windowsHide: true
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(undefined);
    }, COMMAND_TIMEOUT_MS);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      output += chunk;
    });
    child.stdin?.on('error', () => {});
    child.on('error', () => finish(undefined));
    child.on('close', (code) => finish(code === 0 ? output.trim() || undefined : undefined));
    if (invocation.input !== undefined) child.stdin?.end(invocation.input);
  });
}

interface ShellInvocation {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /** Written to the shell's standard input; absent when the command travels another way. */
  input?: string;
}

/**
 * How Pi's shell receives a command, per `getShellConfig().commandTransport`: appended to its
 * arguments (`argv`, the default), written to stdin (`stdin`), or set in `SHELL_COMMAND_ENV_VAR`
 * (`env`; Git Bash on Windows, where appending the command fails). Pi's own variable wins over one
 * in `env`. With no shell or an unknown transport the command is not run, because a value must not
 * come from a command run in an unexpected way.
 */
function shellInvocation(command: string, env: NodeJS.ProcessEnv): ShellInvocation | undefined {
  let shell: ReturnType<typeof getShellConfig>;
  try {
    shell = getShellConfig();
  } catch {
    return undefined;
  }
  switch (shell.commandTransport ?? 'argv') {
    case 'argv':
      return { file: shell.shell, args: [...shell.args, command], env };
    case 'stdin':
      return { file: shell.shell, args: [...shell.args], env, input: command };
    case 'env':
      return {
        file: shell.shell,
        args: [...shell.args],
        env: { ...env, [SHELL_COMMAND_ENV_VAR]: command }
      };
    default:
      return undefined;
  }
}

export async function resolveHeaders(
  headers: Record<string, string> | undefined,
  description: string
): Promise<Record<string, string> | undefined> {
  if (!headers) return undefined;
  const entries = await Promise.all(
    Object.entries(headers).map(
      async ([key, value]) =>
        [key, await resolveConfigValueAsync(value, `${description} header "${key}"`)] as const
    )
  );
  return Object.fromEntries(entries);
}

/** `mcp__<server>__<tool>` as Pi names it: anything but `[A-Za-z0-9_]` becomes `_`; hash when long or taken. */
export function mcpToolName(
  server: string,
  tool: string,
  isTaken: (name: string) => boolean = () => false
): string {
  return createMcpToolName(server, tool, isTaken);
}

/** Name a complete server catalog before filtering it; every member of a collision gets a hash. */
export function mcpToolNames(server: string, tools: readonly string[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const tool of new Set(tools)) {
    const name = mcpToolName(server, tool);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return new Map(
    tools.map((tool) => [tool, mcpToolName(server, tool, (name) => (counts.get(name) ?? 0) > 1)])
  );
}

/** Exact names and `*` patterns, as in Pi's `toolExposure`. */
export function createToolMatcher(entries: readonly string[]): (name: string) => boolean {
  const names = new Set(entries.filter((entry) => !entry.includes('*')));
  const patterns = entries.filter((entry) => entry.includes('*')).map(patternToRegExp);
  return (name) => names.has(name) || patterns.some((pattern) => pattern.test(name));
}

function patternToRegExp(pattern: string): RegExp {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`);
}

/**
 * Whether Pi's configuration hides a tool: an exact `toolExposure` entry wins over patterns (first
 * match in the object wins among patterns), then the server's own `exposure`. Any other exposure
 * means "reachable"; workflows can only declare tools directly for now.
 */
export function isHiddenByPi(config: McpServerConfig, tool: string): boolean {
  const overrides = config.toolExposure ?? {};
  const exact = overrides[tool];
  if (exact !== undefined) return exact === 'hidden';
  for (const [pattern, exposure] of Object.entries(overrides)) {
    if (pattern.includes('*') && patternToRegExp(pattern).test(tool)) return exposure === 'hidden';
  }
  return config.exposure === 'hidden';
}

/* ───────────────────────── helpers ───────────────────────── */

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Drops a UTF-8 byte order mark (Windows PowerShell 5.1 writes one), which JSON.parse rejects. */
function stripBom(content: string): string {
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

function text(value: string): string {
  return terminalInput(value);
}

function quote(value: string): string {
  return JSON.stringify(text(value));
}

function allowlistError(path: string, message: string): Error {
  return new Error(`Invalid dynamic workflow MCP configuration at ${text(path)}: ${message}`);
}
