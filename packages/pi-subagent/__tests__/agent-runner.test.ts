import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { type AgentSession, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentError,
  type AgentRequest,
  type CreateSession,
  createChildSession,
  modelRuntimeOf,
  runAgent,
  type SessionLike,
  type SessionOptions,
  SUBMIT_TOOL,
  sumUsage
} from '../src/agent-runner.js';

const usage = (total: number) => ({
  input: 10,
  output: 5,
  cacheRead: 2,
  cacheWrite: 1,
  totalTokens: 18,
  cost: { input: total / 2, output: total / 2, cacheRead: 0, cacheWrite: 0, total }
});

const assistant = (text: string, extra: Record<string, unknown> = {}) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  usage: usage(0.5),
  stopReason: 'stop',
  ...extra
});

interface FakeSession {
  messages: unknown[];
  emit(event: unknown): void;
  disposed: boolean;
  aborted: boolean;
}

/** `script` plays the child's run: it may call tools, emit events, and set messages. */
function fakeSession(
  script: (session: FakeSession, options: SessionOptions) => Promise<void>,
  options: SessionOptions
): FakeSession {
  const listeners: Array<(event: unknown) => void> = [];
  const session = {
    messages: [] as unknown[],
    disposed: false,
    aborted: false,
    emit: (event: unknown) => {
      for (const listener of listeners) listener(event);
    },
    subscribe: (listener: (event: unknown) => void) => {
      listeners.push(listener);
      return () => listeners.splice(listeners.indexOf(listener), 1);
    },
    prompt: () => script(session as unknown as FakeSession, options),
    abort: async () => {
      session.aborted = true;
    },
    dispose: () => {
      session.disposed = true;
    }
  };
  return session as unknown as FakeSession;
}

function harness(script: (session: FakeSession, options: SessionOptions) => Promise<void>) {
  const created: { options?: SessionOptions; session?: FakeSession } = {};
  const createSession: CreateSession = async (options) => {
    created.options = options;
    created.session = fakeSession(script, options);
    return created.session as unknown as SessionLike;
  };
  return { createSession, created };
}

const request = (overrides: Partial<AgentRequest> = {}): AgentRequest => ({
  prompt: 'do it',
  model: { provider: 'p', id: 'm' } as AgentRequest['model'],
  thinking: 'low',
  tools: ['read'],
  cwd: '/work',
  timeoutMs: 5_000,
  ...overrides
});

describe('runAgent', () => {
  it('returns the last assistant text with usage summed over every turn', async () => {
    const { createSession, created } = harness(async (session) => {
      session.messages = [
        { role: 'user', content: 'do it' },
        assistant('thinking out loud'),
        assistant('the answer', { usage: usage(0.25) })
      ];
    });

    const outcome = await runAgent(request(), createSession);

    expect(outcome.text).toBe('the answer');
    expect(outcome.data).toBeUndefined();
    expect(outcome.turns).toBe(2);
    expect(outcome.usage.cost.total).toBeCloseTo(0.75);
    expect(outcome.usage.totalTokens).toBe(36);
    expect(created.options).toMatchObject({
      cwd: '/work',
      thinking: 'low',
      tools: ['read'],
      customTools: []
    });
    expect(created.session?.disposed).toBe(true);
  });

  it('exposes a submit tool matching the schema and returns what the agent submitted', async () => {
    const schema = { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] };
    const { createSession, created } = harness(async (session, options) => {
      const submit = options.customTools[0];
      const result = await submit?.execute('call-1', { n: 7 }, undefined, undefined, {} as never);
      expect(result?.terminate).toBe(true);
      session.messages = [assistant('')];
    });

    const outcome = await runAgent(request({ schema }), createSession);

    expect(outcome.data).toEqual({ n: 7 });
    expect(created.options?.tools).toEqual(['read', SUBMIT_TOOL]);
    expect(created.options?.customTools[0]).toMatchObject({
      name: SUBMIT_TOOL,
      parameters: schema
    });
    expect(created.options?.appendSystemPrompt).toContain(SUBMIT_TOOL);
  });

  it('rejects a schema that is not an object before creating a session', async () => {
    const createSession = vi.fn<CreateSession>();
    await expect(runAgent(request({ schema: { type: 'array' } }), createSession)).rejects.toThrow(
      'type "object"'
    );
    expect(createSession).not.toHaveBeenCalled();
  });

  it('fails when a schema was given and the agent never submitted', async () => {
    const { createSession, created } = harness(async (session) => {
      session.messages = [assistant('I think the answer is 7')];
    });

    await expect(runAgent(request({ schema: { type: 'object' } }), createSession)).rejects.toThrow(
      `without calling ${SUBMIT_TOOL}`
    );
    expect(created.session?.disposed).toBe(true);
  });

  it('reports a provider error from the last assistant message', async () => {
    const { createSession } = harness(async (session) => {
      session.messages = [assistant('', { stopReason: 'error', errorMessage: 'rate limited' })];
    });

    const error = await runAgent(request(), createSession).catch((e: unknown) => e);

    expect(error).toMatchObject({
      message: 'provider error (p/m): rate limited',
      kind: 'provider'
    });
  });

  it('reports an aborted last message as an agent failure, not a provider error', async () => {
    const { createSession } = harness(async (session) => {
      session.messages = [assistant('', { stopReason: 'aborted' })];
    });

    const error = await runAgent(request(), createSession).catch((e: unknown) => e);

    expect(error).toMatchObject({ message: 'agent failed: aborted', kind: 'agent' });
  });

  it('records tool calls, assistant messages, and retries for the log', async () => {
    const entries: Array<Record<string, unknown>> = [];
    const { createSession } = harness(async (session) => {
      session.emit({ type: 'tool_execution_start', toolName: 'read', args: { path: 'a.ts' } });
      session.emit({
        type: 'tool_execution_end',
        toolName: 'read',
        isError: false,
        durationMs: 3,
        result: { content: [{ type: 'text', text: 'x'.repeat(2_000) }] }
      });
      session.emit({
        type: 'auto_retry_start',
        attempt: 1,
        maxAttempts: 3,
        delayMs: 2_000,
        errorMessage: '429'
      });
      session.emit({ type: 'message_end', message: { role: 'user', content: 'ignored' } });
      const done = assistant('done', { usage: usage(0.5) });
      session.emit({ type: 'message_end', message: done });
      session.messages = [done];
    });

    await runAgent(request({ record: (entry) => entries.push(entry) }), createSession);

    expect(entries).toEqual([
      { event: 'tool', name: 'read', args: '{"path":"a.ts"}' },
      {
        event: 'tool_end',
        name: 'read',
        isError: false,
        durationMs: 3,
        result: `${'x'.repeat(500)}\u2026`
      },
      { event: 'retry', attempt: 1, of: 3, delayMs: 2_000, error: '429' },
      { event: 'assistant', text: 'done', stopReason: 'stop', error: undefined, cost: 0.5 }
    ]);
  });

  it('puts the usage of a failed run on the error', async () => {
    const { createSession } = harness(async (session) => {
      session.messages = [assistant('', { stopReason: 'error', errorMessage: 'rate limited' })];
    });

    const error = await runAgent(request(), createSession).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AgentError);
    expect((error as AgentError).usage.cost.total).toBe(0.5);
  });

  it('aborts the child and rejects when the timeout passes', async () => {
    const { createSession, created } = harness(async (session) => {
      await vi.waitFor(() => expect(session.aborted).toBe(true));
    });

    await expect(runAgent(request({ timeoutMs: 30 }), createSession)).rejects.toThrow(
      /agent timed out/
    );
    expect(created.session?.aborted).toBe(true);
    expect(created.session?.disposed).toBe(true);
  });

  it('gives up on a child that ignores the abort, and still disposes it', async () => {
    vi.useFakeTimers();
    try {
      const { createSession, created } = harness(() => new Promise<void>(() => {}));

      const result = runAgent(request({ timeoutMs: 1_000 }), createSession).catch(
        (error: unknown) => error
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(created.session?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(await result).toMatchObject({ message: expect.stringContaining('agent timed out') });
      expect(created.session?.disposed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts the child and rejects when the caller aborts', async () => {
    const controller = new AbortController();
    const { createSession, created } = harness(async (session) => {
      controller.abort();
      await vi.waitFor(() => expect(session.aborted).toBe(true));
    });

    await expect(runAgent(request({ signal: controller.signal }), createSession)).rejects.toThrow(
      'agent was aborted'
    );
    expect(created.session?.disposed).toBe(true);
  });

  it('disposes the session and surfaces the error when the prompt itself throws', async () => {
    const { createSession, created } = harness(async () => {
      throw new Error('boom');
    });

    await expect(runAgent(request(), createSession)).rejects.toThrow('boom');
    expect(created.session?.disposed).toBe(true);
  });

  it('reports each tool the child starts as activity', async () => {
    const onActivity = vi.fn();
    const { createSession } = harness(async (session) => {
      session.emit({ type: 'tool_execution_start', toolName: 'read', args: { path: 'src/a.ts' } });
      session.emit({
        type: 'tool_execution_start',
        toolName: 'bash',
        args: { command: 'x'.repeat(100) }
      });
      session.messages = [assistant('ok')];
    });

    await runAgent(request({ onActivity }), createSession);

    expect(onActivity).toHaveBeenNthCalledWith(1, '→ read src/a.ts');
    expect(onActivity.mock.calls[1]?.[0]).toBe(`→ bash ${'x'.repeat(59)}…`);
  });

  it('passes the shared model runtime to the session', async () => {
    const modelRuntime = {} as AgentRequest['modelRuntime'];
    const { createSession, created } = harness(async (session) => {
      session.messages = [assistant('ok')];
    });
    await runAgent(request({ modelRuntime }), createSession);
    expect(created.options?.modelRuntime).toBe(modelRuntime);
  });
});

describe('sumUsage', () => {
  it('adds token counts and costs and skips missing entries', () => {
    const total = sumUsage([usage(1), undefined, usage(2)]);
    expect(total.input).toBe(20);
    expect(total.cost.total).toBe(3);
  });
});

describe('modelRuntimeOf', () => {
  it('returns the runtime the registry wraps', () => {
    const runtime = { getModel: () => undefined };
    expect(modelRuntimeOf({ runtime } as never)).toBe(runtime);
  });

  it('returns undefined when the registry does not expose a runtime', () => {
    expect(modelRuntimeOf({} as never)).toBeUndefined();
    expect(modelRuntimeOf({ runtime: {} } as never)).toBeUndefined();
  });
});

describe('createChildSession', () => {
  let root: string;
  let runtime: ModelRuntime;

  const markerExtension = (marker: string) =>
    `import { writeFileSync } from 'node:fs';\n` +
    `writeFileSync(${JSON.stringify(marker)}, 'loaded');\n` +
    'export default function () {}\n';

  const put = (path: string, content: string) => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content);
  };

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'pi-subagent-trust-'));
    const agentDir = join(root, 'agent');
    const project = join(root, 'project');
    put(join(agentDir, 'SYSTEM.md'), 'USER-SYSTEM-PROMPT');
    put(join(agentDir, 'settings.json'), '{ "shellCommandPrefix": "echo user" }');
    put(join(agentDir, 'extensions', 'user.ts'), 'export default function () {}\n');
    put(join(project, '.pi', 'SYSTEM.md'), 'PROJECT-SYSTEM-PROMPT');
    put(join(project, '.pi', 'settings.json'), '{ "shellCommandPrefix": "echo project" }');
    put(join(project, '.pi', 'extensions', 'e.ts'), markerExtension(join(root, 'project.marker')));
    vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
    runtime = await ModelRuntime.create({
      authPath: join(agentDir, 'auth.json'),
      modelsPath: join(agentDir, 'models.json')
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  /** Builds a real session, which makes no model call until it is prompted. */
  async function child(modelRuntime: ModelRuntime | undefined): Promise<AgentSession> {
    const model = runtime.getModels()[0];
    if (!model) throw new Error('pi has no built-in model');
    const session = await createChildSession({
      cwd: join(root, 'project'),
      model,
      thinking: 'off',
      tools: ['read'],
      customTools: [],
      appendSystemPrompt: 'CHILD-NOTE',
      modelRuntime
    });
    return session as AgentSession;
  }

  // The fake-session tests above never reach createChildSession, so these use a real session.
  it('ignores project settings and SYSTEM.md when it shares the model runtime', async () => {
    const session = await child(runtime);
    try {
      expect(session.systemPrompt).toContain('USER-SYSTEM-PROMPT');
      expect(session.systemPrompt).toContain('CHILD-NOTE');
      expect(session.systemPrompt).not.toContain('PROJECT-SYSTEM-PROMPT');
      expect(session.settingsManager.getShellCommandPrefix()).toBe('echo user');
    } finally {
      session.dispose();
    }
  });

  it('loads user extensions but not project extensions when it has no model runtime', async () => {
    const session = await child(undefined);
    try {
      const loaded = session.resourceLoader.getExtensions().extensions;
      expect(loaded.map((extension) => basename(extension.path))).toEqual(['user.ts']);
      expect(existsSync(join(root, 'project.marker'))).toBe(false);
    } finally {
      session.dispose();
    }
  });
});
