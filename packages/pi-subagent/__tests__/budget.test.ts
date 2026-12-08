import { describe, expect, it } from 'vitest';
import { createBudget } from '../src/budget.js';

describe('createBudget', () => {
  it('allows agents until the run has spent its limit', () => {
    const budget = createBudget(1);
    budget.check('run');
    budget.add('run', 0.6);
    budget.check('run');
    budget.add('run', 0.4);

    expect(() => budget.check('run')).toThrow('agent budget exhausted');
  });

  it('tracks each run separately', () => {
    const budget = createBudget(1);
    budget.add('a', 2);

    expect(() => budget.check('a')).toThrow('agent budget exhausted');
    expect(() => budget.check('b')).not.toThrow();
  });

  it('names the amount spent, the limit, and the setting that raises it', () => {
    const budget = createBudget(0.0005);
    budget.add('run', 0.0123);

    expect(() => budget.check('run')).toThrow(
      'agent budget exhausted: $0.0123 spent in this script run, limit $0.0005. ' +
        'Raise PI_SUBAGENT_MAX_COST to allow more.'
    );
  });
});
