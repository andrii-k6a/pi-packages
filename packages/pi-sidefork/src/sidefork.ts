import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  type Args,
  CONFIG_DIR_NAME,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  getAgentDir,
  parseArgs,
  SessionManager
} from '@earendil-works/pi-coding-agent';
import {
  type Direction,
  directionConfig,
  directions,
  loadConfig,
  parseDirection
} from './config.js';

const COMMAND_NAME = 'sidefork';
const DEFAULT_DIRECTION: Direction = 'right';
const COMMAND_USAGE = `Usage: /${COMMAND_NAME} [${directions.join('|')}] (default: ${DEFAULT_DIRECTION})`;

type PaneTarget = { backend: 'tmux' | 'rex'; id: string };

function paneTarget(): PaneTarget | { error: string } {
  const { TMUX, TMUX_PANE, REX_BLOCK } = process.env;
  // A nested tmux pane can inherit REX_BLOCK, which points to the outer Rex pane.
  if (TMUX) {
    return TMUX_PANE
      ? { backend: 'tmux', id: TMUX_PANE }
      : { error: 'Sidefork cannot find the tmux pane target (TMUX_PANE is not set)' };
  }
  if (REX_BLOCK) return { backend: 'rex', id: REX_BLOCK };
  return { error: 'Sidefork requires tmux or Rex' };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

// The flags in Pi's `Args.resumeFlags` that take a value. Keep in sync with Pi's parser.
const FLAGS_WITH_VALUE = new Set([
  '--tools',
  '-t',
  '--exclude-tools',
  '-xt',
  '--extension',
  '-e',
  '--skill',
  '--prompt-template',
  '--theme',
  '--system-prompt',
  '--append-system-prompt',
  '--models'
]);
// `--approve` trusts project files for one process; a new pane asks for its own decision instead.
const APPROVE_FLAGS = new Set(['--approve', '-a']);

function inheritedFlags({ resumeFlags }: Args): string[] {
  // Pi's parser picks the flags: it leaves out secrets (--api-key), prompts, and session selection.
  const flags: string[] = [];
  for (let i = 0; i < resumeFlags.length; i++) {
    const flag = resumeFlags[i];
    if (FLAGS_WITH_VALUE.has(flag)) {
      flags.push(...resumeFlags.slice(i, i + 2));
      i++;
    } else if (!APPROVE_FLAGS.has(flag)) {
      flags.push(flag);
    }
  }
  return flags;
}

function samePath(a: string, b: string): boolean {
  const key = (path: string) => {
    let resolved = resolve(path);
    try {
      resolved = realpathSync(resolved);
    } catch {
      // A path that doesn't exist yet compares as written.
    }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return key(a) === key(b);
}

// ReadonlySessionManager leaves out getCustomSessionDir, but Pi passes the live SessionManager.
function getCustomSessionDir(sessionManager: ExtensionContext['sessionManager']) {
  return (
    sessionManager as unknown as Partial<Pick<SessionManager, 'getCustomSessionDir'>>
  ).getCustomSessionDir?.();
}

// The new pane doesn't inherit Pi's environment, so repeat folders that differ from the defaults.
// The new pane starts in the session's directory, not Pi's, so a relative folder becomes absolute.
function storageFlags(customSessionDir: string | undefined): string[] {
  const flags: string[] = [];
  const agentDir = resolve(getAgentDir());
  if (!samePath(agentDir, join(homedir(), CONFIG_DIR_NAME, 'agent'))) {
    flags.push('--agent-dir', agentDir);
  }
  if (customSessionDir) flags.push('--session-dir', resolve(customSessionDir));
  return flags;
}

function splitArgs(target: PaneTarget, direction: Direction, cwd: string, piArgs: string[]) {
  const { placement, splitFlag, before } = directionConfig[direction];

  if (target.backend === 'rex') {
    return [
      '--autostart=false',
      'split',
      '--interactive',
      '-b',
      target.id,
      `--split=${placement}`,
      '-c',
      cwd,
      '--',
      'pi',
      ...piArgs
    ];
  }

  const command = ['pi', ...piArgs.map(shellQuote)].join(' ');
  return [
    'split-window',
    splitFlag,
    ...(before ? ['-b'] : []),
    '-t',
    target.id,
    '-c',
    cwd,
    command
  ];
}

// Pi defers persisting summary-only forks until a user or assistant message is added.
// The new Pi process needs the file at startup.
function materializeFork(sessionManager: SessionManager, forkFile: string): void {
  if (existsSync(forkFile)) return;

  const header = sessionManager.getHeader();
  if (!header) throw new Error('fork session has no header');
  // Pi creates a session folder when it writes the first file, so the folder may not exist yet.
  mkdirSync(dirname(forkFile), { recursive: true });
  const content = [header, ...sessionManager.getEntries()]
    .map((entry) => `${JSON.stringify(entry)}\n`)
    .join('');

  // Keep session data private and avoid overwriting a file created after the existence check.
  const fd = openSync(forkFile, 'wx', 0o600);
  let complete = false;
  try {
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    complete = true;
  } finally {
    if (!complete) rmSync(forkFile, { force: true });
  }
}

function forkDescription(direction: Direction): string {
  return `Fork the current Pi session into a new pane (${directionConfig[direction].placement})`;
}

async function forkIntoPane(
  pi: ExtensionAPI,
  direction: Direction,
  ctx: ExtensionContext
): Promise<void> {
  if (ctx.mode !== 'tui') {
    ctx.ui.notify('Sidefork requires the interactive Pi UI', 'error');
    return;
  }

  const target = paneTarget();
  if ('error' in target) {
    ctx.ui.notify(target.error, 'error');
    return;
  }

  const startupArgs = parseArgs(process.argv.slice(2));
  const flags = inheritedFlags(startupArgs);
  // Pi resolves relative flag paths from its start directory; the new pane starts in ctx.cwd.
  if (flags.length > 0 && !samePath(ctx.cwd, process.cwd())) {
    ctx.ui.notify(
      'Sidefork cannot repeat the startup flags because this session runs in another directory than Pi started in',
      'error'
    );
    return;
  }

  const currentSessionFile = ctx.sessionManager.getSessionFile();
  const leafId = ctx.sessionManager.getLeafId();
  const customSessionDir = getCustomSessionDir(ctx.sessionManager);
  if (!currentSessionFile && !startupArgs.noSession) {
    ctx.ui.notify('No saved Pi session to fork', 'error');
    return;
  }

  // An ephemeral session has no session directory to repeat.
  const piArgs = [...storageFlags(currentSessionFile ? customSessionDir : undefined), ...flags];
  let forkFile: string | undefined;
  if (!currentSessionFile) {
    piArgs.push('--no-session');
  } else if (leafId && existsSync(currentSessionFile)) {
    try {
      // Branching switches the manager to the fork; leave the live manager alone.
      // Like Pi's own fork, keep the session's running directory (it can differ from the header's)
      // and its session directory.
      const sessionManager = SessionManager.open(currentSessionFile, customSessionDir, ctx.cwd);
      const created = sessionManager.createBranchedSession(leafId);
      if (!created) throw new Error('no fork session was created');
      forkFile = resolve(created);
      materializeFork(sessionManager, forkFile);
      piArgs.push('--session', forkFile);
    } catch (error) {
      ctx.ui.notify(
        `Failed to fork Pi session: ${error instanceof Error ? error.message : error}`,
        'error'
      );
      return;
    }
  }

  const { backend } = target;
  const name = backend === 'rex' ? 'Rex' : 'tmux';
  let failure: string | undefined;
  try {
    const result = await pi.exec(backend, splitArgs(target, direction, ctx.cwd, piArgs));
    if (result.code !== 0) {
      failure = result.stderr.trim() || `${backend} split exited with code ${result.code}`;
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }

  if (failure !== undefined) {
    // A split error doesn't rule out a pane already using the fork.
    const retained = forkFile ? `; fork kept at ${forkFile}` : '';
    ctx.ui.notify(`Could not confirm ${name} pane creation: ${failure}${retained}`, 'error');
    return;
  }

  if (forkFile) {
    ctx.ui.notify(
      `Opened a new ${name} pane (${directionConfig[direction].placement}) for the forked Pi session`,
      'info'
    );
  }
}

async function forkIntoPaneFromCommand(
  pi: ExtensionAPI,
  direction: Direction,
  ctx: ExtensionCommandContext
): Promise<void> {
  await ctx.waitForIdle();
  await forkIntoPane(pi, direction, ctx);
}

async function forkIntoPaneFromShortcut(
  pi: ExtensionAPI,
  direction: Direction,
  ctx: ExtensionContext
): Promise<void> {
  if (!ctx.isIdle()) {
    ctx.ui.notify('Pi is busy; wait for idle before forking', 'error');
    return;
  }

  await forkIntoPane(pi, direction, ctx);
}

function directionCompletions(prefix: string) {
  const normalized = prefix.trim().toLowerCase();
  const items = directions
    .filter((direction) => direction.startsWith(normalized))
    .map((direction) => ({
      value: direction,
      label: direction,
      description: forkDescription(direction)
    }));

  return items.length > 0 ? items : null;
}

export default function (pi: ExtensionAPI): void {
  pi.registerCommand(COMMAND_NAME, {
    description: `Fork the current Pi session into a new pane (${directions.join('|')})`,
    getArgumentCompletions: directionCompletions,
    handler: async (args, ctx) => {
      const direction = args.trim() ? parseDirection(args) : DEFAULT_DIRECTION;
      if (!direction) {
        ctx.ui.notify(COMMAND_USAGE, 'error');
        return;
      }

      await forkIntoPaneFromCommand(pi, direction, ctx);
    }
  });

  const config = loadConfig();
  for (const direction of directions) {
    const shortcut = config.shortcuts[direction];
    if (!shortcut) {
      continue;
    }

    pi.registerShortcut(shortcut, {
      description: forkDescription(direction),
      handler: async (ctx) => forkIntoPaneFromShortcut(pi, direction, ctx)
    });
  }
}
