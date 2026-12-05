import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type TranscriptContext,
  type Usage
} from '@earendil-works/pi-ai';
import {
  defineExtension,
  defineTool,
  type Storage,
  type ToolTaskInput
} from '@earendil-works/pi-durable';
import * as sqlite from '@earendil-works/pi-durable/storage/sqlite/node';
import { Type } from 'typebox';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WorkflowHost, type WorkflowRunBinding } from '../../src/durable/host.js';
import { runDatabasePath, runLockOwner } from '../../src/durable/store.js';
import { workflowFailureMessage } from '../../src/pi/workflow-tool.js';
import {
  type CommitFault,
  commitStored,
  injectCommitFault,
  injectReadFault
} from './storage-faults.js';

vi.mock('@earendil-works/pi-durable/storage/sqlite/node', { spy: true });
const { openNodeSqliteStorage } = await vi.importActual<typeof sqlite>(
  '@earendil-works/pi-durable/storage/sqlite/node'
);

const context = BACKGROUND_CONTEXT;
const SCRIPT = `export const meta = { name: 'recovery', description: 'Recover committed work' }
const a = await agent('alpha', { label: 'alpha' })
const b = await agent('beta', { label: 'beta' })
return [a, b]`;
let directory: string;
let hosts: WorkflowHost[];
let faux: ReturnType<typeof fauxProvider>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'pi-workflow-compat-'));
  hosts = [];
  faux = fauxProvider();
});

afterEach(async () => {
  await Promise.all(hosts.map((host) => host.closeAll()));
  vi.mocked(sqlite.openNodeSqliteStorage).mockImplementation(openNodeSqliteStorage);
  await rm(directory, { recursive: true, force: true });
});

function binding(): WorkflowRunBinding {
  const models = createModels();
  models.setProvider(faux.provider);
  return {
    models,
    route: { provider: 'faux', modelId: 'faux-1', thinkingLevel: 'off' },
    resolveProfile() {
      throw new Error('no profiles');
    },
    promptContext: async () => ({ contextFiles: [], skills: '', append: '' })
  };
}

function host(options: ConstructorParameters<typeof WorkflowHost>[0] = {}) {
  const value = new WorkflowHost({
    runsRoot: join(directory, 'runs'),
    watchIntervalMs: 10,
    ...options
  });
  hosts.push(value);
  return value;
}

function respond(
  step: (
    ctx: TranscriptContext,
    options?: { signal?: AbortSignal }
  ) => ReturnType<typeof fauxAssistantMessage> | Promise<ReturnType<typeof fauxAssistantMessage>>
) {
  faux.setResponses(Array.from({ length: 30 }, () => step));
}

function prompt(ctx: TranscriptContext) {
  return ctx.messages.find((message) => message.role === 'user')?.content;
}

function until(check: () => boolean | Promise<boolean>) {
  return expect.poll(check, { timeout: 5000, interval: 10 }).toBeTruthy();
}

/** Use real SQLite, injecting failures only at the Storage boundary. */
function interceptStorage(wrap: (storage: Storage) => void) {
  vi.mocked(sqlite.openNodeSqliteStorage).mockImplementation(async (...args) => {
    const storage = await openNodeSqliteStorage(...args);
    wrap(storage);
    return storage;
  });
}

test.each(['before', 'after', 'refuse'] as const)(
  'a %s-commit storage failure interrupts instead of losing the run or retrying in-process',
  async (when) => {
    let armed = false;
    let failed = false;
    let commitsAfterFailure = 0;
    interceptStorage((storage) => {
      const commit = storage.commit.bind(storage);
      storage.commit = async (...args) => {
        if (failed) commitsAfterFailure++;
        return commit(...args);
      };
      injectCommitFault(storage, {
        when,
        target: (batch) =>
          batch.some((write) => write.type === 'entry' && write.value.kind === 'pi.assistant'),
        error: new Error('injected disk failure'),
        armed: () => armed && !failed,
        onFault: () => {
          failed = true;
        }
      });
    });
    const seen: unknown[] = [];
    respond((ctx) => {
      seen.push(prompt(ctx));
      if (prompt(ctx) === 'beta') armed = true;
      return fauxAssistantMessage(`answer ${prompt(ctx)}`);
    });
    const reports: unknown[] = [];
    const runs = host({ onReport: (error) => reports.push(error) });
    const handle = await runs.start({ script: SCRIPT, cwd: directory }, binding());
    const outcome = await handle.wait();
    assert.equal(outcome.status, 'interrupted');
    if (outcome.status !== 'interrupted') return;
    assert.match(outcome.error, /injected disk failure/);
    assert.equal(outcome.snapshot.status, 'interrupted');
    assert.match(workflowFailureMessage(outcome, handle.runId), /injected disk failure/);
    assert.ok(
      workflowFailureMessage(outcome, handle.runId).includes(`"resume": "${handle.runId}"`)
    );
    await until(() => !runs.isActive(handle.runId));
    assert.equal(runLockOwner(runs.runsRoot, handle.runId), undefined);
    assert.equal(commitsAfterFailure, 0);
    assert.equal(reports.length, 1);
    assert.match(
      await readFile(join(runs.runsRoot, handle.runId, 'reports.log'), 'utf8'),
      /injected disk failure/
    );

    vi.mocked(sqlite.openNodeSqliteStorage).mockImplementation(openNodeSqliteStorage);
    seen.length = 0;
    const resumed = await host().resume(handle.runId, {}, binding());
    assert.equal(resumed.mode, 'continued');
    assert.equal(resumed.attemptNumber, 1);
    const result = await resumed.wait();
    assert.equal(result.status, 'completed');
    if (result.status === 'completed')
      assert.deepEqual(result.value, ['answer alpha', 'answer beta']);
    // Only an `after` fault stored the failed commit, so only it keeps beta's answer.
    assert.deepEqual(seen, when === 'after' ? [] : ['beta']);
    await resumed.close();
  }
);

test.each(['before', 'after'] as const satisfies readonly CommitFault[])(
  'a %s-commit failure after worktree creation recovers the same checkout without resetting edits',
  async (when) => {
    const exec = promisify(execFile);
    const git = (...args: string[]) => exec('git', ['-C', directory, ...args]);
    await git('init', '-q');
    await git('config', 'user.name', 'Test');
    await git('config', 'user.email', 'test@example.com');
    await writeFile(join(directory, 'tracked.txt'), 'base');
    await git('add', 'tracked.txt');
    await git('commit', '-qm', 'base');
    interceptStorage((storage) =>
      injectCommitFault(storage, {
        when,
        target: (batch) =>
          batch.some(
            (write) => write.type === 'conversation' && write.value.owner?.taskId !== undefined
          ),
        error: new Error('lost conversation commit')
      })
    );
    respond(() => fauxAssistantMessage('done'));
    const first = host();
    const handle = await first.start(
      {
        script: `export const meta = { name: 'isolation', description: 'Recover isolation' }
return await agent('edit', { isolation: 'worktree' })`,
        cwd: directory
      },
      binding()
    );
    assert.equal((await handle.wait()).status, 'interrupted');
    await handle.close();
    vi.mocked(sqlite.openNodeSqliteStorage).mockImplementation(openNodeSqliteStorage);
    const second = host();
    const before = Object.values((await second.report(handle.runId)).attempts[0].agents)[0];
    assert.ok(before.worktree);
    await writeFile(join(before.worktree.cwd, 'keep.txt'), 'retained edit');
    const resumed = await second.resume(handle.runId, {}, binding());
    assert.equal((await resumed.wait()).status, 'completed');
    await resumed.close();
    const after = Object.values((await second.report(handle.runId)).attempts[0].agents)[0];
    assert.deepEqual(after.worktree, before.worktree);
    assert.equal(await readFile(join(before.worktree.cwd, 'keep.txt'), 'utf8'), 'retained edit');
    assert.equal(
      (await git('worktree', 'list', '--porcelain')).stdout.match(/^worktree /gm)?.length,
      2
    );
  }
);

test('a read failure closes providers and releases the lease even without a waiter', async () => {
  let failReads = false;
  interceptStorage((storage) =>
    injectReadFault(storage, { armed: () => failReads, error: new Error('injected read failure') })
  );
  let running = false;
  let providerClosed = false;
  let wasAborted = false;
  respond(async (ctx, options) => {
    if (prompt(ctx) === 'alpha') return fauxAssistantMessage('answer alpha');
    running = true;
    await new Promise<void>((_resolve, reject) => {
      options?.signal?.addEventListener(
        'abort',
        () => {
          wasAborted = true;
          reject(new Error('aborted'));
        },
        { once: true }
      );
    });
    return fauxAssistantMessage('unreachable');
  });
  const runs = host({
    providers: [
      {
        name: 'fixture',
        open: async () => ({
          extensions: [],
          notes: [],
          close: async () => {
            assert.ok(wasAborted, 'provider must outlive in-flight calls');
            providerClosed = true;
          }
        })
      }
    ]
  });
  const handle = await runs.start({ script: SCRIPT, cwd: directory }, binding());
  let doneCount = 0;
  const stopWatching = handle.watch((snapshot) => {
    doneCount = snapshot.doneCount;
  });
  await until(() => running && doneCount === 1);
  failReads = true;
  await assert.rejects(runs.report(handle.runId), /injected read failure|Session failed/i);
  await until(() => !runs.isActive(handle.runId));
  assert.ok(providerClosed);
  assert.equal(runLockOwner(runs.runsRoot, handle.runId), undefined);
  const outcome = await handle.wait();
  assert.equal(outcome.status, 'interrupted');
  if (outcome.status === 'interrupted') assert.match(outcome.error, /injected read failure/);
  assert.equal(outcome.snapshot.doneCount, 1);
  assert.equal(outcome.snapshot.name, 'recovery');
  stopWatching();
});

test.each(['shutdown', 'storage failure'] as const)(
  'provider leases acquired during %s are released exactly once',
  async (reason) => {
    let failStorage = false;
    let storageClosed = false;
    interceptStorage((storage) => {
      const close = storage.close.bind(storage);
      storage.close = async (...args) => {
        await close(...args);
        storageClosed = true;
      };
      const commit = storage.commit.bind(storage);
      storage.commit = async (...args) => {
        if (failStorage) throw new Error('failure during provider acquisition');
        return commit(...args);
      };
    });
    let opening = false;
    let finishOpening!: () => void;
    const pending = new Promise<void>((resolve) => {
      finishOpening = resolve;
    });
    const closedAfterSession: boolean[] = [];
    const fastClose = vi.fn(async () => {
      closedAfterSession.push(storageClosed);
    });
    const lateClose = vi.fn(async () => {
      closedAfterSession.push(storageClosed);
    });
    const runs = host({
      providers: [
        {
          name: 'fast',
          open: async () => ({ extensions: [], notes: [], close: fastClose })
        },
        {
          name: 'pending',
          open: async () => {
            opening = true;
            await pending;
            return { extensions: [], notes: [], close: lateClose };
          }
        }
      ]
    });
    const starting = runs.start({ script: SCRIPT, cwd: directory }, binding());
    const rejected = assert.rejects(
      starting,
      reason === 'shutdown' ? /closed/ : /Workflow storage failed/
    );
    await until(() => opening);
    const runId = (await readdir(runs.runsRoot)).find((name) => name !== '.locks');
    assert.ok(runId);
    if (reason === 'storage failure') {
      failStorage = true;
      await assert.rejects(
        runs.acknowledgeUsage(runId, 'missing-receipt'),
        /failure during provider acquisition/
      );
      await until(() => !runs.isActive(runId));
    } else {
      await runs.closeAll();
    }
    assert.equal(runLockOwner(runs.runsRoot, runId), undefined);
    const fastClosedAtShutdown = fastClose.mock.calls.length;
    assert.equal(lateClose.mock.calls.length, 0);

    finishOpening();
    await rejected;
    assert.equal(fastClosedAtShutdown, 1);
    assert.equal(lateClose.mock.calls.length, 1);
    assert.deepEqual(closedAfterSession, [true, true], 'providers must outlive the Session');
    await runs.closeAll();
    assert.equal(fastClose.mock.calls.length, 1);
    assert.equal(lateClose.mock.calls.length, 1);
  }
);

test('an uncertain initial commit never deletes a run that SQLite admitted', async () => {
  interceptStorage((storage) =>
    injectCommitFault(storage, {
      when: 'after',
      target: (batch) =>
        batch.some((write) => write.type === 'task' && write.value.kind === 'workflow.run'),
      error: new Error('lost commit acknowledgement')
    })
  );
  const runs = host();
  await assert.rejects(
    runs.start({ script: SCRIPT, cwd: directory }, binding()),
    /Workflow storage failed \(run /
  );
  const [index] = runs.list();
  assert.ok(index, 'the run must remain discoverable without an index cache');
  vi.mocked(sqlite.openNodeSqliteStorage).mockImplementation(openNodeSqliteStorage);
  respond((ctx) => fauxAssistantMessage(`answer ${prompt(ctx)}`));
  const resumed = await host().resume(index.runId, {}, binding());
  assert.equal((await resumed.wait()).status, 'completed');
  await resumed.close();
});

test.each(['before', 'after'] as const)(
  'a %s-commit receipt failure preserves the result and unreported spend',
  async (when) => {
    interceptStorage((storage) =>
      injectCommitFault(storage, {
        when,
        target: (batch) =>
          batch.some(
            (write) => write.type === 'document.create' && write.record.kind === 'workflow.billing'
          ),
        error: new Error('receipt storage failed')
      })
    );
    respond((ctx) => fauxAssistantMessage(`answer ${prompt(ctx)}`));
    const first = host();
    const handle = await first.start({ script: SCRIPT, cwd: directory }, binding());
    const interrupted = await handle.wait();
    assert.equal(interrupted.status, 'interrupted');
    assert.equal(interrupted.snapshot.doneCount, 2);
    await handle.close();
    vi.mocked(sqlite.openNodeSqliteStorage).mockImplementation(openNodeSqliteStorage);
    respond(() => {
      throw new Error('completed agents must not run again');
    });
    const second = host();
    const resumed = await second.resume(handle.runId, {}, binding());
    assert.equal(resumed.mode, 'completed');
    const outcome = await resumed.wait();
    assert.equal(outcome.status, 'completed');
    if (outcome.status !== 'completed') return;
    assert.deepEqual(outcome.value, ['answer alpha', 'answer beta']);
    assert.ok(outcome.unreportedUsage.totalTokens > 0);
    assert.ok(outcome.usageReceipt);
    await resumed.acknowledgeUsage(outcome.usageReceipt.id);
    await resumed.close();
    const again = await second.resume(handle.runId, {}, binding());
    const delivered = await again.wait();
    assert.equal(delivered.status, 'completed');
    if (delivered.status === 'completed') assert.equal(delivered.unreportedUsage.totalTokens, 0);
    await again.close();
  }
);

test.each(['safe', 'unsafe'] as const)(
  'live 1.1 pi.tool records migrate with their %s replay policy intact',
  async (replay) => {
    let executions = 0;
    let ready = false;
    const Probe = defineExtension({
      name: 'probe',
      tools: [
        defineTool({
          name: 'probe',
          description: 'Probe migration',
          parameters: Type.Object({}),
          replay,
          execute: async (_args, _api, ctx) => {
            executions++;
            if (!ready)
              await new Promise<void>((_resolve, reject) => {
                ctx.abortSignal?.addEventListener('abort', () => reject(new Error('closing')), {
                  once: true
                });
              });
            return { output: [{ type: 'text', text: 'probe output' }] };
          }
        })
      ]
    });
    respond((ctx) => {
      const result = ctx.messages.find((message) => message.role === 'toolResult');
      return result
        ? fauxAssistantMessage(JSON.stringify(result))
        : fauxAssistantMessage(fauxToolCall('probe', {}), { stopReason: 'toolUse' });
    });
    const first = host({ extensions: [Probe] });
    const handle = await first.start(
      {
        script: `export const meta = { name: 'legacy', description: 'd' }; return await agent('work')`,
        cwd: directory
      },
      binding()
    );
    await until(() => executions === 1);
    await handle.close();

    // pi.tool v1 has the same model-call checkpoint, but no input/result discriminant. Store that
    // legacy wire shape rather than retaining a second runtime dependency just for this fixture.
    const storage = await sqlite.openNodeSqliteStorage(
      runDatabasePath(first.runsRoot, handle.runId)
    );
    try {
      const tasks = await storage.scanTasks({ kind: 'pi.tool' }, 100, undefined, context);
      assert.equal(tasks.items.length, 1);
      const record = tasks.items[0];
      const input = record.input as ToolTaskInput;
      assert.equal(input.kind, 'model');
      if (input.kind !== 'model') return;
      await commitStored(
        storage,
        [
          {
            type: 'task',
            value: {
              ...record,
              version: 1,
              input: { assistant: input.assistant, callId: input.callId }
            }
          }
        ],
        context
      );
    } finally {
      await storage.close(context);
    }
    ready = true;
    const resumed = await host({ extensions: [Probe] }).resume(handle.runId, {}, binding());
    const outcome = await resumed.wait();
    assert.equal(outcome.status, 'completed');
    assert.equal(executions, replay === 'safe' ? 2 : 1);
    if (outcome.status === 'completed') {
      assert.match(String(outcome.value), replay === 'safe' ? /probe output/ : /interrupted/i);
    }
    await resumed.close();
  }
);

/**
 * A real database from a Pi Durable 1.3.0 workflow host (`sqlite3 .dump`, SQLite schema 1, rows
 * unedited), left when its session closed with the second agent in flight. The first agent ran a
 * `bash` tool call and was paid. Script:
 *
 *   const first = await agent('legacy first: run the tool', { label: 'first' })
 *   const second = await agent('legacy second', { label: 'second' })
 *   return { first, second }
 */
const LEGACY_RUN_ID = '20261205-212350-legacy-71d9';
const LEGACY_FIXTURE = new URL('../fixtures/legacy-1.3.0-interrupted.sql', import.meta.url);
/** What the 1.3.0 provider ledger recorded for the paid first agent (priced faux model). */
const LEGACY_PAID = {
  input: 949,
  output: 18,
  cacheRead: 922,
  cacheWrite: 949,
  totalTokens: 2838,
  cost: 2.31745
};
const LEGACY_SCRIPT = `export const meta = { name: 'legacy', description: 'Saved mid-flight by Pi 1.3.0' }
const first = await agent('legacy first: run the tool', { label: 'first' })
const second = await agent('legacy second', { label: 'second' })
return { first, second }`;

async function installLegacyRun(): Promise<void> {
  const database = runDatabasePath(join(directory, 'runs'), LEGACY_RUN_ID);
  await mkdir(join(database, '..'), { recursive: true });
  const db = new DatabaseSync(database);
  try {
    db.exec(await readFile(LEGACY_FIXTURE, 'utf8'));
  } finally {
    db.close();
  }
}

/** The storage format on disk, read without Pi Durable. */
function storedFormat() {
  const db = new DatabaseSync(runDatabasePath(join(directory, 'runs'), LEGACY_RUN_ID), {
    readOnly: true
  });
  try {
    const { version } = db.prepare('SELECT version FROM durable_schema').get() as {
      version: number;
    };
    const { quoted } = db
      .prepare(`SELECT COUNT(*) AS quoted FROM tasks WHERE kind LIKE '"%'`)
      .get() as { quoted: number };
    return { version, jsonLiteralKinds: quoted > 0 };
  } finally {
    db.close();
  }
}

function assertLegacySpend(usage: Usage) {
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const) {
    assert.ok(usage[key] >= LEGACY_PAID[key], `${key} keeps the 1.3.0 spend`);
  }
}

test('a run saved mid-flight by Pi 1.3.0 migrates on open and resumes without re-issuing paid work', async () => {
  await installLegacyRun();
  assert.deepEqual(
    storedFormat(),
    { version: 1, jsonLiteralKinds: true },
    'the fixture must be a genuine pre-1.4 database'
  );
  const seen: string[] = [];
  respond((ctx) => {
    seen.push(String(prompt(ctx)));
    return fauxAssistantMessage('second done');
  });
  const runs = host();
  assert.equal(runs.list().find((run) => run.runId === LEGACY_RUN_ID)?.status, 'interrupted');

  // Reading the saved run migrates its storage and shows what 1.3.0 recorded, calling no model.
  const saved = await runs.report(LEGACY_RUN_ID);
  assert.equal(saved.status, 'interrupted');
  assert.deepEqual(
    Object.values(saved.attempts[0].agents).map((agent) => [agent.label, agent.status]),
    [
      ['first', 'done'],
      ['second', 'running']
    ]
  );
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const) {
    assert.equal(saved.usage[key], LEGACY_PAID[key], `saved ${key}`);
  }
  assert.ok(Math.abs(saved.usage.cost.total - LEGACY_PAID.cost) < 1e-9);
  assert.deepEqual(seen, []);

  // Each report() opens the Session, and opening counts a task the crash cut off. Pi Durable ends
  // a task cut off `restartLimit` (default 5) times, so repeated inspection must count the crash
  // once.
  for (let opens = 0; opens < 7; opens++) {
    const again = await runs.report(LEGACY_RUN_ID);
    assert.equal(again.status, 'interrupted');
    assert.deepEqual(
      Object.values(again.attempts[0].agents).map((agent) => agent.status),
      ['done', 'running']
    );
  }
  assert.deepEqual(seen, []);

  const resumed = await runs.resume(LEGACY_RUN_ID, {}, binding());
  assert.equal(resumed.mode, 'continued');
  const outcome = await resumed.wait();
  assert.equal(outcome.status, 'completed');
  if (outcome.status !== 'completed') return;
  assert.deepEqual(outcome.value, { first: 'first done', second: 'second done' });
  // The paid agent is not asked again; the one that was in flight runs once.
  assert.deepEqual(seen, ['legacy second']);
  // The 1.3.0 spend is still unreported, and the new calls (cost 0) neither lose nor double it.
  assertLegacySpend(outcome.unreportedUsage);
  assert.ok(outcome.unreportedUsage.totalTokens > LEGACY_PAID.totalTokens);
  assert.ok(Math.abs(outcome.unreportedUsage.cost.total - LEGACY_PAID.cost) < 1e-9);
  assert.ok(outcome.usageReceipt);
  await resumed.close();
  await runs.closeAll();

  const migrated = storedFormat();
  assert.ok(migrated.version > 1, 'opening a 1.3.0 database migrates its schema');
  assert.equal(migrated.jsonLiteralKinds, false, 'task kinds are stored as plain text');
});

test('a Pi 1.3.0 run resumes under a replacement script and reuses the identical paid call', async () => {
  await installLegacyRun();
  const seen: string[] = [];
  respond((ctx) => {
    seen.push(String(prompt(ctx)));
    return fauxAssistantMessage('third done');
  });
  const runs = host();
  const script = LEGACY_SCRIPT.replace(
    "const second = await agent('legacy second', { label: 'second' })\nreturn { first, second }",
    "const third = await agent('legacy third', { label: 'third' })\nreturn { first, third }"
  );
  assert.notEqual(script, LEGACY_SCRIPT);
  const resumed = await runs.resume(LEGACY_RUN_ID, { script }, binding());
  assert.equal(resumed.mode, 'retried');
  assert.equal(resumed.attemptNumber, 2);
  const outcome = await resumed.wait();
  assert.equal(outcome.status, 'completed');
  if (outcome.status !== 'completed') return;
  assert.deepEqual(outcome.value, { first: 'first done', third: 'third done' });
  assert.deepEqual(seen, ['legacy third'], 'the paid first call is reused, not repeated');
  assertLegacySpend(outcome.unreportedUsage);
  await resumed.close();

  const report = await runs.report(LEGACY_RUN_ID);
  assert.deepEqual(
    report.attempts.map((attempt) => attempt.status),
    ['aborted', 'completed']
  );
  const first = Object.values(report.attempts[1].agents).find((agent) => agent.label === 'first');
  assert.equal(first?.reusedFrom, 1);
  assert.equal(first?.status, 'done');
});
