import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, type Usage } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { Harness, UsageState } from '@earendil-works/pi-durable';
import { afterEach, beforeEach, test } from 'vitest';
import { unsettledReceipts, usageNote } from '../../src/durable/billing.js';
import type { WorkflowBillingState } from '../../src/durable/docs.js';
import {
  type AppendWorkflowUsage,
  acknowledgeUsage,
  offerUsage,
  reconcileUsage,
  resolveModelKey,
  type UsageDestination,
  type UsageOffer
} from '../../src/durable/usage-delivery.js';
import { createWorkflowRunBinding } from '../../src/pi/workflow-tool.js';
import { addUsage, emptyUsage } from '../../src/shared/usage.js';

let directory: string;
let parent: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'workflow-usage-delivery-'));
  parent = join(directory, 'parent.jsonl');
  writeFileSync(parent, `${JSON.stringify({ type: 'session', version: 3, id: 'parent' })}\n`);
});

afterEach(() => rm(directory, { recursive: true, force: true }));

function usage(input: number, output: number, cost: number): Usage {
  return {
    ...emptyUsage(),
    input,
    output,
    totalTokens: input + output,
    cost: { input: 0, output: cost, cacheRead: 0, cacheWrite: 0, total: cost }
  };
}

/** 120 + 60 + 10 tokens and a cost of 6: the ledger every scenario below delivers. */
const SMALL = usage(100, 20, 2);
const LARGE = usage(50, 10, 3);
const SEARCH = usage(7, 3, 1);
function ledger(): UsageState {
  return {
    models: { 'faux/small': SMALL, 'faux/org/large': LARGE },
    tools: { search: SEARCH }
  };
}

/** Pi Durable's storage and ledger, reduced to what billing reads and commits. */
function run(buckets: UsageState = ledger(), initial: Partial<WorkflowBillingState> = {}) {
  let state: WorkflowBillingState = { reported: emptyUsage(), ...initial };
  const harness = {
    usage: async () => structuredClone(buckets),
    snapshot: async () => structuredClone(state),
    commit: async (change: (tx: { doc(): Promise<WorkflowBillingState> }) => Promise<void>) => {
      const draft = structuredClone(state);
      await change({ doc: async () => draft });
      state = draft;
    }
  } as unknown as Harness;
  return { harness, state: () => state };
}

const catalog = {
  getProvider: (id: string) => (id === 'faux' ? { id } : undefined),
  getModel: (provider: string, id: string) =>
    provider === 'faux' && ['small', 'org/large'].includes(id) ? {} : undefined
} as unknown as NonNullable<UsageDestination['catalog']>;
const destination: UsageDestination = {
  sessionFile: '',
  toolCallId: 'call-1',
  attributeModels: true,
  catalog
};

function offer(harness: Harness, options: Partial<UsageDestination> = {}) {
  return offerUsage(harness, 'run-1', { ...destination, sessionFile: parent, ...options });
}

/** A session file other than the parent, or tree links, for entries written by a test. */
type Where = { file?: string; tree?: { id: string; parentId: string | null } };

function persistToolResult(made: UsageOffer, toolCallId = 'call-1', at: Where = {}) {
  const message = {
    role: 'toolResult',
    toolName: 'workflow',
    toolCallId,
    details: { usageReceipt: made.receipt },
    ...((made.toolUsage ?? made.usage) ? { usage: made.toolUsage ?? made.usage } : {})
  };
  const entry = { type: 'message', ...at.tree, message };
  appendFileSync(at.file ?? parent, `${JSON.stringify(entry)}\n`);
}

function persistModel(
  made: UsageOffer,
  provider: string,
  model: string,
  spend: Usage,
  at: Where = {}
) {
  assert.ok(made.receipt);
  appendFileSync(
    at.file ?? parent,
    `${JSON.stringify({
      type: 'usage',
      ...at.tree,
      kind: 'workflow',
      provider,
      model,
      note: usageNote(made.receipt),
      usage: spend
    })}\n`
  );
}

/** What Pi does with pi.appendUsage(): write one entry to the session file. */
function recordingAppend() {
  const calls: Array<Parameters<AppendWorkflowUsage>[0]> = [];
  const append: AppendWorkflowUsage = (record) => {
    calls.push(record);
    appendFileSync(parent, `${JSON.stringify({ type: 'usage', ...record })}\n`);
  };
  return { calls, append };
}

test('a model key with one slash is unambiguous; more slashes need exactly one known provider and model', () => {
  assert.deepEqual(resolveModelKey('faux/small'), { provider: 'faux', model: 'small' });
  for (const key of ['plain', '/model', 'provider/', '']) {
    assert.equal(resolveModelKey(key, catalog), undefined, key);
  }

  assert.deepEqual(resolveModelKey('faux/org/large', catalog), {
    provider: 'faux',
    model: 'org/large'
  });
  // Without the catalog, an unknown provider, or an unknown model, the key proves nothing.
  assert.equal(resolveModelKey('faux/org/large'), undefined);
  assert.equal(resolveModelKey('other/org/large', catalog), undefined);
  assert.equal(resolveModelKey('faux/org/unlisted', catalog), undefined);

  // A provider id with slashes (a URL-derived one) is found only through the catalog.
  const local = {
    getProvider: (id: string) => (id === 'local/llama' ? { id } : undefined),
    getModel: (provider: string, id: string) =>
      provider === 'local/llama' && id === 'q4' ? {} : undefined
  } as unknown as NonNullable<UsageDestination['catalog']>;
  assert.deepEqual(resolveModelKey('local/llama/q4', local), {
    provider: 'local/llama',
    model: 'q4'
  });

  // Two registered readings of one key: refuse to pick.
  const both = {
    getProvider: (id: string) => (id === 'a' || id === 'a/b' ? { id } : undefined),
    getModel: (provider: string, id: string) =>
      (provider === 'a' && id === 'b/c') || (provider === 'a/b' && id === 'c') ? {} : undefined
  } as unknown as NonNullable<UsageDestination['catalog']>;
  assert.equal(resolveModelKey('a/b/c', both), undefined);
});

test('an offer attributes model spend by name and leaves the rest on the tool result, losing and repeating nothing', async () => {
  const { harness, state } = run();
  const made = await offer(harness);

  assert.equal(made.usage.totalTokens, 190);
  assert.equal(made.usage.cost.total, 6);
  // Tool usage has no model identity: it must never be labelled with one.
  assert.deepEqual(made.toolUsage, addUsage(emptyUsage(), SEARCH));
  const models = state().pending?.split?.models;
  assert.deepEqual(models?.map(({ provider, model }) => `${provider}/${model}`).sort(), [
    'faux/org/large',
    'faux/small'
  ]);
  const parts = [made.toolUsage, ...(models ?? []).map((entry) => entry.usage)];
  const sum = parts.reduce((total, part) => addUsage(total, part ?? emptyUsage()), emptyUsage());
  assert.deepEqual(sum, made.usage);
});

test('an ambiguous model key and a destination that does not append stay on the tool result', async () => {
  const { harness } = run();
  const unresolved = await offer(harness, { catalog: undefined });
  // Only the unambiguous key is attributed. The slash-containing key is not guessed.
  assert.equal(unresolved.toolUsage?.totalTokens, 70);
  assert.equal(unresolved.usage.totalTokens, 190);

  const plain = run();
  const aggregate = await offer(plain.harness, { attributeModels: false });
  assert.equal(aggregate.toolUsage, undefined);
  assert.equal(plain.state().pending?.split, undefined);
  assert.equal(aggregate.usage.totalTokens, 190);
});

test('settling appends only the model entries missing from history, then acknowledges the offer', async () => {
  const { harness, state } = run();
  const made = await offer(harness);
  persistToolResult(made);
  persistModel(made, 'faux', 'small', SMALL); // Written before an earlier process died.
  const { calls, append } = recordingAppend();

  await reconcileUsage(harness, append);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'workflow');
  assert.equal(calls[0].provider, 'faux');
  assert.equal(calls[0].model, 'org/large');
  assert.equal(calls[0].usage.totalTokens, 60);
  assert.match(calls[0].note, /run-1 receipt/);
  assert.equal(state().pending, undefined);
  assert.equal((await offer(harness)).receipt, undefined, 'everything is delivered exactly once');
});

test.each([
  { name: 'tool result only', toolResult: true, models: [], tokens: 180, cost: 5 },
  { name: 'tool result and one model', toolResult: true, models: ['small'], tokens: 60, cost: 3 },
  { name: 'one model only', toolResult: false, models: ['small'], tokens: 70, cost: 4 },
  { name: 'nothing', toolResult: false, models: [], tokens: 190, cost: 6 }
])(
  'after a crash with $name persisted, only the undelivered remainder is offered again',
  async ({ toolResult, models, tokens, cost }) => {
    const first = run();
    const made = await offer(first.harness);
    if (toolResult) persistToolResult(made);
    for (const model of models) persistModel(made, 'faux', model, SMALL);

    // A new process: no writer for the old session, so reconcile must not append anything.
    const next = await offer(first.harness, { attributeModels: false, toolCallId: 'call-2' });

    assert.equal(next.usage.totalTokens, tokens);
    assert.equal(next.usage.cost.total, cost);
    assert.notEqual(next.receipt?.id, made.receipt?.id);
  }
);

test('an offer made before per-model delivery is acknowledged by its tool result and later offers stay aggregate', async () => {
  const total = addUsage(addUsage(SMALL, LARGE), SEARCH);
  const { harness, state } = run(ledger(), {
    reported: usage(1, 1, 1),
    pending: {
      id: 'legacy',
      runId: 'run-1',
      usage: addUsage(total, emptyUsage()),
      total,
      sessionFile: parent,
      toolCallId: 'call-0'
    }
  });
  persistToolResult({ usage: total, receipt: { id: 'legacy', runId: 'run-1' } }, 'call-0');

  await reconcileUsage(harness);
  assert.equal(state().pending, undefined);
  assert.equal(state().reportedBuckets, undefined);

  // The run grows. Its old reports have no per-bucket baseline, so nothing can be attributed.
  const grown = ledger();
  grown.models['faux/small'] = addUsage(SMALL, usage(5, 5, 1));
  const later = run(grown, { reported: state().reported });
  const made = await offer(later.harness);
  assert.equal(made.usage.totalTokens, 10);
  assert.equal(made.toolUsage, undefined);
});

test('a torn final line fails closed for a split offer but not for a one-entry offer', async () => {
  const split = run();
  const made = await offer(split.harness);
  persistToolResult(made);
  appendFileSync(parent, '{"type":"usage","kind":"work');
  await assert.rejects(reconcileUsage(split.harness), /Cannot reconcile workflow usage receipt/);

  // Not delivered yet, and the writer died mid-append: the offer simply stays pending.
  const whole = run();
  await offer(whole.harness, { attributeModels: false });
  writeFileSync(parent, `${JSON.stringify({ type: 'session', id: 'parent' })}\n{"type":`);
  await reconcileUsage(whole.harness);
  assert.ok(whole.state().pending);
});

test('imageOutput travels with its model, and a summed total is never claimed as provider-billed', async () => {
  const image: Usage = {
    ...usage(10, 40, 2),
    imageOutput: 30,
    cost: { input: 0, output: 2, cacheRead: 0, cacheWrite: 0, total: 2, totalFromProvider: true }
  };
  const { harness, state } = run({ models: { 'faux/small': image }, tools: {} });
  const made = await offer(harness);
  persistToolResult(made);
  const { calls, append } = recordingAppend();

  await reconcileUsage(harness, append);

  assert.equal(calls[0].usage.imageOutput, 30);
  assert.equal(calls[0].usage.output, 40);
  assert.equal(calls[0].usage.cost.totalFromProvider, undefined);
  assert.equal(made.usage.imageOutput, 30);
  assert.equal(state().reported.imageOutput, 30);
});

test('a receipt on an abandoned branch is delivered: history is read raw, not by the active branch', async () => {
  const { harness, state } = run();
  const made = await offer(harness);
  // header -> a, then two children of a: the leaf is c, and the receipt sits on the branch b left.
  appendFileSync(parent, `${JSON.stringify({ type: 'message', id: 'a', parentId: null })}\n`);
  persistToolResult(made, 'call-1', { tree: { id: 'b', parentId: 'a' } });
  persistModel(made, 'faux', 'small', SMALL, { tree: { id: 'b2', parentId: 'b' } });
  persistModel(made, 'faux', 'org/large', LARGE, { tree: { id: 'b3', parentId: 'b2' } });
  appendFileSync(parent, `${JSON.stringify({ type: 'message', id: 'c', parentId: 'a' })}\n`);

  await reconcileUsage(harness);

  assert.equal(state().pending, undefined);
  assert.equal((await offer(harness)).receipt, undefined, 'the abandoned branch was paid for');
});

test('a fork file with copied entries is no evidence for the parent, and the parent file alone decides', async () => {
  const { harness, state } = run();
  const made = await offer(harness);
  const fork = join(directory, 'fork.jsonl');
  writeFileSync(
    fork,
    `${JSON.stringify({ type: 'session', version: 3, id: 'fork', parentSession: parent })}\n`
  );
  persistToolResult(made, 'call-1', { file: fork });
  persistModel(made, 'faux', 'small', SMALL, { file: fork });
  persistModel(made, 'faux', 'org/large', LARGE, { file: fork });

  await reconcileUsage(harness);
  assert.equal(state().pending?.id, made.receipt?.id, 'copies in another file prove nothing');

  persistToolResult(made);
  persistModel(made, 'faux', 'small', SMALL);
  persistModel(made, 'faux', 'org/large', LARGE);
  await reconcileUsage(harness);
  assert.equal(state().pending, undefined);
});

test('an in-memory session has no file: one aggregate offer, acknowledged at once, and nothing is appended', async () => {
  const binding = createWorkflowRunBinding(
    {
      cwd: directory,
      thinkingLevel: 'off',
      scopedModels: [],
      isProjectTrusted: () => false,
      sessionManager: SessionManager.inMemory(),
      modelRegistry: { runtime: createModels() }
    } as never,
    { attributeModelUsage: true, toolCallId: 'call-1' }
  );
  assert.equal(binding.usageDelivery, undefined, 'there is no destination to reconcile against');

  const { harness, state } = run();
  const made = await offerUsage(harness, 'run-1', binding.usageDelivery);
  assert.equal(made.usage.totalTokens, 190);
  assert.equal(made.toolUsage, undefined);
  assert.equal(state().pending?.split, undefined);

  const { calls, append } = recordingAppend();
  await reconcileUsage(harness, append);
  assert.equal(calls.length, 0);
  assert.ok(made.receipt);
  await acknowledgeUsage(harness, made.receipt.id); // The tool does this before returning.
  assert.equal((await offer(harness)).receipt, undefined);
});

test('recovery lists only receipts whose model entries are missing from raw history', () => {
  const split = { id: 'r1', runId: 'run-1', models: 2 };
  const result = (receipt: object, toolName = 'workflow') => ({
    type: 'message',
    message: { role: 'toolResult', toolName, details: { usageReceipt: receipt } }
  });
  const entry = (receipt: { runId: string; id: string }) => ({
    type: 'usage',
    kind: 'workflow',
    note: usageNote(receipt)
  });

  assert.deepEqual(unsettledReceipts([result(split), entry(split)]), [split]);
  assert.deepEqual(unsettledReceipts([entry(split), result(split), entry(split)]), []);
  // An aggregate receipt has no model entries to wait for, and other tools are not ours.
  assert.deepEqual(unsettledReceipts([result({ id: 'r2', runId: 'run-1' })]), []);
  assert.deepEqual(unsettledReceipts([result(split, 'bash'), null, 'text']), []);
});

test('recovery appends only to the session file the receipt was addressed to', async () => {
  const { harness, state } = run();
  const made = await offer(harness);
  persistToolResult(made);
  assert.ok(made.receipt);
  const { calls, append } = recordingAppend();

  await reconcileUsage(harness, append, {
    sessionFile: join(directory, 'fork.jsonl'),
    receiptId: made.receipt.id
  });
  await reconcileUsage(harness, append, { sessionFile: parent, receiptId: 'another-receipt' });
  assert.equal(calls.length, 0);
  assert.equal(state().pending?.id, made.receipt.id);

  await reconcileUsage(harness, append, { sessionFile: parent, receiptId: made.receipt.id });
  assert.equal(calls.length, 2);
  assert.equal(state().pending, undefined);
});

test('recovery considers only the latest receipt of a run, because a later offer settled the earlier one', () => {
  const result = (id: string, models: number) => ({
    type: 'message',
    message: {
      role: 'toolResult',
      toolName: 'workflow',
      details: { usageReceipt: { id, runId: 'run-1', models } }
    }
  });
  const entry = (id: string) => ({
    type: 'usage',
    kind: 'workflow',
    note: usageNote({ runId: 'run-1', id })
  });

  assert.deepEqual(
    unsettledReceipts([result('r1', 2), entry('r1'), result('r2', 1), entry('r2')]),
    []
  );
  assert.deepEqual(
    unsettledReceipts([result('r1', 2), entry('r1'), result('r2', 1)]).map(({ id }) => id),
    ['r2']
  );
});
