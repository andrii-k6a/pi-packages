export interface Budget {
  /** Throws when `run` has already spent its limit. */
  check(run: string): void;
  /** Adds the cost in USD of one finished or failed agent to `run`. */
  add(run: string, cost: number): void;
}

export const usd = (amount: number) => `$${Number(amount.toFixed(4))}`;

/**
 * Limits what the agents of one script run may spend. The cost of an agent is known only after it
 * finishes, so agents already running when the limit is reached complete, and the overshoot is at
 * most what the concurrent agents cost.
 */
export function createBudget(limit: number): Budget {
  const spent = new Map<string, number>();

  return {
    check(run) {
      const total = spent.get(run) ?? 0;
      if (total >= limit) {
        throw new Error(
          `agent budget exhausted: ${usd(total)} spent in this script run, limit ${usd(limit)}. ` +
            'Raise PI_SUBAGENT_MAX_COST to allow more.'
        );
      }
    },
    add(run, cost) {
      spent.set(run, (spent.get(run) ?? 0) + cost);
    }
  };
}
