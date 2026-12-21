import { describe, expect, it } from 'vite-plus/test';
import {
  sleepWithinDeadline,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';
import { withRetry } from '../../../src/deployment/retry.js';
import { retryWhileInUse } from '../../../src/deployment/superseded-resources.js';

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
    const { inner } = await underExpiringDeadline(() =>
      withRetry(
        async () => {
          calls++;
          await delay(60);
          throw dependencyViolation();
        },
        'Sg1',
        { sleep: async () => {} }
      )
    );
    await expect(inner).rejects.toThrow('dependent object');
    expect(calls).toBe(1);
  });

  it('stops during the backoff when the deadline passes mid-sleep', async () => {
    let calls = 0;
    const { inner } = await underExpiringDeadline(() =>
      withRetry(
        async () => {
          calls++;
          throw dependencyViolation();
        },
        'Sg1',
        { initialDelayMs: 5_000, maxRetries: 3, sleep: (ms) => delay(Math.min(ms, 20)) }
      )
    );
    await expect(inner).rejects.toThrow('dependent object');
    // The first backoff (5 s, five 1 s slices each slept as 20 ms) outlives the
    // 30 ms deadline, so the check inside the backoff ends it.
    expect(calls).toBe(1);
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
            { maxRetries: 2, initialDelayMs: 1, sleep: async () => {} }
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
        { maxRetries: 2, initialDelayMs: 1, sleep: async () => {} }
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
  });
});

describe('sleepWithinDeadline (#8836)', () => {
  it('outside any deadline sleeps the full time and answers true', async () => {
    const slept: number[] = [];
    await expect(sleepWithinDeadline(5_000, async (ms) => void slept.push(ms))).resolves.toBe(true);
    expect(slept).toEqual([5_000]);
  });

  it('inside a deadline sleeps at most what is left and answers false once it fired', async () => {
    let answer: boolean | undefined;
    const slept: number[] = [];
    await expect(
      withResourceDeadline(
        async () => {
          answer = await sleepWithinDeadline(60_000, async (ms) => {
            slept.push(ms);
            await delay(ms);
          });
          await delay(50);
        },
        { warnAfterMs: 10, timeoutMs: 30, onTimeout: () => new Error('deadline fired') }
      )
    ).rejects.toThrow('deadline fired');
    await delay(80);
    expect(slept).toHaveLength(1);
    expect(slept[0]).toBeLessThanOrEqual(30);
    expect(answer).toBe(false);
  });
});
