import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type TranscriptContext
} from '@earendil-works/pi-ai';
import {
  ConversationTranscript,
  type ConversationView,
  type Cursor,
  type EntryLoader,
  type EntryRecord
} from '@earendil-works/pi-durable';
import * as sqlite from '@earendil-works/pi-durable/storage/sqlite/node';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { PAUSED_ENTRY, RESUMED_ENTRY } from '../../src/durable/docs.js';
import { WorkflowHost, type WorkflowRunBinding } from '../../src/durable/host.js';
import { followedView } from '../../src/durable/report.js';
import { runDatabasePath } from '../../src/durable/store.js';
import { commitStored, injectCommitFault } from './storage-faults.js';

vi.mock('@earendil-works/pi-durable/storage/sqlite/node', { spy: true });
const { openNodeSqliteStorage } = await vi.importActual<typeof sqlite>(
  '@earendil-works/pi-durable/storage/sqlite/node'
);

const context = BACKGROUND_CONTEXT;
const NOTE = '[earlier entries are not shown]';

let directory: string;
let cwd: string;
let hosts: WorkflowHost[];
let faux: ReturnType<typeof fauxProvider>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'pi-workflow-host-api-'));
  cwd = join(directory, 'workspace');
  await mkdir(cwd);
  await writeFile(join(cwd, 'notes.txt'), 'durable notes\n');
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
    watchIntervalMs: 20,
    ...options
  });
  hosts.push(value);
  return value;
}

function respond(step: (ctx: TranscriptContext) => ReturnType<typeof fauxAssistantMessage>) {
  faux.setResponses(Array.from({ length: 200 }, () => async (ctx: TranscriptContext) => step(ctx)));
}

const until = (check: () => boolean | Promise<boolean>) =>
  expect.poll(check, { timeout: 8000, interval: 10 }).toBeTruthy();

/** `count` user entries with sparse IDs, as a conversation's entries have holes. */
function userEntries(count: number): EntryRecord[] {
  return Array.from({ length: count }, (_, index) => ({
    id: (index + 1) * 10,
    conversationId: 2,
    kind: 'pi.user',
    model: [{ role: 'user', content: `prompt ${index + 1}` }]
  })) as unknown as EntryRecord[];
}

/** A descending page of `Conversation.entries()`: newest first, `next` while more remain. */
function loaderOver(all: EntryRecord[], calls: { count: number }, fail = false): EntryLoader {
  return async (query, limit) => {
    calls.count++;
    if (fail) throw new Error('page load failed');
    const max = Number(query.maxEntryId);
    const older = all.filter((entry) => Number(entry.id) <= max).reverse();
    return {
      items: older.slice(0, limit),
      ...(older.length > limit ? { next: 'more' as unknown as Cursor } : {})
    };
  };
}

/** The window a fresh conversation watch holds: its newest 50 entries and the ID before them. */
function windowOf(all: EntryRecord[], size = 50): ConversationView {
  const entries = all.slice(-size);
  const before = all[all.length - size - 1]?.id;
  return {
    conversation: {} as ConversationView['conversation'],
    entries,
    ...(before === undefined ? {} : { before }),
    docs: {}
  };
}

const texts = (followed: Awaited<ReturnType<typeof followedView>>) =>
  followed.items.map((item) => item.text);

test('followedView pages a bounded view window back to the whole transcript', async () => {
  const all = userEntries(137);
  const calls = { count: 0 };
  const transcript = new ConversationTranscript(loaderOver(all, calls));
  const followed = await followedView(transcript, windowOf(all), context, 5000);
  assert.deepEqual(
    texts(followed),
    all.map((_, index) => `prompt ${index + 1}`)
  );
  assert.equal(calls.count, 2, 'two pages of 50 cover the 87 entries before the window');
  // The next value of the watch is one more appended entry; nothing is loaded again.
  const more = userEntries(138);
  const next = await followedView(transcript, windowOf(more), context, 5000);
  assert.equal(texts(next).length, 138);
  assert.equal(calls.count, 2);
});

test('followedView keeps the newest entries and says so when the cap is reached', async () => {
  const all = userEntries(400);
  const transcript = new ConversationTranscript(loaderOver(all, { count: 0 }));
  const followed = await followedView(transcript, windowOf(all), context, 120);
  const shown = texts(followed);
  assert.equal(shown[0], NOTE);
  assert.equal(shown.at(-1), 'prompt 400');
  assert.ok(!shown.includes('prompt 1'));
  assert.ok(shown.length <= 120 + 50 + 1, `bounded by the cap and one page: ${shown.length}`);
});

test('followedView shows what it has when a page fails to load', async () => {
  const all = userEntries(120);
  const transcript = new ConversationTranscript(loaderOver(all, { count: 0 }, true));
  const followed = await followedView(transcript, windowOf(all), context, 5000);
  const shown = texts(followed);
  assert.equal(shown[0], NOTE);
  assert.deepEqual(
    shown.slice(1),
    all.slice(-50).map((_, index) => `prompt ${index + 71}`)
  );
});

test('follow delivers a subagent transcript longer than the conversation view window', async () => {
  const ROUNDS = 30;
  let atGate = false;
  let open!: () => void;
  const released = new Promise<void>((resolve) => {
    open = resolve;
  });
  faux.setResponses(
    Array.from({ length: 200 }, () => async (ctx: TranscriptContext) => {
      const rounds = ctx.messages.filter((message) => message.role === 'toolResult').length;
      if (rounds < ROUNDS) {
        return fauxAssistantMessage([fauxToolCall('read', { path: 'notes.txt' })], {
          stopReason: 'toolUse'
        });
      }
      atGate = true;
      await released;
      return fauxAssistantMessage([fauxText('all read')]);
    })
  );
  const runs = host();
  const handle = await runs.start(
    {
      script: `export const meta = { name: 'long', description: 'A long transcript' }
return await agent('work', { label: 'worker' })`,
      cwd
    },
    binding()
  );
  await until(() => atGate);
  const report = await runs.report(handle.runId);
  const conversationId = Object.values(report.attempts[0].agents)[0]?.conversationId;
  assert.ok(conversationId !== undefined);

  const deliveries: Array<{ texts: string[]; roles: string[]; busy: boolean }> = [];
  const stop = await runs.follow(handle.runId, conversationId, ({ items, busy }) =>
    deliveries.push({
      texts: items.map((item) => item.text),
      roles: items.map((item) => item.role),
      busy
    })
  );
  const first = deliveries[0];
  assert.ok(first?.busy, 'the first delivery is the current state of a working agent');
  // One user entry, then a tool call and its result per round: far over the 50-entry window.
  assert.equal(first.texts[0], 'work');
  assert.equal(first.roles.filter((role) => role === 'tool-result').length, ROUNDS);
  assert.ok(
    first.texts.length > 2 * ROUNDS,
    `the whole transcript is shown (${first.texts.length})`
  );
  assert.ok(!first.texts.includes(NOTE));

  open();
  const outcome = await handle.wait();
  assert.equal(outcome.status, 'completed');
  await until(() => deliveries.at(-1)?.busy === false);
  assert.equal(deliveries.at(-1)?.texts.at(-1), 'all read');
  assert.equal(deliveries.at(-1)?.texts[0], 'work');
  stop();
  await handle.close();
});

test('reports reach the log with their Pi Durable kind and the host callback with the bare error', async () => {
  vi.mocked(sqlite.openNodeSqliteStorage).mockImplementation(async (...args) => {
    const storage = await openNodeSqliteStorage(...args);
    injectCommitFault(storage, {
      when: 'before',
      target: (batch) =>
        batch.some((write) => write.type === 'entry' && write.value.kind === 'pi.assistant'),
      error: new Error('injected disk failure')
    });
    return storage;
  });
  respond(() => fauxAssistantMessage('answer'));
  const received: unknown[] = [];
  const runs = host({ onReport: (error) => received.push(error) });
  const handle = await runs.start(
    {
      script: `export const meta = { name: 'reports', description: 'Reports' }
return await agent('go')`,
      cwd
    },
    binding()
  );
  assert.equal((await handle.wait()).status, 'interrupted');
  await until(() => !runs.isActive(handle.runId));

  assert.equal(received.length, 1);
  assert.ok(received[0] instanceof Error, 'a callback written for 1.3 still gets the error itself');
  assert.match((received[0] as Error).message, /injected disk failure/);
  const [line] = (await readFile(join(runs.runsRoot, handle.runId, 'reports.log'), 'utf8'))
    .trimEnd()
    .split('\n');
  const record = JSON.parse(line) as { kind?: string; message: string };
  assert.equal(record.kind, 'storage_failed');
  assert.match(record.message, /injected disk failure/);
});

/** `count` user entries with a pause or resume marker in place of some of them. */
function withMarkers(count: number, markers: Record<number, string>): EntryRecord[] {
  return userEntries(count).map((entry, index) =>
    markers[index] === undefined
      ? entry
      : ({
          id: entry.id,
          conversationId: 2,
          kind: markers[index],
          data: {}
        } as unknown as EntryRecord)
  );
}

test('followedView reads the pause marker only from the entries it keeps', async () => {
  const paused = (all: EntryRecord[], maxEntries: number) =>
    followedView(
      new ConversationTranscript(loaderOver(all, { count: 0 })),
      windowOf(all),
      context,
      maxEntries
    );

  // Marker inside the cap: still paused, and older entries are noted as cut.
  const recent = await paused(withMarkers(200, { 140: PAUSED_ENTRY }), 120);
  assert.equal(recent.paused, true);
  assert.equal(texts(recent)[0], NOTE);
  assert.ok(texts(recent).includes('⏸ paused'));

  // Marker older than the cap: it is not shown, so nothing says paused.
  const dropped = await paused(withMarkers(400, { 5: PAUSED_ENTRY }), 120);
  assert.equal(dropped.paused, false);
  assert.equal(texts(dropped)[0], NOTE);
  assert.ok(!texts(dropped).includes('⏸ paused'));

  // Nothing cut: the latest of several markers decides, in either direction.
  assert.equal((await paused(withMarkers(90, { 10: PAUSED_ENTRY }), 5000)).paused, true);
  const resumed = await paused(withMarkers(90, { 10: PAUSED_ENTRY, 60: RESUMED_ENTRY }), 5000);
  assert.equal(resumed.paused, false);
  assert.ok(!texts(resumed).includes(NOTE));
});

/** The first request of the agent hangs until the host closes; any other one answers. */
function respondHangingFirst(requests: { count: number }) {
  faux.setResponses(
    Array.from(
      { length: 50 },
      () => async (_ctx: TranscriptContext, options?: { signal?: AbortSignal }) => {
        if (requests.count++ === 0) {
          await new Promise<never>((_, reject) =>
            options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true
            })
          );
        }
        return fauxAssistantMessage('answer');
      }
    )
  );
}

test.each([
  // At the limit the generation ends its run instead of sending the request again.
  ['restart_limit', 5, undefined],
  // Cut off once with no retry left: the request in flight counts as a failed attempt.
  ['interrupted', 1, { maxRetries: 0 }]
] as const)(
  'a subagent whose generation Pi Durable ends as %s fails its agent() call with that reason',
  async (reason, restarts, retry) => {
    const requests = { count: 0 };
    respondHangingFirst(requests);
    const settings = retry ? { retry } : undefined;
    const script = `export const meta = { name: 'cutoff', description: 'Cut off' }
return await agent('work', { label: 'worker' })`;
    const first = host(settings ? { settings } : {});
    const handle = await first.start({ script, cwd }, binding());
    await until(() => requests.count === 1);
    await handle.close();

    // What a crash leaves: the generation task counted as cut off `restarts` times in a row.
    const storage = await openNodeSqliteStorage(runDatabasePath(first.runsRoot, handle.runId));
    try {
      const tasks = await storage.scanTasks({ kind: 'pi.generation' }, 10, undefined, context);
      assert.equal(tasks.items.length, 1);
      assert.equal(tasks.items[0].restarts, undefined);
      await commitStored(
        storage,
        [{ type: 'task', value: { ...tasks.items[0], restarts } }],
        context
      );
    } finally {
      await storage.close(context);
    }

    const second = host(settings ? { settings } : {});
    const resumed = await second.resume(handle.runId, {}, binding());
    assert.equal(resumed.mode, 'continued');
    const outcome = await resumed.wait();
    assert.notEqual(outcome.status, 'interrupted', 'the run ends instead of waiting forever');
    assert.equal(requests.count, 1, 'the request that was in flight is not sent again');
    const [row] = Object.values((await second.report(handle.runId)).attempts[0].agents);
    assert.equal(row.status, 'error');
    assert.match(row.error ?? '', new RegExp(`^subagent did not answer: ${reason}`));
    assert.equal(row.failureKind, 'unknown');
    await resumed.close();
  }
);

const WORK_SCRIPT = `export const meta = { name: 'follow', description: 'Follow an agent' }
return await agent('work', { label: 'worker' })`;

async function conversationOf(runs: WorkflowHost, runId: string): Promise<number> {
  const [row] = Object.values((await runs.report(runId)).attempts[0].agents);
  assert.ok(row?.conversationId !== undefined);
  return row.conversationId;
}

test('a steer for an agent that is not working is refused in the same step and writes nothing', async () => {
  const requests = { count: 0 };
  respondHangingFirst(requests);
  const runs = host();
  const handle = await runs.start({ script: WORK_SCRIPT, cwd }, binding());
  await until(() => requests.count === 1);
  const conversationId = await conversationOf(runs, handle.runId);
  // A paused agent is still `running` in its row, but its conversation is idle: the window in which
  // a check made before submitting would have passed just as the agent finished.
  assert.deepEqual(await runs.pauseAgent(handle.runId, conversationId), {
    paused: true,
    withdrawn: []
  });
  const before = await runs.transcript(handle.runId, conversationId);

  await assert.rejects(
    runs.steer(handle.runId, conversationId, 'too late'),
    /this agent is not working right now/
  );
  assert.deepEqual(await runs.transcript(handle.runId, conversationId), before);
  assert.deepEqual(await runs.withdrawSteers(handle.runId, conversationId), []);

  await runs.resumeAgent(handle.runId, conversationId);
  const outcome = await handle.wait();
  assert.equal(outcome.status, 'completed');
  if (outcome.status === 'completed') assert.equal(outcome.value, 'answer');
  assert.equal(requests.count, 2, 'only the resume reached the model, never the refused steer');
  await handle.close();
});

/** An agent that waits at a gate for its first answer, so there is something to follow. */
async function startGated() {
  let open!: () => void;
  const released = new Promise<void>((resolve) => {
    open = resolve;
  });
  let requests = 0;
  faux.setResponses(
    Array.from({ length: 50 }, () => async () => {
      requests++;
      await released;
      return fauxAssistantMessage('done');
    })
  );
  const runs = host();
  const handle = await runs.start({ script: WORK_SCRIPT, cwd }, binding());
  await until(() => requests === 1);
  return { runs, handle, conversationId: await conversationOf(runs, handle.runId), open };
}

test('a listener that throws is reported and the follow keeps delivering', async () => {
  const { runs, handle, conversationId, open } = await startGated();
  const seen: boolean[] = [];
  const stop = await runs.follow(handle.runId, conversationId, ({ busy }) => {
    seen.push(busy);
    if (seen.length === 1) throw new Error('listener boom');
  });
  // The first delivery threw; following the agent to its end still works.
  assert.deepEqual(seen, [true]);
  open();
  assert.equal((await handle.wait()).status, 'completed');
  await until(() => seen.at(-1) === false);

  const log = (await readFile(join(runs.runsRoot, handle.runId, 'reports.log'), 'utf8'))
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as { kind?: string; message: string });
  assert.deepEqual(
    log.map(({ kind, message }) => [kind, message]),
    [['listener_error', 'listener boom']]
  );
  stop();
  assert.doesNotThrow(stop, 'stopping twice is harmless');
  await handle.close();
});

test('after stop the listener is never called again, even for updates already on their way', async () => {
  const { runs, handle, conversationId, open } = await startGated();
  const seen: boolean[] = [];
  const stop = await runs.follow(handle.runId, conversationId, ({ busy }) => seen.push(busy));
  stop();
  const delivered = seen.length;
  open();
  assert.equal((await handle.wait()).status, 'completed');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(seen.length, delivered);
  await handle.close();
});

/** Stored revisions of one document kind, each a base or a delta. */
function revisionsOf(runsRoot: string, runId: string, kind: string): number {
  const database = new DatabaseSync(runDatabasePath(runsRoot, runId), { readOnly: true });
  try {
    const row = database
      .prepare(
        `SELECT count(*) AS n FROM document_revisions
         WHERE document_id IN (SELECT id FROM documents WHERE kind = ?)`
      )
      .get(kind) as { n: number };
    return row.n;
  } finally {
    database.close();
  }
}

test("no resume path rewrites the run's prompt context, so its never-a-base policy stays bounded", async () => {
  respond(() => fauxAssistantMessage('answer'));
  const script = (
    name: string
  ) => `export const meta = { name: '${name}', description: 'Prompt context' }
return await agent('go')`;
  const first = host();
  const handle = await first.start({ script: script('one'), cwd }, binding());
  assert.equal((await handle.wait()).status, 'completed');
  await handle.close();
  const stored = revisionsOf(first.runsRoot, handle.runId, 'workflow.prompt-context');
  assert.equal(stored, 1, 'written once, with the run');

  // A replacement script starts a new attempt in the same run, the busiest resume path.
  const resumed = await host().resume(handle.runId, { script: script('two') }, binding());
  assert.equal(resumed.mode, 'retried');
  assert.equal((await resumed.wait()).status, 'completed');
  await resumed.close();
  assert.equal(revisionsOf(first.runsRoot, handle.runId, 'workflow.prompt-context'), stored);
  // The same query sees the attempt document change on every commit, so it is not vacuous.
  assert.ok(revisionsOf(first.runsRoot, handle.runId, 'workflow.attempt') > stored);
});
