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
const glimpse = vi.hoisted(() => ({ windows: [] as unknown[], opened: 0 }));
vi.mock('glimpseui', () => ({
  open: () => {
    glimpse.opened += 1;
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
function run(tool: AnyTool, args: unknown): Promise<ToolResult> {
  const execute = tool.execute as unknown as (...params: unknown[]) => Promise<ToolResult>;
  return execute('call-1', args, undefined, undefined, {});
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

  function startStreaming(win = new FakeWindow()): Promise<unknown> {
    glimpse.windows.push(win);
    return streamEvent({
      type: 'toolcall_start',
      contentIndex: 0,
      partial: {
        content: [
          { type: 'toolCall', id: 'call-1', name: 'show_widget', arguments: { title: 'a_b' } }
        ]
      }
    });
  }

  /** A `toolcall_delta` whose partial message holds the widget code streamed so far. */
  function streamDelta(widgetCode: string): Promise<unknown> {
    return streamEvent({
      type: 'toolcall_delta',
      contentIndex: 0,
      partial: {
        content: [
          {
            type: 'toolCall',
            id: 'call-1',
            name: 'show_widget',
            arguments: { title: 'a_b', widget_code: widgetCode }
          }
        ]
      }
    });
  }

  it('returns the requested guidelines from visualize_read_me', async () => {
    const result = await run(tools.get('visualize_read_me') as AnyTool, { modules: ['chart'] });

    expect(result.content[0].text).toContain('# Widget Design Guide');
  });

  it('opens a window when show_widget starts streaming', async () => {
    await startStreaming();

    expect(glimpse.opened).toBe(1);
  });

  it('streams growing widget_code in order, then completes the window once', async () => {
    const win = new FakeWindow();
    await startStreaming(win);
    win.emitReady();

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
      for (const html of [first, second, third]) {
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

    await streamEvent({
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: { id: 'call-1', arguments: { widget_code: final } }
    });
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

  it('does not open a window for a streaming start that finishes after shutdown', async () => {
    const start = startStreaming();
    await handlers.get('session_shutdown')?.({}, {});
    await start;

    // getOpen() resolved after shutdown, so the late window must never be created.
    expect(glimpse.opened).toBe(0);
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
