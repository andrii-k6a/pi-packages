import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import sidefork from '../src/sidefork.js';

type Handler = (args: string, ctx: unknown) => Promise<void>;
type Completions = (prefix: string) => Array<{ value: string }> | null;

type ExecResult = { code: number; stdout: string; stderr: string; killed: boolean };

function setup(
  result: ExecResult | Error = { code: 0, stdout: '', stderr: '', killed: false },
  onExec?: (command: string, args: string[]) => void
) {
  const commands: Record<string, { handler: Handler; getArgumentCompletions?: Completions }> = {};
  const state = { execCalled: false, execCalls: [] as Array<[string, string[]]> };
  const pi = {
    registerCommand(name: string, options: (typeof commands)[string]) {
      commands[name] = options;
    },
    registerShortcut() {},
    async exec(command: string, args: string[]) {
      state.execCalled = true;
      state.execCalls.push([command, args]);
      onExec?.(command, args);
      if (result instanceof Error) throw result;
      return result;
    }
  };

  sidefork(pi as never);
  return { commands, state };
}

function makeCtx(mode: string) {
  const notifications: Array<{ message: string; level: string }> = [];
  const ctx = {
    mode,
    hasUI: true,
    cwd: process.cwd(),
    waitForIdle: async () => {},
    ui: {
      notify(message: string, level: string) {
        notifications.push({ message, level });
      }
    },
    sessionManager: {}
  };
  return { ctx, notifications };
}

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

// A fork that uses the reopened session's leaf would copy the wrong branch.
function createForkSession(directory: string) {
  const session = SessionManager.create(directory, directory);
  const root = session.appendMessage({ role: 'user', content: 'shared root', timestamp: 0 });
  const leaf = session.appendMessage({ role: 'user', content: 'current branch', timestamp: 0 });
  session.branch(root);
  const sibling = session.appendMessage({ role: 'user', content: 'other branch', timestamp: 0 });
  session.branch(leaf);

  const source = session.getSessionFile() as string;
  assert.equal(session.getLeafId(), leaf);
  assert.equal(SessionManager.open(source).getLeafId(), sibling);
  return { session, source, root, leaf, sibling };
}

async function withForkSession(
  run: (fixture: ReturnType<typeof createForkSession> & { directory: string }) => Promise<void>
) {
  const directory = mkdtempSync(join(tmpdir(), "pi fork's session "));
  try {
    await run({ directory, ...createForkSession(directory) });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('sidefork command', () => {
  beforeEach(() => {
    vi.stubEnv('TMUX', undefined);
    vi.stubEnv('TMUX_PANE', undefined);
    vi.stubEnv('REX_BLOCK', undefined);
  });

  afterEach(() => vi.unstubAllEnvs());

  test('registers a single command', () => {
    const { commands } = setup();
    assert.deepEqual(Object.keys(commands), ['sidefork']);
  });

  test('does not split panes outside tui mode', async () => {
    const { commands, state } = setup();
    const { ctx, notifications } = makeCtx('rpc');

    await commands.sidefork.handler('right', ctx);

    assert.equal(state.execCalled, false);
    assert.deepEqual(notifications.at(-1), {
      message: 'Sidefork requires the interactive Pi UI',
      level: 'error'
    });
  });

  test('accepts a direction case-insensitively with surrounding whitespace', async () => {
    const { commands, state } = setup();
    const { ctx, notifications } = makeCtx('rpc');

    await commands.sidefork.handler('  Up ', ctx);

    assert.equal(state.execCalled, false);
    assert.equal(notifications.at(-1)?.message, 'Sidefork requires the interactive Pi UI');
  });

  test('defaults to right when no direction is given', async () => {
    const { commands, state } = setup();
    const { ctx, notifications } = makeCtx('tui');
    ctx.sessionManager = {
      getSessionFile: () => '/nonexistent/session.jsonl',
      getSessionDir: () => '/nonexistent',
      getLeafId: () => 'leaf'
    } as never;

    vi.stubEnv('TMUX', '/tmp/tmux-test,1,0');
    vi.stubEnv('TMUX_PANE', '%13');
    vi.stubEnv('REX_BLOCK', 'block:nested-in-rex');
    await commands.sidefork.handler('  ', ctx);

    assert.equal(notifications.length, 0);
    assert.deepEqual(state.execCalls, [
      ['tmux', ['split-window', '-h', '-t', '%13', '-c', ctx.cwd, 'pi']]
    ]);
  });

  test('reports that a supported terminal is required without trying to spawn one', async () => {
    const { commands, state } = setup();
    const { ctx, notifications } = makeCtx('tui');

    await commands.sidefork.handler('', ctx);

    assert.equal(state.execCalled, false);
    assert.deepEqual(notifications, [{ message: 'Sidefork requires tmux or Rex', level: 'error' }]);
  });

  test.each([
    ['left', 'left'],
    ['right', 'right'],
    ['  UP ', 'above'],
    ['down', 'below']
  ])('opens a Rex pane for an unsaved session (%s)', async (direction, split) => {
    const { commands, state } = setup();
    const { ctx, notifications } = makeCtx('tui');
    ctx.sessionManager = {
      getSessionFile: () => '/nonexistent/session.jsonl',
      getSessionDir: () => '/nonexistent',
      getLeafId: () => undefined
    };
    vi.stubEnv('REX_BLOCK', 'block:origin');

    await commands.sidefork.handler(direction, ctx);

    assert.equal(notifications.length, 0);
    assert.deepEqual(state.execCalls, [
      [
        'rex',
        [
          '--autostart=false',
          'split',
          '-b',
          'block:origin',
          `--split=${split}`,
          '-c',
          ctx.cwd,
          '--',
          'pi'
        ]
      ]
    ]);
  });

  test('starts another ephemeral session when Pi was launched with --no-session', async () => {
    const { commands, state } = setup();
    const { ctx, notifications } = makeCtx('tui');
    ctx.sessionManager = SessionManager.inMemory();
    vi.stubEnv('REX_BLOCK', 'block:origin');
    const argvLength = process.argv.length;
    try {
      process.argv.push('--no-session');
      await commands.sidefork.handler('', ctx);
    } finally {
      process.argv.length = argvLength;
    }

    assert.equal(notifications.length, 0);
    assert.deepEqual(state.execCalls[0][1].slice(-3), ['--', 'pi', '--no-session']);
  });

  test('forks the live active leaf into a persisted session when the Rex split succeeds', async () => {
    const { commands, state } = setup();
    const { ctx, notifications } = makeCtx('tui');
    const argvLength = process.argv.length;
    await withForkSession(async ({ directory, session, source, root, leaf, sibling }) => {
      try {
        ctx.cwd = directory;
        ctx.sessionManager = session;
        const sourceContents = readFileSync(source, 'utf8');
        const extension = join(directory, 'temp extension.ts');
        process.argv.push('-e', extension);
        vi.stubEnv('REX_BLOCK', 'block:origin');

        await commands.sidefork.handler('down', ctx);

        const [command, args] = state.execCalls[0];
        assert.equal(command, 'rex');
        const fork = args.at(-1) as string;
        assert.deepEqual(args.slice(-6), ['--', 'pi', '-e', extension, '--session', fork]);
        assert.notEqual(fork, source);
        assert.equal(readFileSync(source, 'utf8'), sourceContents);
        assert.equal(session.getLeafId(), leaf);

        const forked = SessionManager.open(fork);
        assert.equal(forked.getHeader()?.parentSession, source);
        assert.deepEqual(
          forked.getBranch().map((entry) => entry.id),
          [root, leaf]
        );
        assert.ok(!forked.getEntries().some((entry) => entry.id === sibling));
        assert.equal(notifications.at(-1)?.level, 'info');
      } finally {
        process.argv.length = argvLength;
      }
    });
  });

  // A timeout or failed post-split hook can leave a pane that still needs the fork file.
  test.each([
    {
      name: 'Rex CLI exit',
      backend: 'rex',
      result: { code: 1, stdout: '', stderr: 'block not found', killed: false },
      error: 'block not found'
    },
    {
      name: 'Rex timeout',
      backend: 'rex',
      result: { code: 143, stdout: '', stderr: '', killed: true },
      error: '143'
    },
    {
      name: 'tmux no space',
      backend: 'tmux',
      result: { code: 1, stdout: '', stderr: 'no space for new pane', killed: false },
      error: 'no space for new pane'
    },
    {
      name: 'tmux after-split-window hook failure',
      backend: 'tmux',
      result: { code: 23, stdout: '', stderr: 'after-split-window hook failed', killed: false },
      error: 'after-split-window hook failed'
    },
    {
      name: 'tmux launch rejection',
      backend: 'tmux',
      result: new Error('spawn tmux ENOENT'),
      error: 'spawn tmux ENOENT'
    }
  ] as const)('retains the fork file after $name', async ({ backend, result, error }) => {
    let entriesDuringSplit: string[] = [];
    await withForkSession(async ({ directory, session, source, root, leaf }) => {
      const { commands, state } = setup(result, () => {
        entriesDuringSplit = readdirSync(directory);
      });
      const { ctx, notifications } = makeCtx('tui');
      ctx.cwd = directory;
      ctx.sessionManager = session;
      const sourceContents = readFileSync(source, 'utf8');
      if (backend === 'tmux') {
        vi.stubEnv('TMUX', '/tmp/tmux-test,1,0');
        vi.stubEnv('TMUX_PANE', '%13');
      }
      vi.stubEnv('REX_BLOCK', 'block:origin');

      await commands.sidefork.handler('down', ctx);

      const files = readdirSync(directory).filter((file) => file !== basename(source));
      assert.equal(files.length, 1);
      const fork = join(directory, files[0]);
      assert.equal(state.execCalls.length, 1);
      const [command, args] = state.execCalls[0];
      assert.equal(command, backend);
      if (backend === 'rex') {
        assert.deepEqual(args.slice(-2), ['--session', fork]);
      } else {
        assert.ok(args.at(-1)?.endsWith(`'--session' ${shellQuote(fork)}`));
      }

      assert.deepEqual(entriesDuringSplit.sort(), [basename(source), files[0]].sort());
      assert.equal(readFileSync(source, 'utf8'), sourceContents);
      const forked = SessionManager.open(fork);
      assert.equal(forked.getHeader()?.parentSession, source);
      assert.deepEqual(
        forked.getBranch().map((entry) => entry.id),
        [root, leaf]
      );

      assert.equal(notifications.length, 1);
      assert.equal(notifications[0].level, 'error');
      assert.match(notifications[0].message, backend === 'rex' ? /Rex/ : /tmux/);
      assert.ok(notifications[0].message.includes(error));
      assert.ok(notifications[0].message.includes(fork));
    });
  });

  test('writes a summary-only live leaf as a valid fork before launching the pane', async () => {
    const directory = mkdtempSync(join(tmpdir(), "pi summary-only fork's session "));
    try {
      const session = SessionManager.create(directory, directory);
      session.appendMessage({ role: 'user', content: 'abandoned branch', timestamp: 0 });
      const summary = session.branchWithSummary(null, 'Summary of the abandoned branch');
      const source = session.getSessionFile() as string;
      assert.equal(session.getLeafId(), summary);
      const sourceContents = readFileSync(source, 'utf8');

      let launch: { fork: string; exists: boolean; contents: string } | undefined;
      const { commands, state } = setup(undefined, (_command, args) => {
        const fork = args.at(-1) as string;
        const exists = existsSync(fork);
        launch = { fork, exists, contents: exists ? readFileSync(fork, 'utf8') : '' };
      });
      const { ctx, notifications } = makeCtx('tui');
      ctx.cwd = directory;
      ctx.sessionManager = session;
      vi.stubEnv('REX_BLOCK', 'block:origin');

      await commands.sidefork.handler('right', ctx);

      // Assert against the launch snapshot so the handler can't catch assertion failures.
      assert.equal(state.execCalls.length, 1);
      assert.ok(launch);
      const { fork, exists, contents } = launch;
      assert.deepEqual(state.execCalls[0][1].slice(-2), ['--session', fork]);
      assert.notEqual(fork, source);
      assert.ok(exists, 'fork file must exist when the pane launches');
      assert.ok(contents.endsWith('\n'));
      const lines = contents.trimEnd().split('\n');
      const entries = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.equal(entries.length, 2);
      assert.equal(entries[0].type, 'session');
      assert.equal(entries[0].parentSession, source);
      assert.equal(entries[1].type, 'branch_summary');
      assert.equal(entries[1].id, summary);
      assert.equal(entries[1].parentId, null);
      assert.equal(entries[1].summary, 'Summary of the abandoned branch');

      assert.equal(readFileSync(source, 'utf8'), sourceContents);
      const forked = SessionManager.open(fork);
      assert.deepEqual(
        forked.getBranch().map((entry) => entry.id),
        [summary]
      );
      assert.equal(forked.getLeafId(), summary);
      assert.deepEqual(
        notifications.map((item) => item.level),
        ['info']
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each([undefined, ''])(
    'rejects TMUX_PANE=%j when TMUX is set without using Rex or creating a fork',
    async (pane) => {
      await withForkSession(async ({ directory, session, source }) => {
        const { commands, state } = setup();
        const { ctx, notifications } = makeCtx('tui');
        ctx.cwd = directory;
        ctx.sessionManager = session;
        vi.stubEnv('TMUX', '/tmp/tmux-test,1,0');
        vi.stubEnv('TMUX_PANE', pane);
        vi.stubEnv('REX_BLOCK', 'block:nested-in-rex');

        await commands.sidefork.handler('right', ctx);

        assert.equal(state.execCalled, false);
        assert.deepEqual(readdirSync(directory), [basename(source)]);
        assert.equal(notifications.length, 1);
        assert.equal(notifications[0].level, 'error');
      });
    }
  );

  for (const args of ['sideways', 'right left']) {
    test(`shows usage for invalid argument ${JSON.stringify(args)}`, async () => {
      const { commands, state } = setup();
      const { ctx, notifications } = makeCtx('tui');

      await commands.sidefork.handler(args, ctx);

      assert.equal(state.execCalled, false);
      assert.deepEqual(notifications, [
        { message: 'Usage: /sidefork [right|left|down|up] (default: right)', level: 'error' }
      ]);
    });
  }

  test('completes directions by prefix', () => {
    const { commands } = setup();
    const complete = commands.sidefork.getArgumentCompletions;
    assert.ok(complete);

    assert.deepEqual(
      complete('')?.map((item) => item.value),
      ['right', 'left', 'down', 'up']
    );
    assert.deepEqual(
      complete('d')?.map((item) => item.value),
      ['down']
    );
    assert.equal(complete('x'), null);
  });
});
