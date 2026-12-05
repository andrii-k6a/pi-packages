import { type Tool, validateToolArguments } from '@earendil-works/pi-ai';
import type {
  ExtensionAPI,
  ExtensionToolContext,
  Theme,
  ToolDefinition
} from '@earendil-works/pi-coding-agent';
import { initTheme } from '@earendil-works/pi-coding-agent';
import {
  type Component,
  type KeybindingsConfig,
  KeybindingsManager,
  setKeybindings,
  type TUI,
  TUI_KEYBINDINGS,
  visibleWidth
} from '@earendil-works/pi-tui';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import askQuestion from '../src/ask-question.js';
import { type AskUserQuestionDetails, CANCELLED_TEXT, UNAVAILABLE_TEXT } from '../src/format.js';
import type { AskUserQuestionInput, AskUserQuestionParams } from '../src/schema.js';
import { plainTheme } from './helpers.js';

type AskTool = ToolDefinition<typeof AskUserQuestionParams, AskUserQuestionDetails>;

const KEY = {
  enter: '\r',
  escape: '\u001b',
  ctrlC: '\u0003',
  space: ' ',
  tab: '\t',
  down: '\u001b[B'
};

/** A keybindings manager like Pi's, with the user's overrides applied. */
function keybindingsWith(overrides: KeybindingsConfig = {}): KeybindingsManager {
  return new KeybindingsManager(TUI_KEYBINDINGS, overrides);
}

function loadTool(): AskTool {
  let captured: AskTool | undefined;
  const pi = {
    registerTool: (definition: unknown) => {
      captured = definition as AskTool;
    }
  } as unknown as ExtensionAPI;

  askQuestion(pi);
  if (!captured) throw new Error('registerTool was not called');
  return captured;
}

/** Fake TUI context that exposes the mounted component for keyboard driving. */
function tuiHarness(keybindings: KeybindingsManager = keybindingsWith()) {
  let component: (Component & { handleInput?(data: string): void }) | undefined;
  let customOptions: unknown;
  // Editor.render() reads the terminal height.
  const tui = { requestRender: () => {}, terminal: { rows: 24 } } as unknown as TUI;

  const ctx = {
    mode: 'tui',
    hasUI: true,
    ui: {
      custom: (
        factory: (
          tui: TUI,
          theme: Theme,
          keybindings: KeybindingsManager,
          done: (result: unknown) => void
        ) => Component,
        options?: unknown
      ) =>
        new Promise((resolve) => {
          customOptions = options;
          component = factory(tui, plainTheme as unknown as Theme, keybindings, resolve);
        })
    }
  } as unknown as ExtensionToolContext;

  return {
    ctx,
    get customOptions() {
      return customOptions;
    },
    send(...chunks: string[]) {
      for (const chunk of chunks) component?.handleInput?.(chunk);
    },
    render(width = 100): readonly string[] {
      return component?.render(width) ?? [];
    }
  };
}

async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  promise.then(() => {
    settled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  return settled;
}

function singleQuestion(): AskUserQuestionInput {
  return {
    questions: [
      {
        question: 'Which approach?',
        header: 'Approach',
        options: [
          { label: 'Incremental', description: 'Smaller diffs' },
          { label: 'Rewrite', description: 'Faster end state' }
        ]
      }
    ]
  };
}

function twoQuestions(): AskUserQuestionInput {
  return {
    questions: [
      {
        question: 'Which approach?',
        header: 'Approach',
        options: [
          { label: 'Incremental', description: 'Smaller diffs' },
          { label: 'Rewrite', description: 'Faster end state' }
        ]
      },
      {
        question: 'Which checks?',
        header: 'Checks',
        multiSelect: true,
        options: [
          { label: 'Lint', description: 'Biome' },
          { label: 'Typecheck', description: 'tsc' }
        ]
      }
    ]
  };
}

beforeAll(() => {
  // getMarkdownTheme() reads the global theme when rendering option previews.
  initTheme('dark');
});

afterEach(() => {
  // Pi's Editor reads the global keybindings; reset what a test remapped.
  setKeybindings(keybindingsWith());
});

describe('registration', () => {
  it('registers a single sequential tool named ask_user_question', () => {
    const tool = loadTool();

    expect(tool.name).toBe('ask_user_question');
    expect(tool.label).toBe('Ask User Question');
    expect(tool.executionMode).toBe('sequential');
    expect(tool.exposure).toBe('model-only');
    expect(tool.promptSnippet).toBeTruthy();
    expect(tool.promptGuidelines?.length).toBeGreaterThan(0);
    for (const guideline of tool.promptGuidelines ?? []) {
      expect(guideline).toContain('ask_user_question');
    }
  });

  it('describes the limits and the reserved free-text row', () => {
    const tool = loadTool();

    expect(tool.description).toContain('at most 4 questions');
    expect(tool.description).toContain('2-4 written-out options');
    expect(tool.description).toContain('Type something.');
  });
});

describe('schema under Pi 1.8 validation', () => {
  const validate = (args: unknown) =>
    validateToolArguments(loadTool() as unknown as Tool, {
      type: 'toolCall',
      id: 'call-schema',
      name: 'ask_user_question',
      arguments: args as never
    });

  it('accepts a valid call and coerces a string multiSelect flag', () => {
    const input = singleQuestion();
    input.questions[0].multiSelect = 'true' as unknown as boolean;

    expect(validate(input).questions[0].multiSelect).toBe(true);
  });

  it('rejects calls that break the declared limits', () => {
    const tooFewOptions = singleQuestion();
    tooFewOptions.questions[0].options.pop();
    expect(() => validate(tooFewOptions)).toThrow(/options/);

    const longHeader = singleQuestion();
    longHeader.questions[0].header = 'x'.repeat(17);
    expect(() => validate(longHeader)).toThrow(/header/);

    expect(() => validate({ questions: [] })).toThrow(/questions/);
  });
});

describe('execute guards', () => {
  it('reports that no UI is available outside TUI mode', async () => {
    const tool = loadTool();
    const ctx = { mode: 'print' } as unknown as ExtensionToolContext;

    const result = await tool.execute('call-1', singleQuestion(), undefined, undefined, ctx);

    expect(result.details).toEqual({ cancelled: true, answers: [], unavailable: true });
    expect(result.content).toEqual([{ type: 'text', text: UNAVAILABLE_TEXT }]);
  });

  it('does not open a dialog in RPC mode, where custom() has no terminal', async () => {
    const tool = loadTool();
    let opened = false;
    const ctx = {
      mode: 'rpc',
      hasUI: true,
      ui: {
        custom: async () => {
          opened = true;
          return undefined;
        }
      }
    } as unknown as ExtensionToolContext;

    const result = await tool.execute('call-rpc', singleQuestion(), undefined, undefined, ctx);

    expect(opened).toBe(false);
    expect(result.details).toEqual({ cancelled: true, answers: [], unavailable: true });
  });

  it('reports unavailable when the host resolves custom() without a result', async () => {
    const tool = loadTool();
    const ctx = {
      mode: 'tui',
      hasUI: true,
      ui: { custom: async () => undefined }
    } as unknown as ExtensionToolContext;

    const result = await tool.execute('call-none', singleQuestion(), undefined, undefined, ctx);

    expect(result.details).toEqual({ cancelled: true, answers: [], unavailable: true });
    expect(result.content).toEqual([{ type: 'text', text: UNAVAILABLE_TEXT }]);
  });

  it('throws a descriptive error for a reserved option label', async () => {
    const tool = loadTool();
    const params = {
      questions: [
        {
          question: 'Which approach?',
          header: 'Approach',
          options: [
            { label: 'Incremental', description: 'Smaller diffs' },
            { label: 'Other', description: 'Something else' }
          ]
        }
      ]
    } as AskUserQuestionInput;

    await expect(
      tool.execute('call-2', params, undefined, undefined, tuiHarness().ctx)
    ).rejects.toThrow(/ask_user_question: questions\[0\]\.options\[1\]\.label "Other" is reserved/);
  });
});

describe('execute dialog flow', () => {
  it('returns the picked option for a single question', async () => {
    const tool = loadTool();
    const harness = tuiHarness();

    const pending = tool.execute('call-3', singleQuestion(), undefined, undefined, harness.ctx);
    harness.send(KEY.down, KEY.enter);
    const result = await pending;

    expect(result.details).toEqual({
      cancelled: false,
      answers: [
        {
          header: 'Approach',
          question: 'Which approach?',
          multiSelect: false,
          selections: [{ index: 2, label: 'Rewrite', custom: false }]
        }
      ]
    });
    expect(result.content[0]).toEqual({
      type: 'text',
      text: 'Approach: user selected 2. Rewrite'
    });
  });

  it('collects multi-select toggles and typed free text across questions', async () => {
    const tool = loadTool();
    const harness = tuiHarness();

    const pending = tool.execute('call-4', twoQuestions(), undefined, undefined, harness.ctx);

    // Q1: pick option 1, which advances to Q2.
    harness.send(KEY.enter);
    // Q2: toggle "Lint", move to the free-text row, type an extra answer.
    harness.send(KEY.space, KEY.down, KEY.down, KEY.space, 'and a smoke test', KEY.enter);
    // Confirm Q2, then submit from the Submit tab.
    harness.send(KEY.enter, KEY.enter);

    const result = await pending;

    expect(result.details?.cancelled).toBe(false);
    expect(result.details?.answers).toEqual([
      {
        header: 'Approach',
        question: 'Which approach?',
        multiSelect: false,
        selections: [{ index: 1, label: 'Incremental', custom: false }]
      },
      {
        header: 'Checks',
        question: 'Which checks?',
        multiSelect: true,
        selections: [
          { index: 1, label: 'Lint', custom: false },
          { index: null, label: 'and a smoke test', custom: true }
        ]
      }
    ]);
    expect(result.content[0]).toEqual({
      type: 'text',
      text: 'Approach: user selected 1. Incremental\nChecks: user selected 1. Lint; wrote: and a smoke test'
    });
  });

  it('reports a dismissed dialog without answers', async () => {
    const tool = loadTool();
    const harness = tuiHarness();

    const pending = tool.execute('call-5', singleQuestion(), undefined, undefined, harness.ctx);
    harness.send(KEY.escape);
    const result = await pending;

    expect(result.details).toEqual({ cancelled: true, answers: [] });
    expect(result.content[0]).toEqual({ type: 'text', text: CANCELLED_TEXT });
  });

  it('closes the dialog when the tool call is aborted', async () => {
    const tool = loadTool();
    const harness = tuiHarness();
    const controller = new AbortController();

    const pending = tool.execute(
      'call-6',
      singleQuestion(),
      controller.signal,
      undefined,
      harness.ctx
    );
    controller.abort();
    const result = await pending;

    expect(result.details).toEqual({ cancelled: true, answers: [] });
  });

  it('does not open a dialog when the signal is already aborted', async () => {
    const tool = loadTool();
    const harness = tuiHarness();

    const result = await tool.execute(
      'call-7',
      singleQuestion(),
      AbortSignal.abort(),
      undefined,
      harness.ctx
    );

    expect(result.details).toEqual({ cancelled: true, answers: [] });
  });
});

describe('mounted component rendering', () => {
  it('renders questions, options and a markdown preview', async () => {
    const tool = loadTool();
    const harness = tuiHarness();
    const params = {
      questions: [
        {
          question: 'Which library?',
          header: 'Library',
          options: [
            {
              label: 'date-fns',
              description: 'Tree-shakeable',
              preview: '# Snippet\n\n- immutable helpers'
            },
            { label: 'Luxon', description: 'Rich time zones' }
          ]
        }
      ]
    } as AskUserQuestionInput;

    const pending = tool.execute('call-8', params, undefined, undefined, harness.ctx);
    const output = harness.render(100).join('\n');

    expect(output).toContain('Which library?');
    expect(output).toContain('1. date-fns');
    expect(output).toContain('3. Type something.');
    expect(output).toContain('Snippet');
    expect(output).toContain('immutable helpers');
    expect(output).toContain('Enter select');

    harness.send(KEY.escape);
    await pending;
  });

  it('keeps every rendered line within the requested width', async () => {
    const tool = loadTool();
    const harness = tuiHarness();

    const pending = tool.execute('call-9', twoQuestions(), undefined, undefined, harness.ctx);

    for (const width of [24, 48, 76, 100]) {
      for (const line of harness.render(width)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }

    harness.send(KEY.tab, KEY.escape);
    await pending;
  });
});

describe('program status', () => {
  it('reports pi as blocked on a question while the dialog waits', async () => {
    const tool = loadTool();
    const harness = tuiHarness();

    const pending = tool.execute('call-10', twoQuestions(), undefined, undefined, harness.ctx);

    // The message omits headers because status reports never carry model output.
    expect(harness.customOptions).toEqual({
      blocked: { kind: 'question', message: 'Answer 2 questions' }
    });

    harness.send(KEY.escape);
    await pending;
  });

  it('uses the singular for one question', async () => {
    const tool = loadTool();
    const harness = tuiHarness();

    const pending = tool.execute('call-11', singleQuestion(), undefined, undefined, harness.ctx);

    expect(harness.customOptions).toEqual({
      blocked: { kind: 'question', message: 'Answer 1 question' }
    });

    harness.send(KEY.escape);
    await pending;
  });
});

describe('keybindings', () => {
  it('lets Ctrl+C dismiss the dialog like Pi selectors, since tui.select.cancel includes it', async () => {
    const tool = loadTool();
    const harness = tuiHarness();

    const pending = tool.execute('call-12', singleQuestion(), undefined, undefined, harness.ctx);
    harness.send(KEY.ctrlC);
    const result = await pending;

    expect(result.details).toEqual({ cancelled: true, answers: [] });
  });

  it('backs out of the free-text editor with the cancel key, then dismisses on the next', async () => {
    const tool = loadTool();
    const harness = tuiHarness();

    const pending = tool.execute('call-13', singleQuestion(), undefined, undefined, harness.ctx);
    harness.send(KEY.down, KEY.down, KEY.enter, 'half typed');
    expect(harness.render().join('\n')).toContain('Your answer:');

    harness.send(KEY.ctrlC);
    expect(harness.render().join('\n')).not.toContain('Your answer:');
    expect(await isSettled(pending)).toBe(false);

    harness.send(KEY.ctrlC);
    const result = await pending;
    expect(result.details).toEqual({ cancelled: true, answers: [] });
  });

  it('follows remapped tui.select keys instead of the defaults', async () => {
    const keybindings = keybindingsWith({
      'tui.select.up': 'ctrl+p',
      'tui.select.down': 'ctrl+n',
      'tui.select.confirm': 'ctrl+y',
      'tui.select.cancel': 'ctrl+q'
    });
    const tool = loadTool();
    const harness = tuiHarness(keybindings);

    const pending = tool.execute('call-14', singleQuestion(), undefined, undefined, harness.ctx);

    harness.send(KEY.down, KEY.enter, KEY.escape);
    expect(await isSettled(pending)).toBe(false);

    // Ctrl+N moves down, Ctrl+Y confirms.
    harness.send('\u000e', '\u0019');
    const result = await pending;

    expect(result.details?.answers[0].selections).toEqual([
      { index: 2, label: 'Rewrite', custom: false }
    ]);
  });

  it('dismisses with a remapped cancel key', async () => {
    const tool = loadTool();
    const harness = tuiHarness(keybindingsWith({ 'tui.select.cancel': 'ctrl+q' }));

    const pending = tool.execute('call-15', singleQuestion(), undefined, undefined, harness.ctx);
    harness.send(KEY.escape);
    expect(await isSettled(pending)).toBe(false);

    harness.send('\u0011');
    expect((await pending).details?.cancelled).toBe(true);
  });

  it('names the configured keys in the help line', async () => {
    const tool = loadTool();
    const harness = tuiHarness(
      keybindingsWith({
        'tui.select.up': 'ctrl+p',
        'tui.select.down': 'ctrl+n',
        'tui.select.confirm': 'ctrl+y',
        'tui.select.cancel': 'ctrl+q'
      })
    );

    const pending = tool.execute('call-16', singleQuestion(), undefined, undefined, harness.ctx);
    const output = harness.render().join('\n');

    expect(output).toContain('Ctrl+P/Ctrl+N navigate • Ctrl+Y select • Ctrl+Q cancel');
    expect(output).not.toContain('Enter select');

    harness.send('\u0011');
    await pending;
  });

  it('leaves out the hint of an action the user unbound', async () => {
    const tool = loadTool();
    const harness = tuiHarness(keybindingsWith({ 'tui.select.cancel': [] }));

    const pending = tool.execute('call-17', singleQuestion(), undefined, undefined, harness.ctx);

    expect(harness.render().join('\n')).toContain('↑↓ navigate • Enter select');
    expect(harness.render().join('\n')).not.toContain('cancel');

    harness.send(KEY.enter);
    await pending;
  });

  it('still recognises Space and Tab sent as Kitty keyboard sequences', async () => {
    const tool = loadTool();
    const harness = tuiHarness();

    const pending = tool.execute('call-18', twoQuestions(), undefined, undefined, harness.ctx);
    // CSI-u Tab, then Shift+Tab, back on question 1: Enter picks and advances. CSI-u Space
    // toggles Lint, Enter confirms, Enter submits.
    harness.send('\u001b[9u', '\u001b[9;2u', KEY.enter, '\u001b[32u', KEY.enter, KEY.enter);
    const result = await pending;

    expect(result.details?.cancelled).toBe(false);
    expect(result.details?.answers.map((answer) => answer.selections[0].label)).toEqual([
      'Incremental',
      'Lint'
    ]);
  });
});

describe('free-text editor', () => {
  it('keeps Unicode text typed or sent as Kitty printable sequences', async () => {
    const tool = loadTool();
    const harness = tuiHarness();

    const pending = tool.execute('call-19', singleQuestion(), undefined, undefined, harness.ctx);
    // Open the free-text row, type a chunk of Unicode, then 'é' as CSI-u.
    harness.send(KEY.down, KEY.down, KEY.enter, 'héllo 日本語 🎉', '\u001b[233u', KEY.enter);
    const result = await pending;

    expect(result.details?.answers[0].selections).toEqual([
      { index: null, label: 'héllo 日本語 🎉é', custom: true }
    ]);
  });

  it('keeps every line within the width while the editor is open', async () => {
    const tool = loadTool();
    const harness = tuiHarness();

    const pending = tool.execute('call-20', singleQuestion(), undefined, undefined, harness.ctx);
    harness.send(KEY.down, KEY.down, KEY.enter, '日本語 wide and long enough to wrap around');

    for (const width of [12, 24, 48, 100]) {
      for (const line of harness.render(width)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }

    harness.send(KEY.escape, KEY.escape);
    await pending;
  });
});
