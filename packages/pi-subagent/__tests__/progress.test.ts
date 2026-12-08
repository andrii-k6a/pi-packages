import { describe, expect, it } from 'vitest';
import { createProgress } from '../src/progress.js';

describe('createProgress', () => {
  it('renders nothing when no agent is tracked', () => {
    expect(createProgress().render()).toEqual([]);
  });

  it('counts queued agents but lists only running ones, with elapsed time and activity', () => {
    let now = 1_000;
    const progress = createProgress(() => now);
    const first = progress.add('alpha');
    progress.add('queued-one');
    first.start();
    first.activity('→ read src/a.ts');
    now += 12_000;

    expect(progress.render()).toEqual([
      'agents · 1 running, 1 queued',
      '▶ alpha  12s → read src/a.ts'
    ]);
  });

  it('measures elapsed time from when the agent starts, not when it queued', () => {
    let now = 0;
    const progress = createProgress(() => now);
    const handle = progress.add('late');
    now += 30_000;
    handle.start();
    now += 2_000;
    expect(progress.render()[1]).toBe('▶ late   2s');
  });

  it('aligns labels and drops finished agents', () => {
    const progress = createProgress(() => 0);
    const short = progress.add('a');
    const long = progress.add('longer');
    short.start();
    long.start();
    // Labels pad to the longest one, and elapsed time is right-aligned to three digits.
    expect(progress.render().slice(1)).toEqual([`▶ ${'a'.padEnd(6)}   0s`, '▶ longer   0s']);

    short.done();
    long.done();
    expect(progress.render()).toEqual([]);
  });

  it('caps the rows and says how many running agents are hidden', () => {
    const progress = createProgress(() => 0);
    for (let i = 0; i < 11; i += 1) progress.add(`w${i}`).start();
    const lines = progress.render();
    expect(lines[0]).toBe('agents · 11 running');
    expect(lines).toHaveLength(1 + 8 + 1);
    expect(lines.at(-1)).toBe('… 3 more running');
  });
});
