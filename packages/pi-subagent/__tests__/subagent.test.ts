import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentError, type AgentOutcome } from '../src/agent-runner.js';
import {
  createSubagent,
  maxAgents,
  maxCost,
  parseCwd,
  parseThinking,
  parseTimeout,
  parseTools,
  resolveModel,
  workedModels
} from '../src/subagent.js';
import { createTranscripts } from '../src/transcript.js';

const model = (provider: string, id: string) => ({ provider, id }) as never;

describe('maxAgents', () => {
  it('uses a positive integer from the environment and otherwise 8', () => {
    expect(maxAgents('7')).toBe(7);
    expect(maxAgents(undefined)).toBe(8);
    expect(maxAgents('0')).toBe(8);
    expect(maxAgents('-2')).toBe(8);
    expect(maxAgents('2.5')).toBe(8);
    expect(maxAgents('many')).toBe(8);
  });
});

describe('maxCost', () => {
  it('uses a positive number from the environment and otherwise 8', () => {
    expect(maxCost('0.5')).toBe(0.5);
    expect(maxCost('12')).toBe(12);
    expect(maxCost(undefined)).toBe(8);
    expect(maxCost('0')).toBe(8);
    expect(maxCost('-1')).toBe(8);
    expect(maxCost('lots')).toBe(8);
    expect(maxCost('Infinity')).toBe(8);
  });
});

describe('parseThinking', () => {
  it('defaults to low and rejects unknown levels', () => {
    expect(parseThinking(undefined)).toBe('low');
    expect(parseThinking('xhigh')).toBe('xhigh');
    expect(() => parseThinking('ultra')).toThrow('thinking must be one of');
  });
});

describe('parseTimeout', () => {
  it('defaults to 600 seconds and accepts 1 to 3600', () => {
    expect(parseTimeout(undefined)).toBe(600);
    expect(parseTimeout(1)).toBe(1);
    expect(parseTimeout(3600)).toBe(3600);
  });

  it('rejects values that would make the timer fire at once or never', () => {
    for (const bad of [0, 0.3, -5, 3601, 3e9, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => parseTimeout(bad)).toThrow('timeoutS must be a number from 1 to 3600');
    }
  });
});

describe('parseTools', () => {
  const valid = 'read, grep, find, ls, bash, edit, write';

  it('defaults to the read-only tools', () => {
    expect(parseTools(undefined)).toEqual(['read', 'grep', 'find', 'ls']);
  });

  it('accepts every declared tool name, in the given order', () => {
    expect(parseTools(['write', 'edit', 'bash', 'ls', 'find', 'grep', 'read'])).toEqual([
      'write',
      'edit',
      'bash',
      'ls',
      'find',
      'grep',
      'read'
    ]);
  });

  it('removes duplicates and keeps the first occurrence', () => {
    expect(parseTools(['read', 'bash', 'read', 'bash', 'grep'])).toEqual(['read', 'bash', 'grep']);
  });

  it('allows an empty list', () => {
    expect(parseTools([])).toEqual([]);
  });

  it.each([
    ['an unknown name', 'bogus'],
    ['a + prefix, which adds to the default tools', '+bash'],
    ['the wildcard, which enables every tool', '*'],
    ['the result tool, which the runner adds itself', 'submit_result']
  ])('rejects %s', (_label, entry) => {
    expect(() => parseTools([entry])).toThrow(`tools must be one of: ${valid}`);
    expect(() => parseTools(['read', entry])).toThrow(JSON.stringify(entry));
  });

  it('names every bad entry once and lists the valid names', () => {
    expect(() => parseTools(['read', '+bash', 'bogus', '+bash', '*'])).toThrow(
      `tools must be one of: ${valid}. Got: "+bash", "bogus", "*"`
    );
  });
});

describe('workedModels', () => {
  const session = model('p', 'session-model');

  it('lists the session model first, then the models that returned a result', () => {
    expect(workedModels(session, new Set(['q/small', 'p/session-model']), 'x/bad')).toBe(
      'Models that worked in this pi session: p/session-model (session model), q/small. Other listed models are untested.'
    );
  });

  it('leaves out the model that failed, even when it is the session model', () => {
    expect(workedModels(session, new Set(['q/small']), 'p/session-model')).toContain(
      'in this pi session: q/small.'
    );
    expect(workedModels(session, new Set(), 'p/session-model')).toBe('');
  });

  it('works without a session model', () => {
    expect(workedModels(undefined, new Set(['q/small']), 'x/bad')).toContain(
      'in this pi session: q/small.'
    );
  });
});

describe('resolveModel', () => {
  const known = [model('anthropic', 'haiku'), model('openai', 'mini')];
  const ctx = {
    model: model('anthropic', 'opus'),
    modelRegistry: {
      find: (provider: string, id: string) =>
        known.find(
          (m) =>
            (m as { provider: string; id: string }).provider === provider &&
            (m as { id: string }).id === id
        )
    }
  } as never;

  it('defaults to the session model', () => {
    expect(resolveModel(undefined, ctx)).toBe((ctx as { model: unknown }).model);
  });

  it('resolves provider/id', () => {
    expect(resolveModel('openai/mini', ctx)).toBe(known[1]);
  });

  it('resolves a bare id on the session provider', () => {
    expect(resolveModel('haiku', ctx)).toBe(known[0]);
  });

  it('resolves a bare id that contains a slash on the session provider', () => {
    const routed = model('openrouter', 'anthropic/haiku');
    const ctx = {
      model: model('openrouter', 'opus'),
      modelRegistry: {
        find: (provider: string, id: string) =>
          provider === 'openrouter' && id === 'anthropic/haiku' ? routed : undefined
      }
    } as never;
    expect(resolveModel('anthropic/haiku', ctx)).toBe(routed);
  });

  it('names the model that was not found', () => {
    expect(() => resolveModel('openai/missing', ctx)).toThrow('model not found: openai/missing');
    expect(() => resolveModel('mini', ctx)).toThrow('model not found: mini');
  });

  it('fails clearly when there is no session model to default to', () => {
    expect(() => resolveModel(undefined, { model: undefined, modelRegistry: {} } as never)).toThrow(
      'no session model'
    );
  });
});

const outcome = (overrides: Partial<AgentOutcome> = {}): AgentOutcome => ({
  text: 'hello',
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 }
  },
  turns: 2,
  durationMs: 1200,
  ...overrides
});

interface Result {
  structuredContent: { data?: unknown } & Record<string, unknown>;
  content: Array<{ type: string; text: string }>;
  usage: { cost: { total: number } };
}

interface Tool {
  name: string;
  exposure?: string;
  outputSchema?: unknown;
  execute(
    id: string,
    params: Record<string, unknown>,
    signal: undefined,
    onUpdate: undefined,
    ctx: unknown
  ): Promise<Result>;
}

/** The error a call rejects with. Fails the test when the call resolves. */
const rejection = (call: Promise<unknown>) =>
  call.then(
    () => {
      throw new Error('expected the call to reject');
    },
    (error: unknown) => error as Error
  );

const logRoots: string[] = [];
afterEach(() => {
  for (const root of logRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(runAgent: ReturnType<typeof vi.fn>) {
  const tools: Tool[] = [];
  const appendUsage = vi.fn();
  const handlers = new Map<string, () => void>();
  const pi = {
    registerTool: (tool: Tool) => tools.push(tool),
    on: (event: string, handler: () => void) => handlers.set(event, handler),
    appendUsage
  };
  const logRoot = mkdtempSync(join(tmpdir(), 'pi-subagent-test-'));
  logRoots.push(logRoot);
  createSubagent({ runAgent: runAgent as never, transcripts: createTranscripts(logRoot) })(
    pi as never
  );
  const widgets: Array<string[] | undefined> = [];
  const ctx = {
    cwd: '/session',
    hasUI: true,
    model: model('p', 'session-model'),
    modelRegistry: { find: () => undefined },
    ui: { setWidget: (_key: string, lines?: string[]) => widgets.push(lines) }
  };
  const shutdown = () => handlers.get('session_shutdown')?.();
  return { tool: tools[0] as Tool, ctx, widgets, appendUsage, shutdown };
}

describe('parseCwd', () => {
  const directory = () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-subagent-cwd-'));
    logRoots.push(dir);
    return dir;
  };

  it('returns the base without checking it when no cwd is given', () => {
    expect(parseCwd(undefined, '/not/checked')).toBe('/not/checked');
  });

  it('resolves a relative path against the base and accepts an absolute directory', () => {
    const base = directory();
    mkdirSync(join(base, 'sub'));

    expect(parseCwd('sub', base)).toBe(join(base, 'sub'));
    expect(parseCwd(base, '/elsewhere')).toBe(base);
  });

  it('rejects a missing path and a file, and names the resolved path', () => {
    const base = directory();
    writeFileSync(join(base, 'file'), '');

    expect(() => parseCwd('missing', base)).toThrow(
      `cwd is not a directory: ${join(base, 'missing')}`
    );
    expect(() => parseCwd('file', base)).toThrow(`cwd is not a directory: ${join(base, 'file')}`);
  });
});

describe('agent tool', () => {
  it('tells the model to use Promise.allSettled and to give the agent its whole context', () => {
    const { tool } = setup(vi.fn());
    const { description, promptGuidelines } = tool as unknown as {
      description: string;
      promptGuidelines: string[];
    };
    expect(description).toContain('Promise.allSettled');
    expect(description).toContain('does not see this conversation');
    expect(promptGuidelines.join('\n')).toContain('At most 8 `agent` calls run at once');
  });

  it('registers a codemode-callable tool with an output schema', () => {
    const { tool } = setup(vi.fn());
    expect(tool.name).toBe('agent');
    expect(tool.exposure).toBe('codemode');
    expect(tool.outputSchema).toBeDefined();
  });

  it('runs the agent with defaults and returns structured content, text, and usage', async () => {
    const run = vi.fn().mockResolvedValue(outcome());
    const { tool, ctx } = setup(run);

    const result = await tool.execute('id', { prompt: 'say hello' }, undefined, undefined, ctx);

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: 'say hello',
        thinking: 'low',
        tools: ['read', 'grep', 'find', 'ls'],
        cwd: '/session',
        timeoutMs: 600_000,
        model: ctx.model
      })
    );
    expect(result.structuredContent).toEqual({
      text: 'hello',
      turns: 2,
      durationMs: 1200,
      cost: 0.25,
      file: expect.stringMatching(/001-say-hello\.jsonl$/)
    });
    expect(result.content).toEqual([{ type: 'text', text: 'hello' }]);
    expect(result.usage.cost.total).toBe(0.25);
  });

  it('returns the submitted data, also as the text the model would read', async () => {
    const run = vi.fn().mockResolvedValue(outcome({ text: '', data: { n: 7 } }));
    const { tool, ctx } = setup(run);

    const result = await tool.execute(
      'id',
      { prompt: 'p', schema: { type: 'object' } },
      undefined,
      undefined,
      ctx
    );

    expect(result.structuredContent.data).toEqual({ n: 7 });
    expect(result.content[0]?.text).toBe('{"n":7}');
  });

  it('passes caller options through', async () => {
    const run = vi.fn().mockResolvedValue(outcome());
    const { tool, ctx } = setup(run);

    await tool.execute(
      'id',
      { prompt: 'p', thinking: 'high', tools: ['bash'], cwd: tmpdir(), timeoutS: 9 },
      undefined,
      undefined,
      ctx
    );

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        thinking: 'high',
        tools: ['bash'],
        cwd: tmpdir(),
        timeoutMs: 9_000
      })
    );
  });

  it('rejects invalid input without starting an agent', async () => {
    const run = vi.fn();
    const { tool, ctx } = setup(run);

    await expect(
      tool.execute('id', { prompt: 'p', thinking: 'ultra' }, undefined, undefined, ctx)
    ).rejects.toThrow('thinking must be one of');
    await expect(
      tool.execute('id', { prompt: 'p', model: 'x/y' }, undefined, undefined, ctx)
    ).rejects.toThrow('model not found');
    await expect(
      tool.execute('id', { prompt: 'p', tools: ['+bash'] }, undefined, undefined, ctx)
    ).rejects.toThrow('tools must be one of');
    await expect(
      tool.execute('id', { prompt: 'p', timeoutS: 0 }, undefined, undefined, ctx)
    ).rejects.toThrow('timeoutS must be');
    expect(run).not.toHaveBeenCalled();
  });

  it('removes duplicate tools and keeps an empty list empty', async () => {
    const run = vi.fn().mockResolvedValue(outcome());
    const { tool, ctx } = setup(run);

    await tool.execute(
      '1',
      { prompt: 'p', tools: ['read', 'bash', 'read'] },
      undefined,
      undefined,
      ctx
    );
    await tool.execute('2', { prompt: 'p', tools: [] }, undefined, undefined, ctx);

    expect(run).toHaveBeenNthCalledWith(1, expect.objectContaining({ tools: ['read', 'bash'] }));
    expect(run).toHaveBeenNthCalledWith(2, expect.objectContaining({ tools: [] }));
  });

  it('rejects a cwd that is not a directory without starting an agent or leaving a row', async () => {
    const run = vi.fn();
    const { tool, ctx, widgets } = setup(run);

    await expect(
      tool.execute('id', { prompt: 'p', cwd: '/not/here' }, undefined, undefined, ctx)
    ).rejects.toThrow('cwd is not a directory: /not/here');

    expect(run).not.toHaveBeenCalled();
    expect(widgets).toEqual([]);
  });

  it('rejects bad tools without leaving a row in the widget', async () => {
    const { tool, ctx, widgets } = setup(vi.fn());

    await expect(
      tool.execute('id', { prompt: 'p', tools: ['bogus'] }, undefined, undefined, ctx)
    ).rejects.toThrow('tools must be one of');

    expect(widgets).toEqual([]);
  });

  it('records what a failed agent spent on the session, and nothing for one that spent nothing', async () => {
    const empty = {
      ...outcome().usage,
      input: 0,
      output: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    };
    const run = vi
      .fn()
      .mockRejectedValueOnce(new AgentError('agent timed out after 1s', outcome().usage))
      .mockRejectedValueOnce(new AgentError('agent was aborted', empty))
      .mockResolvedValueOnce(outcome());
    const { tool, ctx, appendUsage } = setup(run);
    const call = (id: string) =>
      tool.execute(id, { prompt: 'p', label: 'worker' }, undefined, undefined, ctx);

    await expect(call('1')).rejects.toThrow('timed out');
    await expect(call('2')).rejects.toThrow('aborted');
    await call('3');

    expect(appendUsage).toHaveBeenCalledTimes(1);
    expect(appendUsage).toHaveBeenCalledWith({
      kind: 'subagent',
      provider: 'p',
      model: 'session-model',
      usage: outcome().usage,
      note: 'worker'
    });
  });

  it('shows running agents in the widget and clears it when they finish or fail', async () => {
    let seen: string[] = [];
    const run = vi.fn().mockImplementation(async () => {
      seen = widgets.at(-1) ?? [];
      throw new Error('agent failed: boom');
    });
    const { tool, ctx, widgets } = setup(run);

    await expect(
      tool.execute('id', { prompt: 'p', label: 'worker' }, undefined, undefined, ctx)
    ).rejects.toThrow('boom');

    expect(seen[0]).toBe('agents · 1 running');
    expect(seen[1]).toContain('worker');
    expect(widgets.at(-1)).toBeUndefined();
  });

  it('does not touch the session context after the session shut down', async () => {
    let stale = false;
    let finish: (value: AgentOutcome) => void = () => {};
    const run = vi.fn().mockImplementation(
      () =>
        new Promise<AgentOutcome>((resolve) => {
          finish = resolve;
        })
    );
    const { tool, ctx, widgets, shutdown } = setup(run);
    const staleCtx = {
      ...ctx,
      get hasUI() {
        if (stale) throw new Error('This extension ctx is stale after session shutdown.');
        return true;
      }
    };

    const call = tool.execute('s/1', { prompt: 'p' }, undefined, undefined, staleCtx);
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    const updates = widgets.length;
    shutdown();
    stale = true;
    finish(outcome());

    await expect(call).resolves.toBeDefined();
    expect(widgets).toHaveLength(updates);
  });

  it('waits for a free slot beyond the limit and releases the slot after a failure', async () => {
    vi.stubEnv('PI_SUBAGENT_MAX_AGENTS', '1');
    try {
      const gates: Array<(value: AgentOutcome | Error) => void> = [];
      const run = vi.fn().mockImplementation(
        () =>
          new Promise((resolve, reject) => {
            gates.push((value) => (value instanceof Error ? reject(value) : resolve(value)));
          })
      );
      const { tool, ctx } = setup(run);

      const first = tool.execute('1', { prompt: 'a' }, undefined, undefined, ctx);
      const second = tool.execute('2', { prompt: 'b' }, undefined, undefined, ctx);
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 20));
      expect(run).toHaveBeenCalledTimes(1);

      gates[0]?.(new Error('first failed'));
      await expect(first).rejects.toThrow('first failed');
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      gates[1]?.(outcome());
      await expect(second).resolves.toBeDefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe('agent log', () => {
    const lines = (file: string) =>
      readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);

    it('writes the start and the result, and returns the path', async () => {
      const run = vi.fn().mockResolvedValue(outcome());
      const { tool, ctx } = setup(run);

      const result = await tool.execute(
        'script-1/1',
        { prompt: 'say hello', label: 'greeter', model: undefined },
        undefined,
        undefined,
        ctx
      );

      const file = result.structuredContent.file as string;
      expect(file).toMatch(/\/001-greeter\.jsonl$/);
      expect(lines(file)).toMatchObject([
        { event: 'start', label: 'greeter', model: 'p/session-model', prompt: 'say hello' },
        { event: 'end', ok: true, text: 'hello', cost: 0.25 }
      ]);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(file, '..')).mode & 0o777).toBe(0o700);
    });

    it('gives the agent a way to append to its log', async () => {
      const run = vi.fn().mockImplementation(async (request) => {
        request.record({ event: 'tool', name: 'read' });
        return outcome();
      });
      const { tool, ctx } = setup(run);

      const result = await tool.execute('s/1', { prompt: 'p' }, undefined, undefined, ctx);

      expect(lines(result.structuredContent.file as string).map((entry) => entry.event)).toEqual([
        'start',
        'tool',
        'end'
      ]);
    });

    it('numbers the logs of one script run and keeps another run apart', async () => {
      const run = vi.fn().mockResolvedValue(outcome());
      const { tool, ctx } = setup(run);
      const call = async (id: string) =>
        (await tool.execute(id, { prompt: 'p', label: 'x' }, undefined, undefined, ctx))
          .structuredContent.file as string;

      const [a, b, other] = [await call('s1/1'), await call('s1/2'), await call('s2/1')];

      expect(a).toMatch(/001-x\.jsonl$/);
      expect(b).toMatch(/002-x\.jsonl$/);
      expect(join(a, '..')).toBe(join(b, '..'));
      expect(join(other, '..')).not.toBe(join(a, '..'));
    });

    it('records a failure and names the log in the rejection', async () => {
      const run = vi
        .fn()
        .mockRejectedValue(new AgentError('agent timed out after 1s', outcome().usage));
      const { tool, ctx } = setup(run);

      const error = await rejection(
        tool.execute('s/1', { prompt: 'p', label: 'slow' }, undefined, undefined, ctx)
      );

      const file = /Log: (\S+)/.exec(error.message)?.[1] as string;
      expect(error.message).toContain('agent timed out after 1s. Log: ');
      expect(lines(file).at(-1)).toMatchObject({
        event: 'end',
        ok: false,
        error: 'agent timed out after 1s'
      });
    });

    it('does not create a log for an agent the cost limit rejects', async () => {
      vi.stubEnv('PI_SUBAGENT_MAX_COST', '0.1');
      try {
        const run = vi.fn().mockResolvedValue(outcome());
        const { tool, ctx } = setup(run);
        await tool.execute('s/1', { prompt: 'p' }, undefined, undefined, ctx);

        const error = await rejection(
          tool.execute('s/2', { prompt: 'p' }, undefined, undefined, ctx)
        );

        expect(error.message).toContain('agent budget exhausted');
        expect(error.message).not.toContain('Log:');
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  describe('provider errors', () => {
    const providerError = (model: string) =>
      new AgentError(
        `provider error (${model}): 404 DeploymentNotFound`,
        outcome().usage,
        'provider'
      );

    it('lists the models that worked in this session', async () => {
      const run = vi
        .fn()
        .mockResolvedValueOnce(outcome())
        .mockRejectedValueOnce(providerError('azure/gpt-5.4'));
      const { tool, ctx } = setup(run);
      await tool.execute('s/1', { prompt: 'p', model: 'q/small' }, undefined, undefined, {
        ...ctx,
        modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) }
      });

      const error = await rejection(
        tool.execute('s/2', { prompt: 'p', model: 'azure/gpt-5.4' }, undefined, undefined, {
          ...ctx,
          modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) }
        })
      );

      expect(error.message).toContain('provider error (azure/gpt-5.4): 404 DeploymentNotFound.');
      expect(error.message).toContain(
        'Models that worked in this pi session: p/session-model (session model), q/small.'
      );
    });

    it('forgets a model that failed after it had worked', async () => {
      const run = vi
        .fn()
        .mockResolvedValueOnce(outcome())
        .mockRejectedValueOnce(providerError('p/session-model'))
        .mockRejectedValueOnce(providerError('p/session-model'));
      const { tool, ctx } = setup(run);
      await tool.execute('s/1', { prompt: 'p' }, undefined, undefined, ctx);

      const first = await rejection(
        tool.execute('s/2', { prompt: 'p' }, undefined, undefined, ctx)
      );
      const second = await rejection(
        tool.execute('s/3', { prompt: 'p' }, undefined, undefined, ctx)
      );

      expect(first.message).not.toContain('Models that worked');
      expect(second.message).not.toContain('Models that worked');
    });

    it("adds nothing about models to a failure that is not the provider's", async () => {
      const run = vi.fn().mockRejectedValue(new AgentError('agent was aborted', outcome().usage));
      const { tool, ctx } = setup(run);

      const error = await rejection(
        tool.execute('s/1', { prompt: 'p' }, undefined, undefined, ctx)
      );

      expect(error.message).not.toContain('Models that worked');
    });
  });

  describe('cost limit', () => {
    const call = (tool: Tool, id: string, ctx: unknown) =>
      tool.execute(id, { prompt: 'p' }, undefined, undefined, ctx);

    it('rejects agents that start after the script run has spent its limit', async () => {
      vi.stubEnv('PI_SUBAGENT_MAX_COST', '0.3');
      try {
        const run = vi.fn().mockResolvedValue(outcome());
        const { tool, ctx } = setup(run);

        await call(tool, 'script-1/1', ctx);
        await call(tool, 'script-1/2', ctx);
        await expect(call(tool, 'script-1/3', ctx)).rejects.toThrow('agent budget exhausted');

        expect(run).toHaveBeenCalledTimes(2);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('counts a failed agent, which still spent tokens', async () => {
      vi.stubEnv('PI_SUBAGENT_MAX_COST', '0.3');
      try {
        const spent = outcome({
          usage: { ...outcome().usage, cost: { ...outcome().usage.cost, total: 0.4 } }
        });
        const run = vi
          .fn()
          .mockRejectedValueOnce(new AgentError('agent timed out after 1s', spent.usage))
          .mockResolvedValue(outcome());
        const { tool, ctx } = setup(run);

        await expect(call(tool, 'script-1/1', ctx)).rejects.toThrow('timed out');
        await expect(call(tool, 'script-1/2', ctx)).rejects.toThrow('agent budget exhausted');

        expect(run).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('keeps the limit separate for each script run', async () => {
      vi.stubEnv('PI_SUBAGENT_MAX_COST', '0.2');
      try {
        const run = vi.fn().mockResolvedValue(outcome());
        const { tool, ctx } = setup(run);

        await call(tool, 'script-1/1', ctx);
        await expect(call(tool, 'script-1/2', ctx)).rejects.toThrow('agent budget exhausted');
        await expect(call(tool, 'script-2/1', ctx)).resolves.toBeDefined();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('does not hold a slot or leave a widget row for a rejected agent', async () => {
      vi.stubEnv('PI_SUBAGENT_MAX_COST', '0.2');
      vi.stubEnv('PI_SUBAGENT_MAX_AGENTS', '1');
      try {
        const run = vi.fn().mockResolvedValue(outcome());
        const { tool, ctx, widgets } = setup(run);

        await call(tool, 'script-1/1', ctx);
        await expect(call(tool, 'script-1/2', ctx)).rejects.toThrow('agent budget exhausted');
        await expect(call(tool, 'script-2/1', ctx)).resolves.toBeDefined();

        expect(widgets.at(-1)).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it('does not touch the UI when there is none', async () => {
    const run = vi.fn().mockResolvedValue(outcome());
    const { tool, ctx, widgets } = setup(run);

    await tool.execute('id', { prompt: 'p' }, undefined, undefined, { ...ctx, hasUI: false });

    expect(widgets).toEqual([]);
  });
});
