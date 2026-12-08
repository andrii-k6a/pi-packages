import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTranscripts } from '../src/transcript.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pi-subagent-transcript-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('createTranscripts', () => {
  it('appends one JSON line per entry, with a time', () => {
    const log = createTranscripts(join(root, 'logs')).open('run-1', 'Audit src/a.ts');

    log.record({ event: 'start' });
    log.record({ event: 'end', ok: true });

    const lines = readFileSync(log.file as string, 'utf8')
      .trim()
      .split('\n');
    expect(lines.map((line) => JSON.parse(line))).toMatchObject([
      { event: 'start', at: expect.any(String) },
      { event: 'end', ok: true }
    ]);
  });

  it('keeps one directory per run and numbers the logs in it', () => {
    const transcripts = createTranscripts(root);
    const a = transcripts.open('run-1', 'first one');
    const b = transcripts.open('run-1', 'Second/One!');
    const c = transcripts.open('run-2', 'first one');

    expect(a.file).toMatch(/\/\d{8}T\d{6}-run-1\/001-first-one\.jsonl$/);
    expect(b.file).toMatch(/\/\d{8}T\d{6}-run-1\/002-second-one\.jsonl$/);
    expect(c.file).toMatch(/-run-2\/001-first-one\.jsonl$/);
  });

  it('lets only the owner read the directory and the logs', () => {
    const log = createTranscripts(join(root, 'logs')).open('run-1', 'x');
    log.record({ event: 'start' });

    expect(statSync(log.file as string).mode & 0o777).toBe(0o600);
    expect(statSync(join(log.file as string, '..')).mode & 0o777).toBe(0o700);
  });

  it('names a log from a label with no usable characters', () => {
    const log = createTranscripts(root).open('run-1', '日本語');
    expect(log.file).toMatch(/001-agent\.jsonl$/);
  });

  it('gives no file, and does not throw, when the directory cannot be created', () => {
    const blocker = join(root, 'file');
    writeFileSync(blocker, '');
    const log = createTranscripts(join(blocker, 'logs')).open('run-1', 'x');

    expect(log.file).toBeUndefined();
    expect(() => log.record({ event: 'start' })).not.toThrow();
  });

  it('stops writing, without throwing, after a write fails', () => {
    const log = createTranscripts(root).open('run-1', 'x');
    log.record({ event: 'start' });
    rmSync(join(log.file as string, '..'), { recursive: true });

    expect(() => log.record({ event: 'tool' })).not.toThrow();
  });
});
