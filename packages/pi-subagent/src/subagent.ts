import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import {
  AgentError,
  type AgentOutcome,
  modelRuntimeOf,
  runAgent,
  THINKING_LEVELS,
  type Thinking
} from './agent-runner.js';
import { createBudget } from './budget.js';
import { createLimiter } from './limiter.js';
import { createProgress } from './progress.js';
import { guidelines, toolDescription } from './prompts.js';
import { createTranscripts, type Transcripts } from './transcript.js';

const DEFAULT_TOOLS = ['read', 'grep', 'find', 'ls'];
const ALL_TOOLS = [...DEFAULT_TOOLS, 'bash', 'edit', 'write'];
const DEFAULT_THINKING: Thinking = 'low';
const DEFAULT_TIMEOUT_S = 600;
const DEFAULT_MAX_AGENTS = 8;
const DEFAULT_MAX_COST = 8;
const WIDGET_KEY = 'pi-subagent';

export function maxAgents(value: string | undefined = process.env.PI_SUBAGENT_MAX_AGENTS): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_AGENTS;
}

export function maxCost(value: string | undefined = process.env.PI_SUBAGENT_MAX_COST): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_COST;
}

/** Agents called from one codemode script share the script's tool call id as their prefix. */
function scriptRun(toolCallId: string): string {
  const slash = toolCallId.lastIndexOf('/');
  return slash > 0 ? toolCallId.slice(0, slash) : toolCallId;
}

const MAX_TIMEOUT_S = 3600;

/** A timer given 0, a negative number, or more than about 24 days fires at once. */
export function parseTimeout(value: number | undefined): number {
  if (value === undefined) return DEFAULT_TIMEOUT_S;
  if (Number.isFinite(value) && value >= 1 && value <= MAX_TIMEOUT_S) return value;
  throw new Error(`timeoutS must be a number from 1 to ${MAX_TIMEOUT_S}`);
}

/** A made-up `cwd` would start an agent that finds nothing and reports "nothing found". */
export function parseCwd(value: string | undefined, base: string): string {
  if (value === undefined) return base;
  const cwd = resolve(base, value);
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`cwd is not a directory: ${cwd}`);
  }
  return cwd;
}

export function parseThinking(value: string | undefined): Thinking {
  if (value === undefined) return DEFAULT_THINKING;
  if ((THINKING_LEVELS as readonly string[]).includes(value)) return value as Thinking;
  throw new Error(`thinking must be one of: ${THINKING_LEVELS.join(', ')}`);
}

/**
 * Pi also reads `+name`, `-name`, and `*` in a tool list, which change or widen its defaults.
 * Accept only the names this tool declares.
 */
export function parseTools(value: string[] | undefined): string[] {
  if (value === undefined) return [...DEFAULT_TOOLS];
  const invalid = [...new Set(value.filter((name) => !ALL_TOOLS.includes(name)))];
  if (invalid.length > 0) {
    const got = invalid.map((name) => JSON.stringify(name)).join(', ');
    throw new Error(`tools must be one of: ${ALL_TOOLS.join(', ')}. Got: ${got}`);
  }
  return [...new Set(value)];
}

type Model = NonNullable<ExtensionContext['model']>;

/** `provider/id`, or a bare id on the session model's provider (which may contain a slash). Defaults to the session model. */
export function resolveModel(
  spec: string | undefined,
  ctx: Pick<ExtensionContext, 'model' | 'modelRegistry'>
): Model {
  if (spec === undefined) {
    if (!ctx.model) throw new Error('no session model is selected; pass model as provider/id');
    return ctx.model;
  }
  const slash = spec.indexOf('/');
  const named =
    slash > 0 ? ctx.modelRegistry.find(spec.slice(0, slash), spec.slice(slash + 1)) : undefined;
  const bare = ctx.model ? ctx.modelRegistry.find(ctx.model.provider, spec) : undefined;
  const model = named ?? bare;
  if (!model)
    throw new Error(
      `model not found: ${spec}. Use provider/id. List ids with models.getAvailableOfType("chat") in codemode, or pi --list-models.`
    );
  return model;
}

const parameters = Type.Object({
  prompt: Type.String({
    description:
      'The complete task. The agent has no other context: include the goal, the scope as paths, and what to report.'
  }),
  label: Type.Optional(Type.String({ description: 'Short name shown in the progress widget.' })),
  schema: Type.Optional(
    Type.Object(
      {},
      {
        additionalProperties: true,
        description:
          'JSON Schema with type "object". Do not require findings, so "nothing found" validates. The agent submits a matching result, returned in `data`.'
      }
    )
  ),
  model: Type.Optional(
    Type.String({
      description: '`provider/id`. Default: the session model.'
    })
  ),
  thinking: Type.Optional(
    Type.String({ description: `${THINKING_LEVELS.join(', ')}. Default: ${DEFAULT_THINKING}.` })
  ),
  tools: Type.Optional(
    Type.Array(Type.String(), {
      description: `Replaces the default list. Names: ${ALL_TOOLS.join(', ')}. Default: ${DEFAULT_TOOLS.join(', ')}.`
    })
  ),
  cwd: Type.Optional(
    Type.String({
      description:
        'An existing directory. A relative path is resolved against the session directory. Default: the session directory.'
    })
  ),
  timeoutS: Type.Optional(
    Type.Number({
      description: `1 to ${MAX_TIMEOUT_S}. Default: ${DEFAULT_TIMEOUT_S}. Waiting for a free slot does not count. A timed-out agent still costs money and returns nothing.`
    })
  )
});

const outputSchema = Type.Object({
  text: Type.String({
    description: "The agent's final message. Use `data` when `schema` is set."
  }),
  data: Type.Optional(
    Type.Object(
      {},
      {
        additionalProperties: true,
        description: 'The submitted result. Always present when `schema` is set.'
      }
    )
  ),
  turns: Type.Number(),
  durationMs: Type.Number(),
  cost: Type.Number({ description: 'Cost in USD.' }),
  file: Type.Optional(
    Type.String({ description: "Path of the agent's log, one JSON line per event." })
  )
});

/** The session model is in use, so it works. The failed model is left out. */
export function workedModels(
  sessionModel: Model | undefined,
  worked: ReadonlySet<string>,
  failed: string
): string {
  const session = sessionModel ? `${sessionModel.provider}/${sessionModel.id}` : undefined;
  const others = [...worked].filter((name) => name !== session && name !== failed);
  const names = [
    ...(session && session !== failed ? [`${session} (session model)`] : []),
    ...others
  ];
  return names.length > 0
    ? `Models that worked in this pi session: ${names.join(', ')}. Other listed models are untested.`
    : '';
}

export interface SubagentDeps {
  runAgent: typeof runAgent;
  transcripts?: Transcripts;
}

export function createSubagent(deps: SubagentDeps) {
  return (pi: ExtensionAPI) => register(pi, deps);
}

export default createSubagent({ runAgent });

function register(pi: ExtensionAPI, deps: SubagentDeps) {
  const progress = createProgress();
  const agentLimit = maxAgents();
  const costLimit = maxCost();
  const limiter = createLimiter(agentLimit);
  const budget = createBudget(costLimit);
  const transcripts = deps.transcripts ?? createTranscripts();
  /** Models that returned a result in this pi process. The model picks fallbacks from them. */
  const worked = new Set<string>();
  let ticker: ReturnType<typeof setInterval> | undefined;
  let widgetContext: ExtensionContext | undefined;

  const refresh = () => {
    if (!widgetContext?.hasUI) return;
    const lines = progress.render();
    widgetContext.ui.setWidget(WIDGET_KEY, lines.length > 0 ? lines : undefined);
    if (lines.length > 0 && !ticker) {
      ticker = setInterval(refresh, 1000);
      ticker.unref();
    } else if (lines.length === 0 && ticker) {
      clearInterval(ticker);
      ticker = undefined;
    }
  };

  pi.on('session_shutdown', () => {
    if (ticker) clearInterval(ticker);
    ticker = undefined;
    // pi throws when a stale context is read, and agents that are still running will call refresh().
    widgetContext = undefined;
  });

  pi.registerTool({
    name: 'agent',
    label: 'Agent',
    description: toolDescription(),
    promptGuidelines: guidelines(agentLimit, costLimit, transcripts.root),
    parameters,
    outputSchema,
    exposure: 'codemode',
    async execute(id, params, signal, _onUpdate, ctx) {
      const model = resolveModel(params.model, ctx);
      const thinking = parseThinking(params.thinking);
      const tools = parseTools(params.tools);
      const timeoutS = parseTimeout(params.timeoutS);
      const cwd = parseCwd(params.cwd, ctx.cwd);
      const run = scriptRun(id);
      const modelName = `${model.provider}/${model.id}`;
      const firstLine = params.prompt.split('\n', 1)[0] ?? '';
      const label = params.label ?? firstLine.slice(0, 40);
      const handle = progress.add(label);
      widgetContext = ctx;
      refresh();

      let release: (() => void) | undefined;
      try {
        release = await limiter.acquire(signal);
        budget.check(run);
        handle.start();
        refresh();
        const transcript = transcripts.open(run, label);
        transcript.record({
          event: 'start',
          label,
          model: modelName,
          thinking,
          tools,
          cwd,
          timeoutS,
          prompt: params.prompt,
          schema: params.schema
        });
        let outcome: AgentOutcome;
        try {
          outcome = await deps.runAgent({
            prompt: params.prompt,
            schema: params.schema as Record<string, unknown> | undefined,
            model,
            modelRuntime: modelRuntimeOf(ctx.modelRegistry),
            thinking,
            tools,
            cwd,
            timeoutMs: timeoutS * 1000,
            signal,
            onActivity: handle.activity,
            record: transcript.record
          });
        } catch (error) {
          if (error instanceof AgentError) {
            budget.add(run, error.usage.cost.total);
            // Only a returned result carries usage to the session, so a failed agent reports its own.
            if (error.usage.totalTokens > 0) {
              pi.appendUsage({
                kind: 'subagent',
                provider: model.provider,
                model: model.id,
                usage: error.usage,
                note: label
              });
            }
          }
          const message = error instanceof Error ? error.message : String(error);
          transcript.record({ event: 'end', ok: false, error: message });
          const notes: string[] = [];
          if (error instanceof AgentError && error.kind === 'provider') {
            worked.delete(modelName);
            notes.push(workedModels(ctx.model, worked, modelName));
          }
          if (transcript.file) notes.push(`Log: ${transcript.file}`);
          const extra = notes.filter(Boolean).join(' ');
          throw extra ? new Error(`${message}. ${extra}`) : error;
        }
        worked.add(modelName);
        budget.add(run, outcome.usage.cost.total);
        const result = {
          text: outcome.text,
          ...(outcome.data ? { data: outcome.data } : {}),
          turns: outcome.turns,
          durationMs: outcome.durationMs,
          cost: outcome.usage.cost.total
        };
        transcript.record({ event: 'end', ok: true, ...result });
        const structured = { ...result, ...(transcript.file ? { file: transcript.file } : {}) };
        return {
          content: [
            { type: 'text', text: outcome.data ? JSON.stringify(outcome.data) : outcome.text }
          ],
          details: structured,
          structuredContent: structured,
          usage: outcome.usage
        };
      } finally {
        release?.();
        handle.done();
        refresh();
      }
    }
  });
}
