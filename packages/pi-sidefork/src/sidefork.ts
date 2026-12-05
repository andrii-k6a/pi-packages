import { closeSync, existsSync, openSync, rmSync, writeFileSync } from 'node:fs';
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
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

function getTemporaryExtensionCliArgs(argv = process.argv): string[] {
  const extensionArgs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '-e' || arg === '--extension') {
      const spec = argv[i + 1];
      if (spec) {
        extensionArgs.push(arg, spec);
        i++;
      }
      continue;
    }

    if (arg.startsWith('--extension=')) {
      extensionArgs.push(arg);
    }
  }

  return extensionArgs;
}

function splitArgs(target: PaneTarget, direction: Direction, cwd: string, extraArgs: string[]) {
  const { placement, splitFlag, before } = directionConfig[direction];
  const piArgs = [...getTemporaryExtensionCliArgs(), ...extraArgs];

  if (target.backend === 'rex') {
    return [
      '--autostart=false',
      'split',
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

  const currentSessionFile = ctx.sessionManager.getSessionFile();
  const leafId = ctx.sessionManager.getLeafId();
  const piArgs: string[] = [];
  let forkFile: string | undefined;
  if (!currentSessionFile) {
    if (!process.argv.includes('--no-session')) {
      ctx.ui.notify('No saved Pi session to fork', 'error');
      return;
    }
    piArgs.push('--no-session');
  } else if (leafId && existsSync(currentSessionFile)) {
    try {
      // Branching switches the manager to the fork; leave the live manager alone.
      const sessionManager = SessionManager.open(
        currentSessionFile,
        ctx.sessionManager.getSessionDir()
      );
      forkFile = sessionManager.createBranchedSession(leafId);
      if (!forkFile) throw new Error('no fork session was created');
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
