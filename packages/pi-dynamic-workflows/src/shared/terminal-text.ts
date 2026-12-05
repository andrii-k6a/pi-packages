import { stripVTControlCharacters } from 'node:util';

/**
 * Plain terminal text, not ANSI-styled output or secret redaction. Apply before adding theme
 * escapes, at rendering boundaries; never rewrite durable records just to make them displayable.
 */
function plainText(value: string): string {
  // Node's stripper recognizes CSI in C1 form, but not C1 OSC/ST. Normalize the latter
  // to their seven-bit forms so a hyperlink/title payload is removed along with its controls.
  const normalized = value.replace(/\u009d/g, '\u001b]').replace(/\u009c/g, '\u001b\\');
  return stripVTControlCharacters(normalized).replace(/[\u202a-\u202e\u2066-\u2069]/g, '');
}

/** Keeps words separated but removes controls and collapses all whitespace to single spaces. */
export function terminalLine(value: string): string {
  return plainText(value)
    .replace(/\s+/g, ' ')
    .replace(/\p{Cc}/gu, '')
    .trim();
}

/** Preserves line breaks, normalizes CRLF, expands tabs, and removes other terminal controls. */
export function terminalMultiline(value: string): string {
  return plainText(value)
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .split('\n')
    .map((line) => line.replace(/\p{Cc}/gu, ''))
    .join('\n');
}

/** Removes controls without trimming/collapsing user input, including leading/trailing spaces. */
export function terminalInput(value: string): string {
  return plainText(value).replace(/\p{Cc}/gu, '');
}

const PASTE_START = '\u001b[200~';
const PASTE_END = '\u001b[201~';

/**
 * Removes terminal controls from one chunk of typed or pasted text before an Input inserts it, so
 * the cursor stays put (`Input.setValue` moves it to the end). Key sequences pass through
 * untouched. A complete bracketed paste is cleaned the way Input cleans it: line breaks dropped,
 * tabs widened. Callers still check the final value for what one chunk cannot show, such as a
 * paste split across chunks.
 */
export function terminalInputChunk(data: string): string {
  if (!data.includes(PASTE_START)) return /\p{Cc}/u.test(data) ? data : terminalInput(data);

  let cleaned = '';
  let rest = data;
  for (let start = rest.indexOf(PASTE_START); start >= 0; start = rest.indexOf(PASTE_START)) {
    const textStart = start + PASTE_START.length;
    const end = rest.indexOf(PASTE_END, textStart);
    if (end < 0) break; // Unterminated: Input buffers it and the caller's check cleans the result.
    const text = rest
      .slice(textStart, end)
      .replace(/\r\n?|\n/g, '')
      .replace(/\t/g, '    ');
    cleaned += `${rest.slice(0, textStart)}${terminalInput(text)}${PASTE_END}`;
    rest = rest.slice(end + PASTE_END.length);
  }
  return cleaned + rest;
}
