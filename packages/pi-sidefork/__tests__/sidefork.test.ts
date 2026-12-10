import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs, SessionManager } from '@earendil-works/pi-coding-agent';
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

// Extensions read Pi's command-line arguments from process.argv.
function withArgv(...args: string[]) {
  process.argv = ['node', 'pi', ...args];
}

// The arguments the new Pi process receives from a Rex split.
function childArgs(call: [string, string[]]) {
  const args = call[1];
  return args.slice(args.indexOf('pi', args.indexOf('--')) + 1);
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
  const originalArgv = process.argv;

  beforeEach(() => {
    vi.stubEnv('TMUX', undefined);
    vi.stubEnv('TMUX_PANE', undefined);
    vi.stubEnv('REX_BLOCK', undefined);
    vi.stubEnv('PI_CODING_AGENT_DIR', undefined);
    withArgv();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.argv = originalArgv;
  });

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
  ])('uses interactive startup for unsaved Rex forks (%s)', async (direction, split) => {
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
          '--interactive',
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
    withArgv('--no-session');
    await commands.sidefork.handler('', ctx);

    assert.equal(notifications.length, 0);
    assert.deepEqual(state.execCalls[0][1].slice(-3), ['--', 'pi', '--no-session']);
  });

  test('forks the live active leaf into a persisted session when the Rex split succeeds', async () => {
    const { commands, state } = setup();
    const { ctx, notifications } = makeCtx('tui');
    await withForkSession(async ({ directory, session, source, root, leaf, sibling }) => {
      ctx.cwd = directory;
      ctx.sessionManager = session;
      const sourceContents = readFileSync(source, 'utf8');
      const extension = join(directory, 'temp extension.ts');
      withArgv('-e', extension);
      // Pi never changes its working directory, so flags were typed in the session directory.
      vi.spyOn(process, 'cwd').mockReturnValue(directory);
      vi.stubEnv('REX_BLOCK', 'block:origin');

      await commands.sidefork.handler('down', ctx);

      const [command, args] = state.execCalls[0];
      assert.equal(command, 'rex');
      const fork = args.at(-1) as string;
      assert.deepEqual(childArgs(state.execCalls[0]), [
        '--session-dir',
        session.getCustomSessionDir() as string,
        '-e',
        extension,
        '--session',
        fork
      ]);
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
    });
  });

  test('opens an absolute fork path when the session directory is relative', async () => {
    const { commands, state } = setup();
    const { ctx } = makeCtx('tui');
    const directory = mkdtempSync(join(tmpdir(), 'pi relative sessions '));
    try {
      // Pi writes relative to the directory it started in, and so does this process.
      const session = SessionManager.create(directory, relative(process.cwd(), directory));
      // On Windows, relative() returns an absolute path across drives, and this test would prove nothing.
      assert.ok(!isAbsolute(session.getCustomSessionDir() as string));
      session.appendMessage({ role: 'user', content: 'shared root', timestamp: 0 });
      session.appendMessage({ role: 'user', content: 'current branch', timestamp: 0 });
      ctx.cwd = directory;
      ctx.sessionManager = session;
      vi.stubEnv('REX_BLOCK', 'block:origin');

      await commands.sidefork.handler('right', ctx);

      const args = childArgs(state.execCalls[0]);
      assert.deepEqual(args.slice(0, 3), ['--session-dir', directory, '--session']);
      const fork = args[3];
      assert.ok(isAbsolute(fork), `${fork} must not depend on the new pane's directory`);
      assert.equal(dirname(fork), directory);
      assert.ok(existsSync(fork));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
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

  describe('new pane arguments', () => {
    const unsavedSession = (customSessionDir?: string) => ({
      getSessionFile: () => '/nonexistent/session.jsonl',
      getSessionDir: () => customSessionDir ?? '/nonexistent',
      getCustomSessionDir: () => customSessionDir,
      getLeafId: () => undefined
    });

    async function run(sessionManager: unknown, configure?: (ctx: { cwd: string }) => void) {
      const { commands, state } = setup();
      const { ctx, notifications } = makeCtx('tui');
      ctx.sessionManager = sessionManager as never;
      configure?.(ctx);
      vi.stubEnv('REX_BLOCK', 'block:origin');
      await commands.sidefork.handler('right', ctx);
      return { state, notifications, args: state.execCalls[0] && childArgs(state.execCalls[0]) };
    }

    test('repeats a session directory that is not the default', async () => {
      const { args, notifications } = await run(unsavedSession('/custom/sessions'));

      assert.deepEqual(notifications, []);
      assert.deepEqual(args, ['--session-dir', '/custom/sessions']);
    });

    test('repeats a relative session directory as an absolute path from the directory Pi started in', async () => {
      const start = join(tmpdir(), 'pi started here');
      vi.spyOn(process, 'cwd').mockReturnValue(start);

      // The session was resumed from another project, so the new pane starts elsewhere.
      const { args, notifications } = await run(unsavedSession('sessions'), (ctx) => {
        ctx.cwd = join(tmpdir(), 'pi resumed here');
      });

      assert.deepEqual(notifications, []);
      assert.deepEqual(args, ['--session-dir', resolve(start, 'sessions')]);
    });

    test('repeats an agent directory that is not the default', async () => {
      const root = mkdtempSync(join(tmpdir(), 'pi agent dir '));
      try {
        vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'agent'));
        withArgv('--agent-dir', join(root, 'agent'));

        const saved = await run(unsavedSession('/custom/sessions'));
        assert.deepEqual(saved.args, [
          '--agent-dir',
          join(root, 'agent'),
          '--session-dir',
          '/custom/sessions'
        ]);

        const ephemeral = await run(SessionManager.inMemory(), () => withArgv('--no-session'));
        assert.deepEqual(ephemeral.args, ['--agent-dir', join(root, 'agent'), '--no-session']);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('does not repeat the default agent directory', async () => {
      vi.stubEnv('PI_CODING_AGENT_DIR', join(homedir(), '.pi', 'agent'));

      const { args } = await run(unsavedSession());

      assert.deepEqual(args, []);
    });

    test('keeps an ephemeral session out of session storage', async () => {
      withArgv('--no-session', '--session-dir', '/custom/sessions', '-t', 'read');
      const { args } = await run(SessionManager.inMemory());

      assert.deepEqual(args, ['-t', 'read', '--no-session']);
    });

    test('repeats restriction and resource flags in order and nothing else', async () => {
      const root = mkdtempSync(join(tmpdir(), 'pi flags '));
      try {
        const agentDir = join(root, 'agent');
        vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
        const repeated = [
          '-ne',
          '-e',
          './ext.ts',
          '--extension',
          'builtin:mcp',
          '-t',
          'read,grep',
          '--exclude-tools',
          'bash',
          '-nbt',
          '-nt',
          '--no-mcp',
          '-ns',
          '--skill',
          './skills',
          '-np',
          '--prompt-template',
          './prompts',
          '--no-themes',
          '--theme',
          './theme.json',
          '-nc',
          // A flag value can look like a flag.
          '--system-prompt',
          '-a',
          '--append-system-prompt',
          'Be brief',
          '--models',
          'anthropic/*,openai/*',
          '-na'
        ];
        withArgv(
          '--api-key',
          'sk-secret',
          '--agent-dir',
          agentDir,
          ...repeated.slice(0, 12),
          '--provider',
          'openai',
          '--model',
          'gpt:high',
          '--thinking',
          'high',
          '--name',
          'Work',
          ...repeated.slice(12),
          '--approve',
          '-a',
          '--continue',
          '--session',
          'old-session',
          '--session-id',
          'id',
          '--fork',
          'other',
          '--session-dir',
          '/ignored/by/argv',
          '--use-theme',
          'dark',
          '--tui-mode',
          'regular',
          '--verbose',
          '--offline',
          '--plan',
          '--extension=./not-a-pi-flag.ts',
          '@notes.md',
          'fix the failing test'
        );

        const { args } = await run(unsavedSession());

        assert.deepEqual(args, ['--agent-dir', agentDir, ...repeated]);
        const parsed = parseArgs(args as string[]);
        assert.deepEqual(parsed.diagnostics, []);
        assert.deepEqual(parsed.messages, []);
        assert.deepEqual(parsed.fileArgs, []);
        assert.equal(parsed.apiKey, undefined);
        assert.equal(parsed.projectTrustOverride, false);
        assert.equal(parsed.systemPrompt, '-a');
        assert.equal(parsed.unknownFlags.size, 1);
        assert.equal(parsed.unknownFlags.get('agent-dir'), agentDir);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('does not repeat --approve', async () => {
      withArgv('-a', '--no-extensions', '--approve');

      const { args } = await run(unsavedSession());

      assert.deepEqual(args, ['--no-extensions']);
    });

    test('refuses to repeat flags typed in another directory than the session runs in', async () => {
      await withForkSession(async ({ directory, session, source }) => {
        withArgv('-e', './ext.ts');
        const { state, notifications } = await run(session, (ctx) => {
          ctx.cwd = directory;
        });

        assert.equal(state.execCalled, false);
        assert.deepEqual(readdirSync(directory), [basename(source)]);
        assert.equal(notifications.length, 1);
        assert.equal(notifications[0].level, 'error');
      });
    });

    test('forks a session re-rooted to the current directory into that directory', async () => {
      const root = mkdtempSync(join(tmpdir(), "pi re-rooted fork's session "));
      try {
        const agentDir = join(root, 'agent');
        const oldCwd = join(root, 'old project');
        const newCwd = join(root, 'new project');
        mkdirSync(newCwd);
        vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);

        const original = SessionManager.create(oldCwd);
        const first = original.appendMessage({ role: 'user', content: 'first', timestamp: 0 });
        const second = original.appendMessage({ role: 'user', content: 'second', timestamp: 0 });
        const source = original.getSessionFile() as string;
        const sourceContents = readFileSync(source, 'utf8');
        // "Continue in current cwd" opens the session with another working directory.
        const live = SessionManager.open(source, undefined, newCwd);
        assert.equal(live.getCwd(), newCwd);

        const { state, notifications, args } = await run(live, (ctx) => {
          ctx.cwd = newCwd;
        });

        assert.deepEqual(
          notifications.map((item) => item.level),
          ['info']
        );
        assert.equal(state.execCalls.length, 1);
        const fork = (args as string[]).at(-1) as string;
        assert.deepEqual(args, ['--agent-dir', agentDir, '--session', fork]);
        assert.equal(dirname(fork), live.getSessionDir());
        assert.ok(dirname(fork).startsWith(join(agentDir, 'sessions')));
        const forked = SessionManager.open(fork);
        assert.equal(forked.getCwd(), newCwd);
        assert.equal(forked.getHeader()?.parentSession, source);
        assert.deepEqual(
          forked.getBranch().map((entry) => entry.id),
          [first, second]
        );
        assert.equal(readFileSync(source, 'utf8'), sourceContents);
        assert.equal(live.getCwd(), newCwd);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('creates the session folder for a summary-only fork of a re-rooted session', async () => {
      const root = mkdtempSync(join(tmpdir(), 'pi re-rooted summary '));
      try {
        const agentDir = join(root, 'agent');
        const newCwd = join(root, 'new project');
        mkdirSync(newCwd);
        vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);

        const original = SessionManager.create(join(root, 'old project'));
        original.appendMessage({ role: 'user', content: 'abandoned branch', timestamp: 0 });
        const summary = original.branchWithSummary(null, 'Summary of the abandoned branch');
        const live = SessionManager.open(original.getSessionFile() as string, undefined, newCwd);
        assert.equal(live.getLeafId(), summary);
        assert.ok(!existsSync(live.getSessionDir()));

        const { notifications, args } = await run(live, (ctx) => {
          ctx.cwd = newCwd;
        });

        assert.deepEqual(
          notifications.map((item) => item.level),
          ['info']
        );
        const fork = (args as string[]).at(-1) as string;
        assert.equal(dirname(fork), live.getSessionDir());
        const forked = SessionManager.open(fork);
        assert.equal(forked.getCwd(), newCwd);
        assert.deepEqual(
          forked.getBranch().map((entry) => entry.id),
          [summary]
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('stores the fork of a default-storage session in the default folder', async () => {
      const root = mkdtempSync(join(tmpdir(), 'pi default storage '));
      try {
        const agentDir = join(root, 'agent');
        const cwd = join(root, 'project');
        mkdirSync(cwd);
        vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
        const session = SessionManager.create(cwd);
        session.appendMessage({ role: 'user', content: 'hello', timestamp: 0 });
        assert.equal(session.getCustomSessionDir(), undefined);

        const { args } = await run(session, (ctx) => {
          ctx.cwd = cwd;
        });

        const fork = (args as string[]).at(-1) as string;
        assert.deepEqual(args, ['--agent-dir', agentDir, '--session', fork]);
        assert.equal(dirname(fork), session.getSessionDir());
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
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
