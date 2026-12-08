export interface Limiter {
  /** Resolves with a release function once a slot is free. Rejects if `signal` aborts first. */
  acquire(signal?: AbortSignal): Promise<() => void>;
}

export function createLimiter(limit: number): Limiter {
  let active = 0;
  const waiting: Array<() => void> = [];

  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  };

  return {
    acquire(signal) {
      if (signal?.aborted) return Promise.reject(new Error('aborted'));
      if (active < limit) {
        active += 1;
        return Promise.resolve(release);
      }
      return new Promise((resolve, reject) => {
        const grant = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve(release);
        };
        const onAbort = () => {
          const index = waiting.indexOf(grant);
          if (index >= 0) waiting.splice(index, 1);
          reject(new Error('aborted'));
        };
        waiting.push(grant);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  };
}
