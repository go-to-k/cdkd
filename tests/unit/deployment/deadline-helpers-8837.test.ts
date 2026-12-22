import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8837 round 1: what the shared deadline helpers do at and after
// the per-resource deadline (`--resource-timeout`): `deadlineSleep` sleeps its
// whole `ms` while the deadline is paused and never spins at its last
// millisecond; a settled deadline no longer bounds a late continuation; a loop
// stopped while retrying an AWS refusal reports THAT refusal; a waiter's next
// poll is never sent once the deadline fired.

import {
  continueAfterDeadline,
  deadlineRetrySleep,
  deadlineSleep,
  deadlineWaiterConfig,
  enclosingDeadlineExpired,
  enclosingDeadlineRemainingMs,
  ResourceDeadlineStoppedError,
  throwIfDeadlineExpired,
  whileEnclosingDeadlinesPaused,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

const opts = (timeoutMs: number) => ({
  warnAfterMs: 100,
  timeoutMs,
  onTimeout: () => new Error('deadline fired'),
});

const timerSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Run `work` under a deadline and advance fake time by `advanceMs`. */
async function run<T>(
  timeoutMs: number,
  advanceMs: number,
  work: () => Promise<T>
): Promise<{ outer: unknown; inner: unknown }> {
  let inner!: Promise<T>;
  const outer = withResourceDeadline(() => {
    inner = work();
    return inner;
  }, opts(timeoutMs));
  const settledOuter = outer.then(
    (v) => v,
    (e: unknown) => e
  );
  await vi.advanceTimersByTimeAsync(advanceMs);
  const outerResult = await settledOuter;
  const innerResult = await inner.then(
    (v) => v,
    (e: unknown) => e
  );
  return { outer: outerResult, inner: innerResult };
}

describe('deadline helpers at the deadline (#8837 round 1)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('deadlineSleep sleeps the rest of ms when a slice ends while the deadline is paused', async () => {
    const sleep = vi.fn(timerSleep);
    let returnedAt = -1;
    const start = Date.now();
    const { outer } = await run(4_000, 60_000, async () => {
      // An operator prompt pauses the deadline at 1 s for 20 s.
      const prompt = (async () => {
        await timerSleep(1_000);
        await whileEnclosingDeadlinesPaused(() => timerSleep(20_000));
      })();
      await deadlineSleep(10_000, sleep);
      returnedAt = Date.now() - start;
      await prompt;
      return 'done';
    });
    // The first slice ends at the deadline's 4 s, which the pause postponed:
    // it slices on to the full 10 s instead of returning early.
    expect(returnedAt).toBe(10_000);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([4_000, 3_000, 3_000]);
    expect(outer).toBe('done');
  });

  it('deadlineSleep never sleeps 0 ms at the deadline\u2019s last millisecond (the 1 ms floor)', async () => {
    const steps: number[] = [];
    // A sleep that advances only the clock, never the timers: the deadline
    // timer cannot run, so the loop sees 0 ms left without the deadline expired.
    const sleep = vi.fn(async (ms: number) => {
      steps.push(ms);
      // A 0 ms step never shortens what is left: a busy loop.
      if (steps.length > 50) throw new Error('busy loop at the deadline');
    });
    const start = Date.now();
    const outer = withResourceDeadline(async () => {
      vi.setSystemTime(start + 4_000);
      expect(enclosingDeadlineRemainingMs()).toBe(0);
      expect(enclosingDeadlineExpired()).toBe(false);
      await deadlineSleep(5, sleep);
      return 'done';
    }, opts(4_000));
    const settled = outer.then(
      (v) => v,
      (e: unknown) => e
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(steps).toEqual([1, 1, 1, 1, 1]);
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;
  });

  it('a deadline that settled without timing out no longer bounds a late continuation', async () => {
    let late: { remaining: number; expired: boolean } | undefined;
    let continuation!: Promise<void>;
    const outer = withResourceDeadline(async () => {
      continuation = (async () => {
        await timerSleep(10_000);
        late = { remaining: enclosingDeadlineRemainingMs(), expired: enclosingDeadlineExpired() };
      })();
      return 'done';
    }, opts(5_000));
    await vi.advanceTimersByTimeAsync(0);
    expect(await outer).toBe('done');
    await vi.advanceTimersByTimeAsync(20_000);
    await continuation;
    expect(late).toEqual({ remaining: Number.POSITIVE_INFINITY, expired: false });
  });

  it('deadlineRetrySleep rethrows the refusal it was retrying, marked, once the deadline fired', async () => {
    const refusal = Object.assign(new Error('Throttling: Rate exceeded'), { name: 'Throttling' });
    const sends: number[] = [];
    const { inner } = await run(25_000, 120_000, async () => {
      for (;;) {
        sends.push(Date.now());
        await deadlineRetrySleep(10_000, refusal);
      }
    });
    expect(sends).toHaveLength(3);
    expect(inner).toBe(refusal);
    expect(isMarkedNotGone(refusal)).toBe(true);
    expect(isMarkedNonRetryable(refusal)).toBe(true);
  });

  it('deadlineRetrySleep is a plain sleep outside a deadline and leaves the refusal unmarked', async () => {
    const refusal = new Error('Throttling');
    const sleep = vi.fn(async () => {});
    await deadlineRetrySleep(5_000, refusal, sleep);
    expect(sleep.mock.calls).toEqual([[5_000]]);
    expect(isMarkedNotGone(refusal)).toBe(false);
    expect(isMarkedNonRetryable(refusal)).toBe(false);
  });

  it('deadlineRetrySleep with no Error to report throws the stop', async () => {
    const { inner } = await run(1_000, 10_000, () => deadlineRetrySleep(5_000, 'not an error'));
    expect(inner).toBeInstanceOf(ResourceDeadlineStoppedError);
  });

  it('throwIfDeadlineExpired: a no-op before the deadline and inside continueAfterDeadline, else the refusal or the stop', async () => {
    const refusal = new Error('InvalidParameter');
    const seen: string[] = [];
    await run(1_000, 10_000, async () => {
      throwIfDeadlineExpired(refusal);
      seen.push('before: sent');
      await timerSleep(2_000);
      await continueAfterDeadline(async () => {
        throwIfDeadlineExpired(refusal);
        seen.push('keep-going: sent');
      });
      try {
        throwIfDeadlineExpired(refusal);
        seen.push('after: sent');
      } catch (error) {
        seen.push(error === refusal ? 'after: refusal' : 'after: other');
      }
      try {
        throwIfDeadlineExpired();
      } catch (error) {
        seen.push(error instanceof ResourceDeadlineStoppedError ? 'after: stop' : 'after: other');
      }
    });
    expect(seen).toEqual(['before: sent', 'keep-going: sent', 'after: refusal', 'after: stop']);
    expect(isMarkedNotGone(refusal)).toBe(true);
    expect(isMarkedNonRetryable(refusal)).toBe(true);
  });

  it("deadlineWaiterConfig: the waiter's next poll is never sent once the deadline fired", async () => {
    const send = vi.fn(async () => ({ ok: true }));
    const outcomes: string[] = [];
    let abortSignal: AbortSignal | undefined;
    await run(1_000, 10_000, async () => {
      const config = deadlineWaiterConfig({ client: { send, other: 1 }, maxWaitTime: 60 });
      abortSignal = config.abortSignal;
      expect(config.maxWaitTime).toBe(60);
      expect(config.client.other).toBe(1);
      await config.client.send();
      outcomes.push('sent before');
      await timerSleep(2_000);
      expect(abortSignal?.aborted).toBe(true);
      await config.client.send().then(
        () => outcomes.push('sent after'),
        (e: unknown) =>
          outcomes.push(e instanceof ResourceDeadlineStoppedError ? 'refused after' : 'other')
      );
      await continueAfterDeadline(async () => {
        await config.client.send();
        outcomes.push('sent in keep-going');
      });
    });
    expect(outcomes).toEqual(['sent before', 'refused after', 'sent in keep-going']);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('deadlineWaiterConfig wraps a client whose send is a read-only own property', async () => {
    // `observingLambdaClient` defines `send` this way; a Proxy over it throws
    // on every read of `send`, failing the waiter before its first poll.
    const base = { send: vi.fn(async () => 'base'), region: 'us-east-1' };
    const observed = Object.create(base) as typeof base;
    Object.defineProperty(observed, 'send', { value: async () => 'observed' });
    const config = deadlineWaiterConfig({ client: observed });
    expect(await config.client.send()).toBe('observed');
    expect(config.client.region).toBe('us-east-1');
  });

  it('deadlineWaiterConfig outside any deadline passes every send and adds no signal', async () => {
    const send = vi.fn(async () => 'ok');
    const config = deadlineWaiterConfig({ client: { send } });
    expect(config.abortSignal).toBeUndefined();
    expect(await config.client.send()).toBe('ok');
  });
});
