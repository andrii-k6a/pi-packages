const MAX_ROWS = 8;

type State = 'queued' | 'running';

interface Entry {
  label: string;
  state: State;
  startedAt: number;
  activity: string;
}

export interface ProgressHandle {
  start(): void;
  activity(text: string): void;
  done(): void;
}

export interface Progress {
  add(label: string): ProgressHandle;
  render(): string[];
}

export function createProgress(now: () => number = Date.now): Progress {
  const entries = new Set<Entry>();

  return {
    add(label) {
      const entry: Entry = { label, state: 'queued', startedAt: now(), activity: '' };
      entries.add(entry);
      return {
        start() {
          entry.state = 'running';
          entry.startedAt = now();
        },
        activity(text) {
          entry.activity = text;
        },
        done() {
          entries.delete(entry);
        }
      };
    },
    render() {
      if (entries.size === 0) return [];
      const all = [...entries];
      const running = all.filter((entry) => entry.state === 'running');
      const queued = all.length - running.length;
      const lines = [`agents · ${running.length} running${queued ? `, ${queued} queued` : ''}`];
      const width = Math.max(...running.map((entry) => entry.label.length), 0);
      for (const entry of running.slice(0, MAX_ROWS)) {
        const seconds = Math.round((now() - entry.startedAt) / 1000);
        const activity = entry.activity ? ` ${entry.activity}` : '';
        lines.push(`▶ ${entry.label.padEnd(width)} ${String(seconds).padStart(3)}s${activity}`);
      }
      const hidden = running.length - MAX_ROWS;
      if (hidden > 0) lines.push(`… ${hidden} more running`);
      return lines;
    }
  };
}
