import type { Keybinding } from '@earendil-works/pi-tui';

/**
 * The part of Pi's keybindings manager the dialog uses. Use the manager that `ctx.ui.custom()`
 * injects: a copy imported from the package may not see the user's `keybindings.json`.
 */
export interface DialogKeybindings {
  matches(data: string, keybinding: Keybinding): boolean;
  getKeys(keybinding: Keybinding): readonly string[];
}

/** Key names shown in the help line, already formatted for display. Empty means unbound. */
export interface KeyLabels {
  /** Move up and down the options, e.g. `↑↓`. */
  navigate: string;
  /** Pick the focused option or confirm a question (`tui.select.confirm`). */
  confirm: string;
  /** Dismiss the dialog, or leave the free-text editor (`tui.select.cancel`). */
  cancel: string;
  /** Submit the free-text editor (`tui.input.submit`). */
  submit: string;
}

export const DEFAULT_KEY_LABELS: KeyLabels = {
  navigate: '↑↓',
  confirm: 'Enter',
  cancel: 'Esc',
  submit: 'Enter'
};

const KEY_NAMES: Record<string, string> = {
  up: '↑',
  down: '↓',
  left: '←',
  right: '→',
  escape: 'Esc',
  esc: 'Esc',
  enter: 'Enter',
  return: 'Enter',
  pageup: 'PgUp',
  pagedown: 'PgDn'
};

function capitalize(part: string): string {
  return part.charAt(0).toUpperCase() + part.slice(1);
}

/** `ctrl+shift+p` becomes `Ctrl+Shift+P`, `escape` becomes `Esc`, arrows become symbols. */
export function formatKey(key: string): string {
  return key
    .split('+')
    .map((part) => KEY_NAMES[part.toLowerCase()] ?? capitalize(part))
    .join('+');
}

/** Label only the first key of an action, to keep the help line short. */
function firstKey(keybindings: DialogKeybindings, keybinding: Keybinding): string {
  const key = keybindings.getKeys(keybinding)[0];
  return key === undefined ? '' : formatKey(key);
}

export function resolveKeyLabels(keybindings: DialogKeybindings): KeyLabels {
  const up = firstKey(keybindings, 'tui.select.up');
  const down = firstKey(keybindings, 'tui.select.down');
  return {
    navigate: up && down ? (up === '↑' && down === '↓' ? '↑↓' : `${up}/${down}`) : up || down,
    confirm: firstKey(keybindings, 'tui.select.confirm'),
    cancel: firstKey(keybindings, 'tui.select.cancel'),
    submit: firstKey(keybindings, 'tui.input.submit')
  };
}
