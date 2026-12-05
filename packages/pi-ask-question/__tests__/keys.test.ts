import { KeybindingsManager, TUI_KEYBINDINGS } from '@earendil-works/pi-tui';
import { describe, expect, it } from 'vitest';
import { DEFAULT_KEY_LABELS, formatKey, resolveKeyLabels } from '../src/keys.js';
import { helpText } from '../src/render.js';
import { harness, makeQuestion } from './helpers.js';

describe('formatKey', () => {
  it('uses symbols and names the dialog already shows', () => {
    expect(formatKey('escape')).toBe('Esc');
    expect(formatKey('enter')).toBe('Enter');
    expect(formatKey('up')).toBe('↑');
  });

  it('capitalizes modifiers and letters', () => {
    expect(formatKey('ctrl+shift+p')).toBe('Ctrl+Shift+P');
    expect(formatKey('alt+enter')).toBe('Alt+Enter');
  });
});

describe('resolveKeyLabels', () => {
  it('matches the built-in labels for Pi default keybindings', () => {
    const labels = resolveKeyLabels(new KeybindingsManager(TUI_KEYBINDINGS));

    expect(labels).toEqual(DEFAULT_KEY_LABELS);
  });

  it('labels the first configured key and joins differing navigation keys', () => {
    const labels = resolveKeyLabels(
      new KeybindingsManager(TUI_KEYBINDINGS, {
        'tui.select.up': ['ctrl+p', 'up'],
        'tui.select.down': 'ctrl+n',
        'tui.select.confirm': 'ctrl+y',
        'tui.input.submit': 'ctrl+s',
        'tui.select.cancel': []
      })
    );

    expect(labels).toEqual({
      navigate: 'Ctrl+P/Ctrl+N',
      confirm: 'Ctrl+Y',
      cancel: '',
      submit: 'Ctrl+S'
    });
  });
});

describe('helpText with configured keys', () => {
  const labels = { navigate: 'k/j', confirm: 'Space', cancel: 'Ctrl+Q', submit: 'Ctrl+S' };

  it('uses them in every mode', () => {
    const questions = [makeQuestion()];
    const { state, press } = harness(questions);

    expect(helpText(questions[0], state.snapshot(), labels)).toBe(
      'k/j navigate • Space select • Ctrl+Q cancel'
    );

    press('down', 'down', 'enter');
    expect(helpText(questions[0], state.snapshot(), labels)).toBe(
      'Ctrl+S submit • Ctrl+Q back to options'
    );
  });

  it('drops hints for unbound keys', () => {
    const questions = [makeQuestion()];
    const { state } = harness(questions);

    expect(helpText(questions[0], state.snapshot(), { ...labels, cancel: '' })).toBe(
      'k/j navigate • Space select'
    );
  });
});
