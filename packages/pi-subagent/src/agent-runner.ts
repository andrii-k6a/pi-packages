import type { JsonValue } from '@earendil-works/pi-ai';
import {
  type AgentSession,
  type AgentToolResult,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionContext,
  getAgentDir,
  type ModelRegistry,
  type ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition
} from '@earendil-works/pi-coding-agent';
import type { TSchema } from 'typebox';
import { subagentSystemPrompt } from './prompts.js';

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Thinking = (typeof THINKING_LEVELS)[number];

export const SUBMIT_TOOL = 'submit_result';

/** How long a child may take to stop after an abort before the runner gives up on it. */
const ABORT_GRACE_MS = 5_000;

type Model = NonNullable<ExtensionContext['model']>;
type Usage = NonNullable<AgentToolResult['usage']>;

export type SessionLike = Pick<
  AgentSession,
  'subscribe' | 'prompt' | 'abort' | 'dispose' | 'messages'
>;

export interface SessionOptions {
  cwd: string;
  model: Model;
  thinking: Thinking;
  tools: string[];
  customTools: ToolDefinition[];
  appendSystemPrompt: string;
  modelRuntime?: ModelRuntime;
}

export type CreateSession = (options: SessionOptions) => Promise<SessionLike>;

type SessionEvent = Parameters<Parameters<SessionLike['subscribe']>[0]>[0];

const LOG_ARGS_MAX = 1_000;
const LOG_RESULT_MAX = 500;

export interface AgentRequest {
  prompt: string;
  /** JSON Schema of an object. When set, the agent must submit its result through a tool. */
  schema?: Record<string, unknown>;
  model: Model;
  modelRuntime?: ModelRuntime;
  thinking: Thinking;
  tools: string[];
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onActivity?: (text: string) => void;
  /** Receives one entry per tool call, assistant message, and retry, for the agent's log. */
  record?: (entry: Record<string, unknown>) => void;
}

export type JsonObject = { [key: string]: JsonValue };

export interface AgentOutcome {
  text: string;
  data?: JsonObject;
  usage: Usage;
  turns: number;
  durationMs: number;
}

/**
 * A failed agent still spent tokens, so its error carries what the child used. `provider` means
 * the model's provider refused or failed the request, as opposed to the agent itself failing.
 */
export class AgentError extends Error {
  readonly usage: Usage;
  readonly kind: 'agent' | 'provider';

  constructor(message: string, usage: Usage, kind: 'agent' | 'provider' = 'agent') {
    super(message);
    this.name = 'AgentError';
    this.usage = usage;
    this.kind = kind;
  }
}

/**
 * Extensions only see a facade over the session's model runtime, which keeps the runtime in a
 * private field. Sharing it gives a child the parent's credentials and providers without loading
 * extensions. Returns undefined when a pi version stops exposing it.
 */
export function modelRuntimeOf(registry: ModelRegistry): ModelRuntime | undefined {
  const runtime = (registry as unknown as { runtime?: Partial<ModelRuntime> }).runtime;
  return typeof runtime?.getModel === 'function' ? (runtime as ModelRuntime) : undefined;
}

/**
 * A child session without skills, prompt templates, or context files. It also skips extensions
 * when it can share the parent's model runtime, so it starts fast and has no side effects.
 * Without a shared runtime, extensions load because one of them may provide the model's provider.
 * The child does not trust the project at `cwd`, because a model chooses that directory. Project
 * settings, extensions, and `.pi/SYSTEM.md` do not apply.
 */
export const createChildSession: CreateSession = async (options) => {
  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.create(options.cwd, agentDir, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir,
    settingsManager,
    noExtensions: options.modelRuntime !== undefined,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    appendSystemPrompt: [options.appendSystemPrompt]
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: options.cwd,
    model: options.model,
    modelRuntime: options.modelRuntime,
    thinkingLevel: options.thinking,
    tools: options.tools,
    customTools: options.customTools,
    resourceLoader,
    settingsManager,
    sessionManager: SessionManager.inMemory()
  });
  return session;
};

export async function runAgent(
  request: AgentRequest,
  createSession: CreateSession = createChildSession
): Promise<AgentOutcome> {
  const { schema } = request;
  if (schema && schema.type !== 'object') {
    throw new Error('schema must be a JSON Schema with type "object"');
  }

  let submitted: JsonObject | undefined;
  const customTools: ToolDefinition[] = [];
  const tools = [...request.tools];
  if (schema) {
    customTools.push(submitTool(schema as TSchema, (value) => (submitted = value)));
    tools.push(SUBMIT_TOOL);
  }

  const started = Date.now();
  const session = await createSession({
    cwd: request.cwd,
    model: request.model,
    modelRuntime: request.modelRuntime,
    thinking: request.thinking,
    tools,
    customTools,
    appendSystemPrompt: subagentSystemPrompt(schema ? SUBMIT_TOOL : undefined)
  });

  let failure: string | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let giveUp = () => {};
  const gaveUp = new Promise<void>((resolve) => {
    giveUp = resolve;
  });
  const stop = (reason: string) => {
    failure ??= reason;
    void session.abort();
    graceTimer ??= setTimeout(giveUp, ABORT_GRACE_MS);
  };
  const timer = setTimeout(
    () => stop(`timed out after ${Math.round(request.timeoutMs / 1000)}s`),
    request.timeoutMs
  );
  const onAbort = () => stop('was aborted');
  request.signal?.addEventListener('abort', onAbort, { once: true });
  const unsubscribe = session.subscribe((event) => {
    if (event.type === 'tool_execution_start') {
      request.onActivity?.(`→ ${event.toolName} ${describeArgs(event.args)}`);
    }
    const entry = logEntry(event);
    if (entry) request.record?.(entry);
  });

  try {
    try {
      if (request.signal?.aborted) onAbort();
      else {
        const prompting = session.prompt(request.prompt);
        prompting.catch(() => {});
        await Promise.race([prompting, gaveUp]);
      }
    } catch (error) {
      if (!failure) throw error;
    } finally {
      clearTimeout(timer);
      clearTimeout(graceTimer);
      request.signal?.removeEventListener('abort', onAbort);
      unsubscribe();
    }

    const assistants = session.messages.filter((message) => message.role === 'assistant');
    const usage = sumUsage(assistants.map((message) => message.usage));
    const last = assistants.at(-1);
    if (failure) throw new AgentError(`agent ${failure}`, usage);
    if (last?.stopReason === 'error') {
      const model = `${request.model.provider}/${request.model.id}`;
      const reason = last.errorMessage ?? 'unknown error';
      throw new AgentError(`provider error (${model}): ${reason}`, usage, 'provider');
    }
    if (last?.stopReason === 'aborted') throw new AgentError('agent failed: aborted', usage);
    if (schema && !submitted) {
      throw new AgentError(`agent finished without calling ${SUBMIT_TOOL}`, usage);
    }
    return {
      text: last ? textOf(last.content) : '',
      data: submitted,
      usage,
      turns: assistants.length,
      durationMs: Date.now() - started
    };
  } finally {
    session.dispose();
  }
}

function submitTool(schema: TSchema, capture: (value: JsonObject) => void) {
  return {
    name: SUBMIT_TOOL,
    label: 'Submit result',
    description: 'Submit your final result. Call it once, when the work is done.',
    parameters: schema,
    async execute(_id, params) {
      capture(params as JsonObject);
      return {
        content: [{ type: 'text', text: 'Result recorded.' }],
        details: {},
        terminate: true
      };
    }
  } satisfies ToolDefinition<TSchema>;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Tool output is cut short in the log, because agents read whole files. */
function logEntry(event: SessionEvent): Record<string, unknown> | undefined {
  switch (event.type) {
    case 'tool_execution_start':
      return {
        event: 'tool',
        name: event.toolName,
        args: clip(JSON.stringify(event.args ?? null), LOG_ARGS_MAX)
      };
    case 'tool_execution_end':
      return {
        event: 'tool_end',
        name: event.toolName,
        isError: event.isError,
        durationMs: event.durationMs,
        result: clip(textOf(event.result?.content), LOG_RESULT_MAX)
      };
    case 'message_end':
      if (event.message.role !== 'assistant') return undefined;
      return {
        event: 'assistant',
        text: textOf(event.message.content),
        stopReason: event.message.stopReason,
        error: event.message.errorMessage,
        cost: event.message.usage.cost.total
      };
    case 'auto_retry_start':
      return {
        event: 'retry',
        attempt: event.attempt,
        of: event.maxAttempts,
        delayMs: event.delayMs,
        error: event.errorMessage
      };
    default:
      return undefined;
  }
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is { type: 'text'; text: string } => part?.type === 'text')
    .map((part) => part.text)
    .join('');
}

function describeArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const record = args as Record<string, unknown>;
  const value = record.path ?? record.pattern ?? record.command ?? Object.values(record)[0];
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}

export function sumUsage(items: Array<Usage | undefined>): Usage {
  const total: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  };
  for (const item of items) {
    if (!item) continue;
    total.input += item.input;
    total.output += item.output;
    total.cacheRead += item.cacheRead;
    total.cacheWrite += item.cacheWrite;
    total.totalTokens += item.totalTokens;
    total.cost.input += item.cost.input;
    total.cost.output += item.cost.output;
    total.cost.cacheRead += item.cost.cacheRead;
    total.cost.cacheWrite += item.cost.cacheWrite;
    total.cost.total += item.cost.total;
  }
  return total;
}
