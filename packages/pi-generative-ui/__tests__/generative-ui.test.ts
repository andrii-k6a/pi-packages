import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type Tool, validateToolArguments } from '@earendil-works/pi-ai';
import {
  discoverAndLoadExtensions,
  type ExtensionAPI,
  initTheme,
  type ToolDefinition,
  ToolExecutionComponent
} from '@earendil-works/pi-coding-agent';
import type { TUI } from '@earendil-works/pi-tui';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AVAILABLE_MODULES } from '../src/guidelines.js';
import { FakeWindow } from './fake-window.js';

// The extension opens windows through glimpseui, whose native binary tests must not spawn.
const glimpse = vi.hoisted(() => ({
  windows: [] as unknown[],
  opened: 0,
  options: [] as unknown[]
}));
vi.mock('glimpseui', () => ({
  open: (_html: string, options: unknown) => {
    glimpse.opened += 1;
    glimpse.options.push(options);
    return glimpse.windows.at(-1);
  }
}));

type AnyTool = ToolDefinition<never, unknown>;
type Handler = (event: unknown, ctx: unknown) => unknown;

const EXTENSION_PATH = resolve(__dirname, '../src/generative-ui.ts');

function toolCall(name: string, args: unknown) {
  return { type: 'toolCall' as const, id: 'call-1', name, arguments: args as never };
}

type ToolResult = { content: { type: string; text: string }[] };

/** Run a tool's execute() without Pi's context, which these tools do not read. */
function run(
  tool: AnyTool,
  args: unknown,
  id = 'call-1',
  signal?: AbortSignal
): Promise<ToolResult> {
  const execute = tool.execute as unknown as (...params: unknown[]) => Promise<ToolResult>;
  return execute(id, args, signal, undefined, {});
}

function validate(tool: AnyTool, name: string, args: unknown): unknown {
  return validateToolArguments(tool as unknown as Tool, toolCall(name, args));
}

beforeAll(() => {
  initTheme('dark');
});

describe('under Pi 1.8 extension loader', () => {
  async function loadTools(): Promise<Map<string, AnyTool>> {
    // An empty agent dir keeps the user's own extensions out of the load.
    const agentDir = mkdtempSync(join(tmpdir(), 'pi-generative-ui-agent-'));
    const result = await discoverAndLoadExtensions([EXTENSION_PATH], process.cwd(), agentDir);
    expect(result.errors).toEqual([]);
    const extension = result.extensions.find((entry) => entry.path === EXTENSION_PATH);
    if (!extension) throw new Error('extension did not load');
    return new Map([...extension.tools].map(([name, tool]) => [name, tool.definition as AnyTool]));
  }

  it('registers both tools', async () => {
    const tools = await loadTools();

    expect([...tools.keys()].sort()).toEqual(['show_widget', 'visualize_read_me']);
  });

  it('validates visualize_read_me modules against the StringEnum schema', async () => {
    const tool = (await loadTools()).get('visualize_read_me') as AnyTool;

    expect(validate(tool, 'visualize_read_me', { modules: ['chart', 'diagram'] })).toEqual({
      modules: ['chart', 'diagram']
    });
    // Pi coerces a single value into a one-item array before validating.
    expect(validate(tool, 'visualize_read_me', { modules: 'art' })).toEqual({ modules: ['art'] });
    expect(() => validate(tool, 'visualize_read_me', { modules: ['bogus'] })).toThrow(
      /modules\.0: expected one of/
    );
    expect(() => validate(tool, 'visualize_read_me', {})).toThrow(/modules: missing/);
  });

  it('serializes the module enum as plain JSON Schema', async () => {
    const tool = (await loadTools()).get('visualize_read_me') as AnyTool;
    const schema = JSON.parse(JSON.stringify(tool.parameters));

    expect(schema.properties.modules.items).toEqual({
      type: 'string',
      enum: [...AVAILABLE_MODULES]
    });
  });

  it('validates show_widget arguments, coercing numeric strings', async () => {
    const tool = (await loadTools()).get('show_widget') as AnyTool;
    const valid = { i_have_seen_read_me: true, title: 'chart', widget_code: '<svg></svg>' };

    expect(validate(tool, 'show_widget', { ...valid, width: '640', floating: 'true' })).toEqual({
      ...valid,
      width: 640,
      floating: true
    });
    expect(() => validate(tool, 'show_widget', { title: 'chart' })).toThrow(/widget_code: missing/);
  });

  it('renders call and result through Pi tool components', async () => {
    const tools = await loadTools();
    const ui = { requestRender: () => {}, terminal: { rows: 24, columns: 80 } } as unknown as TUI;
    const render = (name: string, args: unknown, details: unknown, partial = false) => {
      const component = new ToolExecutionComponent(
        name,
        'call-1',
        args,
        {},
        tools.get(name) as AnyTool,
        ui,
        process.cwd()
      );
      component.setArgsComplete();
      component.markExecutionStarted();
      component.updateResult({ content: [], details, isError: false }, partial);
      // Strip styling so assertions read plainly.
      // biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI escapes
      return component.render(80).map((line) => line.replace(/\u001b\[[0-9;]*m/g, ''));
    };

    const readMe = render('visualize_read_me', { modules: ['chart', 'diagram'] }, { modules: [] });
    expect(readMe.join('\n')).toContain('read_me chart, diagram');
    expect(readMe.join('\n')).toContain('Guidelines loaded');

    const widget = render(
      'show_widget',
      { title: 'sales_chart', widget_code: '<svg/>', width: 640, height: 480 },
      { title: 'sales_chart', width: 640, height: 480, isSVG: true }
    );
    expect(widget.join('\n')).toContain('show_widget sales chart 640×480');
    expect(widget.join('\n')).toContain('✓ sales chart 640×480 (SVG)');

    const loading = render('show_widget', { title: 'x', widget_code: '' }, undefined, true);
    expect(loading.join('\n')).toContain('Widget rendering...');
  });
});

describe('extension behavior', () => {
  const handlers = new Map<string, Handler>();
  const tools = new Map<string, AnyTool>();

  beforeEach(async () => {
    handlers.clear();
    tools.clear();
    glimpse.windows.length = 0;
    glimpse.opened = 0;
    glimpse.options.length = 0;
    const pi = {
      on: (event: string, handler: Handler) => handlers.set(event, handler),
      registerTool: (tool: AnyTool) => tools.set(tool.name, tool)
    } as unknown as ExtensionAPI;
    vi.resetModules();
    const { default: generativeUi } = await import('../src/generative-ui.js');
    generativeUi(pi);
  });

  function streamEvent(assistantMessageEvent: unknown): Promise<unknown> {
    return Promise.resolve(handlers.get('message_update')?.({ assistantMessageEvent }, {}));
  }

  /** Some providers start a tool call with empty arguments, so the window cannot open here. */
  function startStreaming(id = 'call-1'): Promise<unknown> {
    return streamEvent({
      type: 'toolcall_start',
      contentIndex: 0,
      partial: {
        content: [{ type: 'toolCall', id, name: 'show_widget', arguments: {} }]
      }
    });
  }

  /** A `toolcall_delta` whose partial message holds the arguments streamed so far. */
  function streamDelta(
    widgetCode: string,
    args: Record<string, unknown> = {},
    id = 'call-1'
  ): Promise<unknown> {
    return streamEvent({
      type: 'toolcall_delta',
      contentIndex: 0,
      partial: {
        content: [
          {
            type: 'toolCall',
            id,
            name: 'show_widget',
            arguments: { title: 'a_b', ...args, widget_code: widgetCode }
          }
        ]
      }
    });
  }

  function endStreaming(widgetCode: string, id = 'call-1'): Promise<unknown> {
    return streamEvent({
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: { id, arguments: { widget_code: widgetCode } }
    });
  }

  /** Stream one whole show_widget call into `win`, which becomes ready once it is open. */
  async function streamWidget(
    win: FakeWindow,
    widgetCode: string,
    args: Record<string, unknown> = {},
    id = 'call-1'
  ): Promise<void> {
    glimpse.windows.push(win);
    await startStreaming(id);
    await streamDelta(widgetCode, args, id);
    win.emitReady();
    await endStreaming(widgetCode, id);
  }

  it('returns the requested guidelines from visualize_read_me', async () => {
    const result = await run(tools.get('visualize_read_me') as AnyTool, { modules: ['chart'] });

    expect(result.content[0].text).toContain('# Widget Design Guide');
  });

  it('opens the window with its streamed title, size and floating flag at the first widget_code', async () => {
    glimpse.windows.push(new FakeWindow());
    await startStreaming();
    // The start event has no arguments, so there is nothing yet to size the window by.
    expect(glimpse.opened).toBe(0);

    await streamDelta('<div>chart</div>', {
      title: 'sales_chart',
      width: 640,
      height: 480,
      floating: true
    });

    expect(glimpse.options).toEqual([
      { title: 'sales chart', width: 640, height: 480, floating: true }
    ]);
  });

  it('streams growing widget_code in order, then completes the window once', async () => {
    const win = new FakeWindow();
    glimpse.windows.push(win);
    await startStreaming();

    const first = '<div id="chart"><p>alpha</p>';
    const second = `${first}<p>beta</p>`;
    const third = `${second}<p>gamma</p></div>`;
    const final = `${third}<script>window.done = true</script>`;
    const contentMessages = () =>
      win
        .allDelivered()
        .filter((message) => (message as { type?: string }).type === 'content')
        .map((message) => {
          const { html, final } = message as { html: string; final: boolean };
          return { html, final };
        });

    // Each delta is spaced past the session's flush debounce, so every one is delivered.
    vi.useFakeTimers();
    try {
      await streamDelta(first); // opens the window
      win.emitReady();
      await vi.advanceTimersByTimeAsync(200);
      for (const html of [second, third]) {
        await streamDelta(html);
        await vi.advanceTimersByTimeAsync(200);
      }
    } finally {
      vi.useRealTimers();
    }
    expect(contentMessages()).toEqual([
      { html: first, final: false },
      { html: second, final: false },
      { html: third, final: false }
    ]);

    await endStreaming(final);
    expect(contentMessages().at(-1)).toEqual({ html: final, final: true });

    // execute() adopts the streamed window instead of opening another or completing it again.
    await run(tools.get('show_widget') as AnyTool, {
      i_have_seen_read_me: true,
      title: 'a_b',
      widget_code: final
    });

    const messages = contentMessages();
    expect(messages.map((message) => message.html)).toEqual([first, second, third, final]);
    expect(messages.filter((message) => message.final)).toHaveLength(1);
    expect(glimpse.opened).toBe(1);
    expect(win.closed).toBe(false);
  });

  it('does not open a window for a streamed chunk that is handled after shutdown', async () => {
    await startStreaming();
    const chunk = streamDelta('<div>chart</div>');
    await handlers.get('session_shutdown')?.({}, {});
    await chunk;

    // getOpen() resolved after shutdown, so the late window must never be created.
    expect(glimpse.opened).toBe(0);
  });

  it('logs a failed window open once per call, not once per chunk', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await startStreaming();
      // No window is queued, so every attempt to open one fails.
      for (const html of ['<div>a</div>', '<div>ab</div>', '<div>abc</div>']) {
        await streamDelta(html);
      }

      expect(glimpse.opened).toBe(1);
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
    }
  });

  it('does not route a later call into the closed window of a stream that was cut off', async () => {
    const cutOff = new FakeWindow();
    const current = new FakeWindow();

    // call-A streams a chunk and the user closes its half-drawn window. No toolcall_end ever arrives.
    glimpse.windows.push(cutOff);
    await startStreaming('call-A');
    await streamDelta('<div>one</div>', {}, 'call-A');
    cutOff.close();
    await new Promise((resolve) => setImmediate(resolve));

    await streamWidget(current, '<div>two</div>', {}, 'call-B');
    await run(
      tools.get('show_widget') as AnyTool,
      { i_have_seen_read_me: true, title: 'a_b', widget_code: '<div>two</div>' },
      'call-B'
    );

    expect(glimpse.opened).toBe(2);
    expect(current.allDelivered()).toContainEqual({
      type: 'content',
      html: '<div>two</div>',
      final: true
    });
  });

  it('opens a fresh window when a provider repeats the id of a cut-off call', async () => {
    const cutOff = new FakeWindow();
    const current = new FakeWindow();

    // Some providers derive the id from the stream index, so a later call reuses it.
    glimpse.windows.push(cutOff);
    await startStreaming('call-A');
    await streamDelta('<div>one</div>', {}, 'call-A');
    cutOff.close();
    await new Promise((resolve) => setImmediate(resolve));

    await streamWidget(current, '<div>two</div>', {}, 'call-A');

    expect(glimpse.opened).toBe(2);
    expect(current.allDelivered()).toContainEqual({
      type: 'content',
      html: '<div>two</div>',
      final: true
    });
  });

  it('tries again to open a window for a repeated id after an earlier open failed', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await startStreaming('call-A');
      await streamDelta('<div>one</div>', {}, 'call-A'); // no window queued, so this open fails
      expect(glimpse.opened).toBe(1);

      const win = new FakeWindow();
      await streamWidget(win, '<div>two</div>', {}, 'call-A');

      expect(glimpse.opened).toBe(2);
      expect(win.allDelivered()).toContainEqual({
        type: 'content',
        html: '<div>two</div>',
        final: true
      });
    } finally {
      error.mockRestore();
    }
  });

  it('closes a finished window that no call has claimed when the session shuts down', async () => {
    const unclaimed = new FakeWindow();
    await streamWidget(unclaimed, '<div>one</div>');

    await handlers.get('session_shutdown')?.({}, {});

    expect(unclaimed.closed).toBe(true);
  });

  it('closes the window of a call that failed, and adopts the window of its own call afterwards', async () => {
    const failed = new FakeWindow();
    const current = new FakeWindow();
    const show = tools.get('show_widget') as AnyTool;

    // The model skipped visualize_read_me, so call-1 errors and must not keep its window open.
    await streamWidget(failed, '<div>one</div>');
    await expect(
      run(show, { i_have_seen_read_me: false, title: 'a_b', widget_code: '<div>one</div>' })
    ).rejects.toThrow(/visualize_read_me/);
    await new Promise((resolve) => setImmediate(resolve));
    expect(failed.closed).toBe(true);

    await streamWidget(current, '<div>two</div>', {}, 'call-2');
    const abort = new AbortController();
    await run(
      show,
      { i_have_seen_read_me: true, title: 'a_b', widget_code: '<div>two</div>' },
      'call-2',
      abort.signal
    );
    abort.abort();

    // Aborting call-2 closes call-2's window. The failed call's window is already gone.
    expect(failed.closed).toBe(true);
    expect(current.closed).toBe(true);
    expect(glimpse.opened).toBe(2);
  });

  it.each([
    {
      name: 'width',
      params: { width: 1200 },
      expected: { width: 1200, height: 600, floating: false }
    },
    {
      name: 'height',
      params: { height: 900 },
      expected: { width: 800, height: 900, floating: false }
    },
    {
      name: 'floating',
      params: { floating: true },
      expected: { width: 800, height: 600, floating: true }
    }
  ])(
    'reopens the window when only the final $name differs from the streamed one',
    async ({ params, expected }) => {
      const early = new FakeWindow();
      const reopened = new FakeWindow();
      // This model streamed the option after widget_code, so the window opened with the defaults.
      await streamWidget(early, '<div>chart</div>');
      glimpse.windows.push(reopened);

      const shown = run(tools.get('show_widget') as AnyTool, {
        i_have_seen_read_me: true,
        title: 'a_b',
        widget_code: '<div>chart</div>',
        ...params
      });
      await vi.waitFor(() => expect(glimpse.opened).toBe(2));
      reopened.emitReady();
      await shown;

      expect(early.closed).toBe(true);
      expect(glimpse.options.at(-1)).toEqual({ title: 'a b', ...expected });
      expect(reopened.parseDelivered()).toEqual({
        type: 'content',
        html: '<div>chart</div>',
        final: true
      });
    }
  );

  it('reopens the window when only the final title differs from the streamed one', async () => {
    const early = new FakeWindow();
    const reopened = new FakeWindow();
    await streamWidget(early, '<div>chart</div>');
    glimpse.windows.push(reopened);

    const shown = run(tools.get('show_widget') as AnyTool, {
      i_have_seen_read_me: true,
      title: 'other_name',
      widget_code: '<div>chart</div>'
    });
    await vi.waitFor(() => expect(glimpse.opened).toBe(2));
    reopened.emitReady();
    await shown;

    expect(early.closed).toBe(true);
    expect(glimpse.options.at(-1)).toMatchObject({ title: 'other name' });
  });

  it('keeps widget_code after the arguments that size the window, so they stream first', () => {
    const schema = (tools.get('show_widget') as AnyTool).parameters as unknown as {
      properties: Record<string, unknown>;
    };

    expect(Object.keys(schema.properties).at(-1)).toBe('widget_code');
  });

  it('adopts the streamed window when the final arguments match the ones it opened with', async () => {
    const win = new FakeWindow();
    await streamWidget(win, '<div>chart</div>', { width: 640, height: 480, floating: true });

    await run(tools.get('show_widget') as AnyTool, {
      i_have_seen_read_me: true,
      title: 'a_b',
      widget_code: '<div>chart</div>',
      width: 640,
      height: 480,
      floating: true
    });

    expect(glimpse.opened).toBe(1);
    expect(win.closed).toBe(false);
  });

  it('refuses to open a window from execute() after shutdown', async () => {
    await handlers.get('session_shutdown')?.({}, {});
    glimpse.windows.push(new FakeWindow());

    await expect(
      run(tools.get('show_widget') as AnyTool, {
        i_have_seen_read_me: true,
        title: 't',
        widget_code: '<svg></svg>'
      })
    ).rejects.toThrow(/shut down/);
    expect(glimpse.opened).toBe(0);
  });
});
