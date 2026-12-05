import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Models, Usage } from '@earendil-works/pi-ai';
import type { Harness, UsageState } from '@earendil-works/pi-durable';
import {
  addUsage,
  copyUsage,
  emptyUsage,
  hasUsage,
  subtractUsage,
  sumUsageState
} from '../shared/usage.js';
import {
  readUsageDelivery,
  usageNote,
  WORKFLOW_USAGE_KIND,
  type WorkflowUsageReceipt
} from './billing.js';
import { WorkflowBillingDoc, type WorkflowModelUsage } from './docs.js';

const context = BACKGROUND_CONTEXT;
/** Where the parent tool result lands. Only `sessionFile` and `toolCallId` are persisted. */
export type UsageDestination = {
  sessionFile: string;
  toolCallId: string;
  /** The host appends model-attributed usage to this session itself, so offers may split. */
  attributeModels?: boolean;
  /** Resolves keys that contain more than one slash; without it they stay unattributed. */
  catalog?: Pick<Models, 'getProvider' | 'getModel'>;
};
export type UsageOffer = { usage: Usage; receipt?: WorkflowUsageReceipt; toolUsage?: Usage };
export type AppendWorkflowUsage = (
  record: WorkflowModelUsage & { kind: string; note: string }
) => void;

/**
 * Pi Durable keys model usage `${provider}/${model}` without escaping, and either part can contain
 * a slash. A key with one slash splits there. With more, a split counts only if the catalog knows
 * that provider and model, and exactly one split does. Anything else stays unattributed on the
 * tool result.
 */
export function resolveModelKey(
  key: string,
  catalog?: UsageDestination['catalog']
): { provider: string; model: string } | undefined {
  const splits: Array<{ provider: string; model: string }> = [];
  for (let at = key.indexOf('/'); at >= 0; at = key.indexOf('/', at + 1)) {
    if (at > 0 && at < key.length - 1) {
      splits.push({ provider: key.slice(0, at), model: key.slice(at + 1) });
    }
  }
  if (key.split('/').length === 2) return splits[0];
  const known = splits.filter(({ provider, model }) => {
    try {
      return catalog?.getProvider(provider) !== undefined && catalog.getModel(provider, model);
    } catch {
      return false;
    }
  });
  return known.length === 1 ? known[0] : undefined;
}

/** Commit an offer, not a claim. Reconcile the previous destination before offering again. */
export async function offerUsage(
  harness: Harness,
  runId: string,
  destination: UsageDestination | undefined
): Promise<UsageOffer> {
  await reconcileUsage(harness);
  const buckets = copyBuckets(await harness.usage(context));
  const total = sumUsageState(buckets);
  let offer: UsageOffer = { usage: emptyUsage() };
  await harness.commit(async (tx) => {
    const billing = await tx.doc(WorkflowBillingDoc);
    // Spend with no `reportedBuckets` falls back to the aggregate baseline.
    const baseline = billing.reportedBuckets;
    const tracked = baseline !== undefined || !hasUsage(billing.reported);
    let usage = emptyUsage();
    let toolUsage = emptyUsage();
    const models: WorkflowModelUsage[] = [];
    if (tracked) {
      for (const bucket of ['models', 'tools'] as const) {
        for (const [key, value] of Object.entries(buckets[bucket])) {
          const prior = baseline?.[bucket];
          const delta = subtractUsage(value, prior && Object.hasOwn(prior, key) ? prior[key] : {});
          if (!hasUsage(delta)) continue;
          usage = addUsage(usage, delta);
          const identity =
            bucket === 'models' && destination?.attributeModels
              ? resolveModelKey(key, destination.catalog)
              : undefined;
          if (identity) models.push({ ...identity, usage: delta });
          else toolUsage = addUsage(toolUsage, delta);
        }
      }
    } else {
      usage = subtractUsage(total, billing.reported);
    }
    if (!hasUsage(usage)) return;
    const receipt = { id: randomUUID(), runId };
    const split = destination?.attributeModels && models.length ? { models, toolUsage } : undefined;
    billing.pending = {
      ...receipt,
      usage,
      total,
      ...(tracked ? { buckets } : {}),
      ...(split ? { split } : {}),
      ...(destination
        ? { sessionFile: destination.sessionFile, toolCallId: destination.toolCallId }
        : {})
    };
    offer = {
      usage,
      receipt: split ? { ...receipt, models: split.models.length } : receipt,
      ...(split ? { toolUsage } : {})
    };
  }, context);
  return offer;
}

/**
 * Settle the pending offer from the destination's raw history. A split offer is complete only
 * when the tool result and every model entry are there. `append` writes the missing model entries
 * to that session. Without it, only the proven part is checkpointed and the rest is offered
 * again. `only` limits the work to one receipt addressed to one session file.
 */
export async function reconcileUsage(
  harness: Harness,
  append?: AppendWorkflowUsage,
  only?: { sessionFile: string; receiptId: string }
): Promise<void> {
  const billing = await harness.snapshot(WorkflowBillingDoc, context);
  const pending = billing?.pending;
  if (!pending) return;
  if (only && (pending.sessionFile !== only.sessionFile || pending.id !== only.receiptId)) return;
  let evidence = await readUsageDelivery(pending);
  const { split, buckets } = pending;
  if (!split) {
    if (evidence.toolResult) await acknowledgeUsage(harness, pending.id);
    return;
  }
  if (!buckets) throw new Error(`Workflow usage receipt ${pending.id} has no usage baseline`);

  if (append && evidence.toolResult && evidence.models.size < split.models.length) {
    const note = usageNote(pending);
    split.models.forEach((record, index) => {
      if (!evidence.models.has(index)) append({ kind: WORKFLOW_USAGE_KIND, note, ...record });
    });
    evidence = await readUsageDelivery(pending);
    if (!evidence.toolResult || evidence.models.size !== split.models.length) {
      throw new Error(`Pi did not persist all model usage for workflow receipt ${pending.id}`);
    }
  }
  if (evidence.toolResult && evidence.models.size === split.models.length) {
    await acknowledgeUsage(harness, pending.id);
    return;
  }

  // Nothing of this offer reached its destination: the next offer replaces it.
  if (!evidence.toolResult && evidence.models.size === 0) return;

  // Checkpoint exactly what the history proves. The rest is offered again.
  const attributed = new Map(
    split.models.map(({ provider, model }, index) => [`${provider}/${model}`, index])
  );
  const checkpoint = copyBuckets(billing.reportedBuckets ?? { models: {}, tools: {} });
  const delivered = copyBuckets(buckets);
  for (const [key, usage] of Object.entries(delivered.models)) {
    const index = attributed.get(key);
    if (index === undefined ? evidence.toolResult : evidence.models.has(index)) {
      checkpoint.models[key] = usage;
    }
  }
  if (evidence.toolResult) checkpoint.tools = delivered.tools;
  await harness.commit(async (tx) => {
    const state = await tx.doc(WorkflowBillingDoc);
    if (state.pending?.id !== pending.id) return;
    state.reported = sumUsageState(checkpoint);
    state.reportedBuckets = checkpoint;
    delete state.pending;
  }, context);
}

/** Call only after the receipt/usage has been durably recorded by the embedding host. */
export async function acknowledgeUsage(harness: Harness, receiptId: string): Promise<void> {
  await harness.commit(async (tx) => {
    const billing = await tx.doc(WorkflowBillingDoc);
    if (billing.pending?.id !== receiptId) return;
    // Documents are Chord draft proxies, not structured-cloneable host objects.
    billing.reported = copyUsage(billing.pending.total);
    if (billing.pending.buckets) billing.reportedBuckets = copyBuckets(billing.pending.buckets);
    else delete billing.reportedBuckets;
    delete billing.pending;
  }, context);
}

function copyBuckets(state: UsageState): UsageState {
  const copy = (bucket: UsageState['models']): UsageState['models'] =>
    Object.fromEntries(Object.entries(bucket).map(([key, usage]) => [key, copyUsage(usage)]));
  return { models: copy(state.models), tools: copy(state.tools) };
}
