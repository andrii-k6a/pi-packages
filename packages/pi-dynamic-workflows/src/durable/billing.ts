import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { StoredUsage, WorkflowUsageDelivery } from './docs.js';

/**
 * Included in the parent tool result alongside its usage; the JSONL entry is the delivery receipt.
 * `models` is the number of model usage entries that follow the result in a split offer.
 */
export type WorkflowUsageReceipt = { runId: string; id: string; models?: number };

/** `kind` of the Pi usage entries that carry model-attributed workflow spend. */
export const WORKFLOW_USAGE_KIND = 'workflow';

/** Ties a usage entry to its receipt, so history can show which entries were delivered. */
export function usageNote(receipt: WorkflowUsageReceipt): string {
  return `workflow ${receipt.runId} receipt ${receipt.id}`;
}

/** What the destination's history proves: the tool result, and which model entries (by index). */
export type UsageDeliveryEvidence = { toolResult: boolean; models: Set<number> };

type HistoryEntry = {
  type?: string;
  kind?: string;
  note?: string;
  provider?: string;
  model?: string;
  usage?: Partial<StoredUsage>;
  message?: {
    role?: string;
    toolName?: string;
    toolCallId?: string;
    details?: { usageReceipt?: WorkflowUsageReceipt };
    usage?: Partial<StoredUsage>;
  };
};

/**
 * Read raw history, not the active branch: spend on abandoned branches was still delivered.
 * Never infer delivery from message_end (Pi persists the message only AFTER that event).
 * A missing/unreadable parent file fails closed; it may have been deleted after delivery.
 */
export async function readUsageDelivery(
  delivery: WorkflowUsageDelivery
): Promise<UsageDeliveryEvidence> {
  const evidence: UsageDeliveryEvidence = { toolResult: false, models: new Set() };
  if (!delivery.sessionFile) return evidence;
  const { split } = delivery;
  const note = usageNote(delivery);
  const stream = createReadStream(delivery.sessionFile, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let malformed = false;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      if (malformed) throw new Error('invalid JSONL before the end of the file');
      let entry: HistoryEntry | null;
      try {
        entry = JSON.parse(line);
      } catch {
        // A process may have died during its final append. A one-entry offer ignores only a torn
        // final line. A split offer cannot tell whether that line was one of its entries.
        malformed = true;
        continue;
      }
      if (isToolReceipt(entry, delivery)) {
        // Redacting usage while retaining details must not silently acknowledge unpaid accounting.
        if (covers(entry?.message?.usage, split ? split.toolUsage : delivery.usage)) {
          evidence.toolResult = true;
          if (!split) return evidence;
        }
      } else if (
        split &&
        entry?.type === 'usage' &&
        entry.kind === WORKFLOW_USAGE_KIND &&
        entry.note === note
      ) {
        const index = split.models.findIndex(
          ({ provider, model }) => provider === entry.provider && model === entry.model
        );
        if (index >= 0 && covers(entry.usage, split.models[index].usage)) {
          evidence.models.add(index);
        }
      }
    }
    if (split && malformed) throw new Error('torn final line in a split usage delivery');
    return evidence;
  } catch (error) {
    throw new Error(
      `Cannot reconcile workflow usage receipt ${delivery.id}: parent session ${delivery.sessionFile} is unavailable or invalid. Restore it before resuming, or explicitly acknowledge the receipt if its usage was recorded.`,
      { cause: error }
    );
  } finally {
    lines.close();
    stream.destroy();
  }
}

/**
 * Receipts in a session's raw history whose model entries are missing, for example because the
 * process died after the tool result was persisted.
 */
export function unsettledReceipts(entries: readonly unknown[]): WorkflowUsageReceipt[] {
  const noted = new Map<string, number>();
  const receipts = new Map<string, WorkflowUsageReceipt>();
  for (const raw of entries) {
    const entry = raw as HistoryEntry | null;
    if (entry?.type === 'usage' && entry.kind === WORKFLOW_USAGE_KIND && entry.note) {
      noted.set(entry.note, (noted.get(entry.note) ?? 0) + 1);
    }
    const message = entry?.type === 'message' ? entry.message : undefined;
    const receipt = message?.role === 'toolResult' ? message.details?.usageReceipt : undefined;
    if (message?.toolName === 'workflow' && typeof receipt?.models === 'number') {
      // A later offer for a run settles or replaces the earlier one first, so only the latest
      // receipt of each run can still be pending.
      receipts.set(receipt.runId, receipt);
    }
  }
  return [...receipts.values()].filter(
    (receipt) => (noted.get(usageNote(receipt)) ?? 0) < (receipt.models ?? 0)
  );
}

function covers(actual: Partial<StoredUsage> | undefined, expected: StoredUsage): boolean {
  return (
    (actual?.totalTokens ?? 0) >= expected.totalTokens &&
    (actual?.cost?.total ?? 0) >= expected.cost.total
  );
}

function isToolReceipt(entry: HistoryEntry | null, delivery: WorkflowUsageDelivery): boolean {
  const message = entry?.message;
  const receipt = message?.details?.usageReceipt;
  return (
    entry?.type === 'message' &&
    message?.role === 'toolResult' &&
    message.toolName === 'workflow' &&
    receipt?.id === delivery.id &&
    receipt.runId === delivery.runId &&
    (delivery.toolCallId === undefined || message.toolCallId === delivery.toolCallId)
  );
}
