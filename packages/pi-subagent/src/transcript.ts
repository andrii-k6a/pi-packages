import { appendFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface Transcript {
  /** Path of the log, or undefined when it could not be created. */
  readonly file: string | undefined;
  /** Appends one JSON line. Never throws. */
  record(entry: Record<string, unknown>): void;
}

export interface Transcripts {
  readonly root: string;
  /** Opens the log of the next agent of script run `run`. */
  open(run: string, label: string): Transcript;
}

const NO_LOG: Transcript = { file: undefined, record() {} };

function slug(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  return slug || 'agent';
}

/**
 * Gives every agent a log file that is appended to while it runs, so a crash leaves the progress
 * on disk. Each script run gets a directory. Logs hold prompts and file contents, so only the
 * owner can read them. A log that cannot be written must not fail the agent: the caller sees that
 * `file` is missing.
 */
export function createTranscripts(root = join(tmpdir(), 'pi-subagent')): Transcripts {
  const runs = new Map<string, { dir: string; count: number }>();

  return {
    root,
    open(run, label) {
      try {
        let entry = runs.get(run);
        if (!entry) {
          const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
          const dir = join(root, `${stamp}-${slug(run)}`);
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          entry = { dir, count: 0 };
          runs.set(run, entry);
        }
        entry.count += 1;
        const number = String(entry.count).padStart(3, '0');
        const file = join(entry.dir, `${number}-${slug(label)}.jsonl`);
        let broken = false;
        return {
          file,
          record(item) {
            if (broken) return;
            try {
              const line = JSON.stringify({ at: new Date().toISOString(), ...item });
              appendFileSync(file, `${line}\n`, { mode: 0o600 });
            } catch {
              broken = true;
            }
          }
        };
      } catch {
        return NO_LOG;
      }
    }
  };
}
