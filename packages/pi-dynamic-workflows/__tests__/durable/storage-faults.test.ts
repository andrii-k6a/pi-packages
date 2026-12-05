import assert from 'node:assert/strict';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { CommitResult, Storage, StorageWrite } from '@earendil-works/pi-durable';
import { expect, test } from 'vitest';
import {
  type CommitFault,
  injectCommitFault,
  injectReadFault,
  STORAGE_READS
} from './storage-faults.js';

const write = (id: number) => ({ type: 'task', value: { id } }) as unknown as StorageWrite;
const batches = [[write(1)], [write(2), write(3)], [write(4)], [write(5)]] as const;
const targets = (id: number) => (batch: readonly StorageWrite[]) =>
  batch.some((item) => idOf(item) === id);

const idOf = (item: StorageWrite) => (item as unknown as { value: { id: number } }).value.id;

/** A storage that records what became durable and which receipts it issued. */
function recording() {
  const durable: number[] = [];
  let seq = 0;
  const commit: Storage['commit'] = async (group, receive) => {
    group.forEach((batch, index) => {
      durable.push(...batch.map(idOf));
      receive(index, ++seq as never);
    });
    return { kind: 'stored', stored: group.length } satisfies CommitResult;
  };
  return { storage: { commit } as unknown as Storage, durable };
}

test.each([
  // before: batches ahead of the target are durable and received; the target and the rest are not.
  ['before', [1, 2, 3], [0, 1], 'rejects'],
  // after: the target is durable too, but its receipt is lost; nothing after it is stored.
  ['after', [1, 2, 3, 4], [0, 1], 'rejects'],
  // refuse: like before, but the call resolves with a tagged refusal at the target's index.
  ['refuse', [1, 2, 3], [0, 1], 'refused']
] as const satisfies readonly (readonly [CommitFault, number[], number[], string])[])(
  'a %s fault keeps earlier commits durable and never stores what follows',
  async (when, durableIds, receipts, outcome) => {
    const { storage, durable } = recording();
    const received: number[] = [];
    const error = new Error('injected');
    injectCommitFault(storage, { when, target: targets(4), error });
    const call = storage.commit(batches, (index) => received.push(index), BACKGROUND_CONTEXT);
    if (outcome === 'rejects') await expect(call).rejects.toBe(error);
    else assert.deepEqual(await call, { kind: 'refused', stored: 2, refused: error });
    assert.deepEqual(durable, durableIds);
    assert.deepEqual(received, receipts);
  }
);

test('a fault on the first batch of a group stores nothing, or stores it without a receipt', async () => {
  for (const when of ['before', 'after'] as const) {
    const { storage, durable } = recording();
    const received: number[] = [];
    injectCommitFault(storage, { when, target: targets(1), error: new Error('injected') });
    await expect(
      storage.commit(batches, (index) => received.push(index), BACKGROUND_CONTEXT)
    ).rejects.toThrow('injected');
    assert.deepEqual(durable, when === 'before' ? [] : [1]);
    assert.deepEqual(received, []);
  }
});

test('an unarmed fault, or a group without the target, commits normally', async () => {
  const { storage, durable } = recording();
  let armed = false;
  let struck = 0;
  injectCommitFault(storage, {
    when: 'before',
    target: targets(2),
    error: new Error('injected'),
    armed: () => armed,
    onFault: () => struck++
  });
  assert.deepEqual(await storage.commit(batches, () => {}, BACKGROUND_CONTEXT), {
    kind: 'stored',
    stored: 4
  });
  assert.equal(struck, 0);
  armed = true;
  await expect(storage.commit([[write(9)]], () => {}, BACKGROUND_CONTEXT)).resolves.toEqual({
    kind: 'stored',
    stored: 1
  });
  await expect(storage.commit(batches, () => {}, BACKGROUND_CONTEXT)).rejects.toThrow('injected');
  assert.equal(struck, 1);
  assert.deepEqual(durable.slice(0, 5), [1, 2, 3, 4, 5]);
});

test('a read fault fails every kind of read while armed, and none otherwise', async () => {
  const calls: string[] = [];
  const stub = Object.fromEntries(
    STORAGE_READS.map((name) => [
      name,
      async () => {
        calls.push(name);
        return name;
      }
    ])
  );
  const storage = stub as unknown as Storage;
  const read = stub as Record<(typeof STORAGE_READS)[number], () => Promise<string>>;
  let armed = false;
  const error = new Error('injected read failure');
  injectReadFault(storage, { armed: () => armed, error });
  for (const name of STORAGE_READS) assert.equal(await read[name](), name);
  armed = true;
  for (const name of STORAGE_READS) await expect(read[name]()).rejects.toBe(error);
  assert.deepEqual(calls, STORAGE_READS, 'a failed read never reaches the real storage');
});
