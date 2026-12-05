import assert from 'node:assert/strict';
import type { CommitResult, Storage, StorageWrite } from '@earendil-works/pi-durable';

type Context = Parameters<Storage['commit']>[2];

/** One atomic commit of the group that `Storage.commit()` receives. */
export type StorageBatch = readonly StorageWrite[];

/**
 * Where a storage fault strikes the commit that holds the target batch:
 * - `before`: the target is not stored and the call rejects (unknown outcome, nothing durable).
 * - `after`: the target is stored, its receipt is lost, and the call rejects.
 * - `refuse`: the target is not stored and the call resolves with a tagged `refused` result.
 */
export type CommitFault = 'before' | 'after' | 'refuse';

export type CommitFaultOptions = {
  when: CommitFault;
  /** Selects the batch (one commit) that fails. The first match in a group is the one. */
  target: (batch: StorageBatch) => boolean;
  error: Error;
  /** Checked on every commit call; the fault strikes only while it returns true. */
  armed?: () => boolean;
  /** Runs when the fault strikes, after the earlier batches of its group were stored. */
  onFault?: () => void;
};

/**
 * Make `storage.commit()` fail one commit the way a disk or connection would.
 *
 * Group commit sends several commits in one call. Commits before the target in that group are
 * stored and received as usual. Nothing after the target is stored, because a storage error is
 * final for its Session. The target's receipt is never delivered, so the Session cannot learn that
 * an `after` commit is durable.
 */
export function injectCommitFault(storage: Storage, options: CommitFaultOptions): void {
  const commit = storage.commit.bind(storage);
  storage.commit = async (batches, receive, context) => {
    const at = options.armed && !options.armed() ? -1 : batches.findIndex(options.target);
    if (at < 0) return commit(batches, receive, context);
    const stored = options.when === 'after' ? at + 1 : at;
    if (stored > 0) {
      const result = await commit(
        batches.slice(0, stored),
        (index, seq) => {
          if (index < at) receive(index, seq);
        },
        context
      );
      // Durable's own refusal of an earlier batch precedes the injected fault.
      if (result.kind === 'refused') return result;
    }
    options.onFault?.();
    if (options.when === 'refuse') {
      return { kind: 'refused', stored: at, refused: options.error } satisfies CommitResult;
    }
    throw options.error;
  };
}

/**
 * Write rows into a database directly (to store an older wire shape): one atomic batch. A refused
 * batch is a tagged result, not an exception, so a test must check it.
 */
export async function commitStored(
  storage: Storage,
  writes: StorageBatch,
  context: Context
): Promise<void> {
  const result = await storage.commit([writes], () => {}, context);
  assert.deepEqual(result, { kind: 'stored', stored: 1 });
}

/** Every read of Storage. An error from any of them is final for its Session. */
export const STORAGE_READS = [
  'conversation',
  'scanConversations',
  'entry',
  'scanEntries',
  'findLatestHeadMarker',
  'task',
  'scanTasks',
  'submission',
  'scanSubmissions',
  'submissionByRequest',
  'findDocument',
  'document',
  'scanDocuments'
] as const satisfies readonly (keyof Storage)[];

/**
 * Fail storage reads while `armed()`. Fail all reads, not one: which read a call reaches depends on
 * what Pi Durable still holds in memory, and the property under test is that any failed read is
 * fatal and clean.
 */
export function injectReadFault(
  storage: Storage,
  options: { armed: () => boolean; error: Error }
): void {
  for (const name of STORAGE_READS) {
    const read = storage[name].bind(storage) as (...args: unknown[]) => Promise<unknown>;
    Object.assign(storage, {
      [name]: async (...args: unknown[]) => {
        if (options.armed()) throw options.error;
        return read(...args);
      }
    });
  }
}
