import { describe, expect, it } from 'vitest';
import { createLimiter } from '../src/limiter.js';

describe('createLimiter', () => {
  it('lets only `limit` holders run and starts waiters in order as slots free up', async () => {
    const limiter = createLimiter(2);
    const order: string[] = [];

    const releaseA = await limiter.acquire();
    const releaseB = await limiter.acquire();
    const third = limiter.acquire().then((release) => {
      order.push('third');
      return release;
    });
    const fourth = limiter.acquire().then((release) => {
      order.push('fourth');
      return release;
    });

    await Promise.resolve();
    expect(order).toEqual([]);

    releaseA();
    const releaseThird = await third;
    expect(order).toEqual(['third']);

    releaseB();
    await fourth;
    expect(order).toEqual(['third', 'fourth']);

    releaseThird();
  });

  it('frees the slot when the last holder releases', async () => {
    const limiter = createLimiter(1);
    const release = await limiter.acquire();
    release();
    const again = await Promise.race([
      limiter.acquire(),
      new Promise((r) => setTimeout(r, 50, 'blocked'))
    ]);
    expect(again).not.toBe('blocked');
  });

  it('rejects a waiter whose signal aborts, without taking a slot from the next waiter', async () => {
    const limiter = createLimiter(1);
    const release = await limiter.acquire();
    const controller = new AbortController();

    const aborted = limiter.acquire(controller.signal);
    const next = limiter.acquire();
    controller.abort();
    await expect(aborted).rejects.toThrow('aborted');

    release();
    await expect(next).resolves.toBeTypeOf('function');
  });

  it('rejects at once when the signal is already aborted', async () => {
    const limiter = createLimiter(1);
    const controller = new AbortController();
    controller.abort();
    await expect(limiter.acquire(controller.signal)).rejects.toThrow('aborted');
  });
});
