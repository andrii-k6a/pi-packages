import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SettingsManager } from '@earendil-works/pi-coding-agent';
import { test } from 'vitest';
import reviewFeedbackExtension from '../src/feedback.js';

test('feedback command does not open custom TUI outside tui mode', async () => {
  let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
  const pi = {
    registerCommand(name: string, options: { handler: typeof handler }) {
      if (name === 'feedback') handler = options.handler;
    },
    on() {},
    appendEntry() {}
  };

  reviewFeedbackExtension(pi as never);
  assert.ok(handler);

  let customCalled = false;
  const notifications: Array<{ message: string; level: string }> = [];

  await handler('', {
    mode: 'rpc',
    hasUI: true,
    waitForIdle: async () => {},
    ui: {
      custom: async () => {
        customCalled = true;
      },
      notify(message: string, level: string) {
        notifications.push({ message, level });
      },
      setEditorText() {}
    },
    sessionManager: {
      getBranch: () => [
        {
          type: 'message',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'assistant response' }]
          }
        }
      ],
      getSessionDir: () => '/tmp/pi-feedback-test',
      getSessionId: () => 'session',
      getSessionFile: () => undefined
    }
  });

  assert.equal(customCalled, false);
  assert.deepEqual(notifications.at(-1), {
    message: '/feedback requires interactive mode',
    level: 'error'
  });
});

type Launcher = { render(width: number): string[] };

/** Run /feedback in a fake TUI; the launcher's first render opens the external editor. */
async function runFeedback(options: {
  cwd: string;
  sessionDir: string;
  tui?: { start?: () => void };
}) {
  let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
  const entries: Array<{ type: string; data: unknown }> = [];
  const pi = {
    registerCommand(name: string, command: { handler: typeof handler }) {
      if (name === 'feedback') handler = command.handler;
    },
    on() {},
    appendEntry: (type: string, data: unknown) => entries.push({ type, data })
  };
  reviewFeedbackExtension(pi as never);
  assert.ok(handler);

  const notifications: Array<{ message: string; level: string }> = [];
  const editorTexts: string[] = [];
  const tui = { stop() {}, start() {}, requestRender() {}, ...options.tui };

  await handler('', {
    mode: 'tui',
    hasUI: true,
    cwd: options.cwd,
    waitForIdle: async () => {},
    ui: {
      custom: (factory: (...args: unknown[]) => Launcher) =>
        new Promise((resolve) => {
          const launcher = factory(tui, {}, {}, resolve);
          launcher.render(80);
        }),
      notify: (message: string, level: string) => notifications.push({ message, level }),
      setEditorText: (text: string) => editorTexts.push(text)
    },
    sessionManager: {
      getBranch: () => [
        {
          type: 'message',
          message: { role: 'assistant', content: [{ type: 'text', text: 'assistant response' }] }
        }
      ],
      getSessionDir: () => options.sessionDir,
      getSessionId: () => 'session',
      getSessionFile: () => undefined
    }
  });

  return { entries, notifications, editorTexts };
}

/** An editor command that writes `text` into the review file (`$0`, appended by the launcher). */
function writingEditor(text: string): string {
  return `sh -c 'printf "${text}\\n" > "$0"'`;
}

/** Fresh agent dir, project dir and session dir, with Pi and editor env pointed at them. */
function sandbox(options: {
  global?: string;
  project?: string;
  env?: { VISUAL?: string; EDITOR?: string };
}) {
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-feedback-agent-'));
  const cwd = mkdtempSync(join(tmpdir(), 'pi-feedback-project-'));
  const sessionDir = mkdtempSync(join(tmpdir(), 'pi-feedback-session-'));
  if (options.global !== undefined) {
    writeFileSync(
      join(agentDir, 'settings.json'),
      JSON.stringify({ externalEditor: options.global })
    );
  }
  if (options.project !== undefined) {
    mkdirSync(join(cwd, '.pi'));
    writeFileSync(
      join(cwd, '.pi', 'settings.json'),
      JSON.stringify({ externalEditor: options.project })
    );
  }

  const names = ['PI_CODING_AGENT_DIR', 'VISUAL', 'EDITOR'] as const;
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  for (const name of ['VISUAL', 'EDITOR'] as const) {
    const value = options.env?.[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const restore = () => {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    for (const dir of [agentDir, cwd, sessionDir]) rmSync(dir, { recursive: true, force: true });
  };
  return { agentDir, cwd, sessionDir, restore };
}

test('feedback opens the editor from the global externalEditor setting, ahead of EDITOR', async () => {
  const box = sandbox({ global: writingEditor('edited by global'), env: { EDITOR: 'false' } });
  try {
    const { entries, editorTexts } = await runFeedback(box);

    assert.deepEqual(editorTexts, ['[Review feedback]\n\n']);
    const pending = entries.find((entry) => entry.type === 'review-feedback-pending');
    assert.ok(pending);
    assert.match((pending.data as { diff: string }).diff, /edited by global/);
  } finally {
    box.restore();
  }
});

test('feedback ignores a project externalEditor, which Pi would otherwise merge in', async () => {
  const box = sandbox({
    global: writingEditor('edited by global'),
    project: writingEditor('edited by project')
  });
  try {
    // The fixture is real: a trusted project does override the global value in Pi's merged view.
    const merged = SettingsManager.create(box.cwd, box.agentDir, { projectTrusted: true });
    assert.equal(merged.getSettings().externalEditor, writingEditor('edited by project'));

    const { entries } = await runFeedback(box);

    const pending = entries.find((entry) => entry.type === 'review-feedback-pending');
    assert.ok(pending);
    const { diff } = pending.data as { diff: string };
    assert.match(diff, /edited by global/);
    assert.doesNotMatch(diff, /edited by project/);
  } finally {
    box.restore();
  }
});

test('feedback does not run an editor that only a project chose', async () => {
  const box = sandbox({ project: writingEditor('edited by project') });
  try {
    const { entries, notifications } = await runFeedback(box);

    assert.equal(entries.length, 0);
    assert.equal(
      notifications.at(-1)?.message,
      'Review feedback skipped: No external editor is configured. Set externalEditor in Pi settings, or VISUAL or EDITOR.'
    );
  } finally {
    box.restore();
  }
});

test('feedback falls back to EDITOR, and skips with a warning when nothing is configured', async () => {
  const withEditor = sandbox({ env: { EDITOR: writingEditor('edited by EDITOR') } });
  try {
    const { entries } = await runFeedback(withEditor);
    const pending = entries.find((entry) => entry.type === 'review-feedback-pending');
    assert.ok(pending);
    assert.match((pending.data as { diff: string }).diff, /edited by EDITOR/);
  } finally {
    withEditor.restore();
  }

  const none = sandbox({});
  try {
    const { entries, notifications } = await runFeedback(none);

    assert.equal(entries.length, 0);
    assert.deepEqual(notifications.at(-1), {
      message:
        'Review feedback skipped: No external editor is configured. Set externalEditor in Pi settings, or VISUAL or EDITOR.',
      level: 'warning'
    });
  } finally {
    none.restore();
  }
});

test('feedback removes its private review file once the editor closes', async () => {
  const record = join(mkdtempSync(join(tmpdir(), 'pi-feedback-record-')), 'editor.txt');
  // `$0` is the review file the launcher appends to the command.
  const editor = `sh -c 'echo "$0" > "${record}"; ls -l "$0" >> "${record}"; printf "edited\\n" > "$0"'`;
  const box = sandbox({ env: { EDITOR: editor } });
  try {
    const { entries } = await runFeedback(box);

    assert.ok(entries.some((entry) => entry.type === 'review-feedback-pending'));
    const [file, permissions] = readFileSync(record, 'utf8').split('\n');
    assert.match(permissions, /^-rw-------/);
    assert.equal(existsSync(file), false);
  } finally {
    box.restore();
    rmSync(dirname(record), { recursive: true, force: true });
  }
});

test('feedback still finishes, and removes its review file, when the TUI cannot restart', async () => {
  const record = join(mkdtempSync(join(tmpdir(), 'pi-feedback-record-')), 'editor.txt');
  const editor = `sh -c 'echo "$0" > "${record}"; printf "edited\\n" > "$0"'`;
  const box = sandbox({ env: { EDITOR: editor } });
  try {
    const { entries, notifications } = await runFeedback({
      ...box,
      tui: {
        start() {
          throw new Error('terminal lost');
        }
      }
    });

    assert.equal(entries.length, 0);
    assert.equal(notifications.at(-1)?.message, 'Review feedback skipped: terminal lost');
    assert.equal(existsSync(readFileSync(record, 'utf8').trim()), false);
  } finally {
    box.restore();
    rmSync(dirname(record), { recursive: true, force: true });
  }
});

test('feedback reports a review file it cannot write instead of throwing', async () => {
  const box = sandbox({ env: { EDITOR: 'true' } });
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = join(box.cwd, 'missing');
  try {
    const { entries, notifications } = await runFeedback(box);

    assert.equal(entries.length, 0);
    assert.match(notifications.at(-1)?.message ?? '', /^Review feedback skipped: ENOENT/);
  } finally {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    box.restore();
  }
});

// A directory that is not writable also blocks deleting the file in it, and root ignores that.
test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'feedback still returns the edit when it cannot delete its review file',
  async () => {
    const box = sandbox({
      // `$0` is the review file; the editor edits it, then locks its directory.
      env: { EDITOR: `sh -c 'printf "edited\\n" > "$0"; chmod 555 "$(dirname "$0")"'` }
    });
    const reviewTmp = join(box.cwd, 'tmp');
    mkdirSync(reviewTmp);
    const previousTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = reviewTmp;
    try {
      const { entries } = await runFeedback(box);

      assert.ok(entries.some((entry) => entry.type === 'review-feedback-pending'));
    } finally {
      chmodSync(reviewTmp, 0o755);
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      box.restore();
    }
  }
);
