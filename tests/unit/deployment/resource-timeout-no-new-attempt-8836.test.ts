import { describe, expect, it, vi } from 'vite-plus/test';
import {
  sleepWithinDeadline,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';
import { withRetry } from '../../../src/deployment/retry.js';
import { retryWhileInUse } from '../../../src/deployment/superseded-resources.js';
import { performRollback } from '../../../src/deployment/deploy-engine/rollback/perform.js';
import { enclosingDeadlineExpired } from '../../../src/deployment/resource-deadline.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';

/**
 * go-to-k/cdkd#8836: once the per-resource deadline (`--resource-timeout`) has
 * fired, the loops it wraps must start no NEW attempt. Before the fix the
 * engine's `withRetry` kept re-sending the operation for the rest of its budget
 * behind a run that had already reported the timeout (a security group delete
 * refused `DependencyViolation` ran ~16 min under a 1m timeout).
 */

const dependencyViolation = (): Error =>
  Object.assign(new Error('DependencyViolation: resource sg-1 has a dependent object'), {
    name: 'DependencyViolation',
  });

const inUse = (): Error =>
  Object.assign(new Error('Resource is in use'), { name: 'ResourceInUseException' });

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `start` under a deadline that fires at 30 ms; returns the inner promise
 * boxed, since an async function returning a promise would adopt it.
 */
async function underExpiringDeadline<T>(start: () => Promise<T>): Promise<{ inner: Promise<T> }> {
  let inner: Promise<T> | undefined;
  await expect(
    withResourceDeadline(
      () => {
        inner = start();
        return inner;
      },
      { warnAfterMs: 10, timeoutMs: 30, onTimeout: () => new Error('deadline fired') }
    )
  ).rejects.toThrow('deadline fired');
  return { inner: inner as Promise<T> };
}

describe('withRetry under an expired --resource-timeout (#8836)', () => {
  it('starts no new attempt after the deadline fired during an attempt', async () => {
    let calls = 0;
    let sleeps = 0;
    const debug = vi.fn();
    const { inner } = await underExpiringDeadline(() =>
      withRetry(
        async () => {
          calls++;
          await delay(60);
          throw dependencyViolation();
        },
        'Sg1',
        {
          stopAtResourceDeadline: true,
          logger: { debug, warn: vi.fn() },
          sleep: async () => {
            sleeps++;
          },
        }
      )
    );
    await expect(inner).rejects.toThrow('dependent object');
    expect(calls).toBe(1);
    // Stopped before the backoff: not even one slice of it was slept.
    expect(sleeps).toBe(0);
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('not retrying - its --resource-timeout has passed'));
  });

  it('stops during the backoff when the deadline passes mid-sleep', async () => {
    let calls = 0;
    let slices = 0;
    const { inner } = await underExpiringDeadline(() =>
      withRetry(
        async () => {
          calls++;
          throw dependencyViolation();
        },
        'Sg1',
        {
          stopAtResourceDeadline: true,
          initialDelayMs: 5_000,
          maxRetries: 3,
          sleep: (ms) => {
            slices++;
            return delay(Math.min(ms, 20));
          },
        }
      )
    );
    await expect(inner).rejects.toThrow('dependent object');
    // The first backoff (5 s, five 1 s slices each slept as 20 ms) outlives the
    // 30 ms deadline, so the check inside the backoff ends it.
    expect(calls).toBe(1);
    // ...after the slice the deadline fired in, not after all five.
    expect(slices).toBeLessThan(5);
  });

  it('keeps retrying while the deadline has not passed', async () => {
    let calls = 0;
    await expect(
      withResourceDeadline(
        () =>
          withRetry(
            async () => {
              calls++;
              throw dependencyViolation();
            },
            'Sg1',
            { stopAtResourceDeadline: true, maxRetries: 2, initialDelayMs: 1, sleep: async () => {} }
          ),
        { warnAfterMs: 60_000, timeoutMs: 120_000, onTimeout: () => new Error('deadline fired') }
      )
    ).rejects.toThrow('dependent object');
    expect(calls).toBe(3);
  });

  it('is unchanged outside any deadline', async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw dependencyViolation();
        },
        'Sg1',
        { stopAtResourceDeadline: true, maxRetries: 2, initialDelayMs: 1, sleep: async () => {} }
      )
    ).rejects.toThrow('dependent object');
    expect(calls).toBe(3);
  });
});

describe('retryWhileInUse under an expired --resource-timeout (#8836)', () => {
  it('starts no new delete after the deadline fired', async () => {
    let calls = 0;
    const { inner } = await underExpiringDeadline(() =>
      retryWhileInUse(async () => {
        calls++;
        await delay(60);
        throw inUse();
      }, () => false)
    );
    await expect(inner).rejects.toThrow('in use');
    expect(calls).toBe(1);
    await inner.catch((e: unknown) => expect(isMarkedNotGone(e)).toBe(true));
  });
});

describe('sleepWithinDeadline (#8836)', () => {
  it('outside any deadline sleeps the full time and answers true', async () => {
    const slept: number[] = [];
    await expect(sleepWithinDeadline(5_000, async (ms) => void slept.push(ms))).resolves.toBe(true);
    expect(slept).toEqual([5_000]);
  });

  it('inside a deadline sleeps at most what is left and answers false once it fired', async () => {
    const slept: number[] = [];
    let answer: boolean | undefined;
    await expect(
      withResourceDeadline(
        async () => {
          answer = await sleepWithinDeadline(60_000, async (ms) => {
            slept.push(ms);
            await delay(ms + 20);
          });
          await delay(10);
        },
        { warnAfterMs: 10, timeoutMs: 30, onTimeout: () => new Error('deadline fired') }
      )
    ).rejects.toThrow('deadline fired');
    await delay(100);
    expect(slept).toHaveLength(1);
    expect(slept[0]).toBeLessThanOrEqual(30);
    expect(answer).toBe(false);
  });

  it('inside a deadline sleeps a wait that ends first and answers true', async () => {
    const slept: number[] = [];
    let answer: boolean | undefined;
    await withResourceDeadline(
      async () => {
        answer = await sleepWithinDeadline(5, async (ms) => {
          slept.push(ms);
          await delay(ms);
        });
      },
      { warnAfterMs: 10_000, timeoutMs: 30_000, onTimeout: () => new Error('deadline fired') }
    );
    expect(answer).toBe(true);
    expect(slept).toEqual([5]);
  });

  it('answers false when the deadline fired during the wait', async () => {
    let answer: boolean | undefined;
    await expect(
      withResourceDeadline(
        async () => {
          // The deadline is 30 ms; the injected sleep outlives it although
          // the asked wait (20 ms) did not.
          answer = await sleepWithinDeadline(20, () => delay(60));
          await delay(10);
        },
        { warnAfterMs: 10, timeoutMs: 30, onTimeout: () => new Error('deadline fired') }
      )
    ).rejects.toThrow('deadline fired');
    await delay(80);
    expect(answer).toBe(false);
  });
});

describe('what keeps its retries inside an expired deadline (#8836)', () => {
  it('a withRetry not timed by the deadline (a provider cleanup) still retries', async () => {
    let calls = 0;
    const { inner } = await underExpiringDeadline(() =>
      withRetry(
        async () => {
          calls++;
          await delay(60);
          throw dependencyViolation();
        },
        'Cleanup',
        { maxRetries: 2, initialDelayMs: 1, sleep: async () => {} }
      )
    );
    await expect(inner).rejects.toThrow('dependent object');
    expect(calls).toBe(3);
  });

  it("the deploy's automatic rollback runs outside the deadline it inherits", async () => {
    // A nested child's rollback runs inside its parent row's deadline; the
    // first thing performRollback reads records what the rollback sees.
    let seenExpired: boolean | undefined;
    const deps = {
      secretsRun: () => {
        seenExpired = enclosingDeadlineExpired();
        throw new Error('stop here');
      },
    } as unknown as Parameters<typeof performRollback>[0];
    const { inner } = await underExpiringDeadline(async () => {
      await delay(60);
      expect(enclosingDeadlineExpired()).toBe(true);
      return performRollback(
        deps,
        [{ logicalId: 'A' }] as unknown as Parameters<typeof performRollback>[1],
        {},
        'S',
        {} as Parameters<typeof performRollback>[4]
      );
    });
    await expect(inner).rejects.toThrow('stop here');
    expect(seenExpired).toBe(false);
  });
});
