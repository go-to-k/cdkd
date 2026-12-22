import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8837: the shared sleep every provider wait and retry loop goes
// through under the per-resource deadline (`--resource-timeout`) stops the loop
// once the deadline fired, never wakes early to re-send at once, and a cleanup
// run under `continueAfterDeadline` still finishes.

import {
  continueAfterDeadline,
  deadlineAbortOption,
  deadlineSleep,
  enclosingDeadlineExpired,
  enclosingDeadlineRemainingMs,
  enclosingDeadlineSignal,
  ResourceDeadlineStoppedError,
  rethrowIfDeadlineStopped,
  sleepWithinDeadline,
  withEnclosingDeadlineSignal,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

const opts = (timeoutMs: number) => ({
  warnAfterMs: 100,
  timeoutMs,
  onTimeout: () => new Error('deadline fired'),
});

/** A poll loop: one "send" per iteration, then `deadlineSleep(pollMs)`. */
async function pollLoop(sends: number[], pollMs: number, limit = 100): Promise<string> {
  for (let i = 0; i < limit; i++) {
    sends.push(Date.now());
    await deadlineSleep(pollMs);
  }
  return 'done';
}

describe('deadlineSleep (#8837)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is one plain sleep outside any deadline', async () => {
    const sleep = vi.fn(async () => {});
    await deadlineSleep(5_000, sleep);
    expect(sleep.mock.calls).toEqual([[5_000]]);
  });

  it('is one plain sleep inside a deadline with more time left', async () => {
    const sleep = vi.fn(async () => {});
    const outer = withResourceDeadline(() => deadlineSleep(5_000, sleep), opts(60_000));
    await vi.advanceTimersByTimeAsync(0);
    await outer;
    expect(sleep.mock.calls).toEqual([[5_000]]);
  });

  it('stops the loop when the deadline fires during a wait: no further send', async () => {
    const sends: number[] = [];
    let inner!: Promise<string>;
    const outer = withResourceDeadline(() => {
      inner = pollLoop(sends, 10_000);
      return inner;
    }, opts(25_000));
    const settled = Promise.allSettled([outer, inner]);
    await vi.advanceTimersByTimeAsync(600_000);
    await settled;
    await expect(outer).rejects.toThrow('deadline fired');
    // Sends at 0, 10 and 20 s; the wait after 20 s ends at the deadline (25 s)
    // and throws instead of sending a fourth time.
    expect(sends).toHaveLength(3);
    const error = await inner.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ResourceDeadlineStoppedError);
    expect(isMarkedNotGone(error)).toBe(true);
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it('throws at once when the deadline had already fired', async () => {
    const sleep = vi.fn(async (ms: number) => {
      await new Promise((r) => setTimeout(r, ms));
    });
    let late!: Promise<unknown>;
    const outer = withResourceDeadline(async () => {
      await new Promise((r) => setTimeout(r, 2_000));
      late = deadlineSleep(1_000, sleep).then(
        () => 'slept',
        (e: unknown) => e
      );
      return late;
    }, opts(1_000));
    const settled = outer.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    await settled;
    expect(await late).toBeInstanceOf(ResourceDeadlineStoppedError);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('never returns early when the deadline is nearer than the wait', async () => {
    // A sleep that wakes before the deadline timer has run (the same instant)
    // must keep sleeping, not hand control back for an immediate re-send.
    const sleep = vi.fn(async (ms: number) => {
      await new Promise((r) => setTimeout(r, ms));
    });
    let pausedUntil = 0;
    const outer = withResourceDeadline(async () => {
      await deadlineSleep(10_000, sleep);
      pausedUntil = Date.now();
      return 'returned';
    }, opts(4_000));
    const settled = outer.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await settled).toEqual(new Error('deadline fired'));
    // It never returned: it threw once the deadline fired.
    expect(pausedUntil).toBe(0);
  });

  it('sleepWithinDeadline answers false (no re-send) once the deadline fired', async () => {
    let answer: boolean | undefined;
    const outer = withResourceDeadline(async () => {
      answer = await sleepWithinDeadline(10_000);
      return answer;
    }, opts(3_000));
    const settled = outer.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(20_000);
    await settled;
    expect(answer).toBe(false);
  });

  it('a cleanup under continueAfterDeadline finishes after the deadline fired', async () => {
    const sends: number[] = [];
    let cleanup!: Promise<string>;
    const outer = withResourceDeadline(() => {
      cleanup = continueAfterDeadline(() => pollLoop(sends, 10_000, 5));
      return cleanup;
    }, opts(15_000));
    const settled = Promise.allSettled([outer, cleanup]);
    await vi.advanceTimersByTimeAsync(600_000);
    await settled;
    await expect(outer).rejects.toThrow('deadline fired');
    await expect(cleanup).resolves.toBe('done');
    expect(sends).toHaveLength(5);
  });

  it('continueAfterDeadline changes nothing before the deadline fires', async () => {
    let seen: { expired: boolean; remaining: number } | undefined;
    const outer = withResourceDeadline(
      async () =>
        continueAfterDeadline(() => {
          seen = {
            expired: enclosingDeadlineExpired(),
            remaining: enclosingDeadlineRemainingMs(),
          };
        }),
      opts(60_000)
    );
    await vi.advanceTimersByTimeAsync(0);
    await outer;
    expect(seen?.expired).toBe(false);
    expect(seen?.remaining).toBeGreaterThan(59_000);
    expect(seen?.remaining).toBeLessThanOrEqual(60_000);
  });
});

describe('the deadline abort signal for SDK waiters (#8837)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('gives no signal outside a deadline', () => {
    expect(enclosingDeadlineSignal()).toBeUndefined();
    expect(deadlineAbortOption()).toEqual({});
    const own = new AbortController().signal;
    expect(withEnclosingDeadlineSignal(own)).toBe(own);
  });

  it('aborts when the deadline fires, nested deadlines included', async () => {
    let signal: AbortSignal | undefined;
    let nested: AbortSignal | undefined;
    const outer = withResourceDeadline(
      () =>
        withResourceDeadline(async () => {
          signal = enclosingDeadlineSignal();
          nested = deadlineAbortOption().abortSignal;
          await new Promise((r) => setTimeout(r, 60_000));
        }, opts(30_000)),
      opts(5_000)
    );
    const settled = outer.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;
    // The OUTER deadline fired first: the inner operation's signal aborts too.
    expect(signal?.aborted).toBe(true);
    expect(nested?.aborted).toBe(true);
  });

  it('joins a caller signal: either one aborts', async () => {
    const own = new AbortController();
    let joined: AbortSignal | undefined;
    const outer = withResourceDeadline(async () => {
      joined = withEnclosingDeadlineSignal(own.signal);
      await new Promise((r) => setTimeout(r, 1_000));
    }, opts(60_000));
    await vi.advanceTimersByTimeAsync(0);
    own.abort();
    expect(joined?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    await outer;
  });

  it('gives no signal inside continueAfterDeadline', async () => {
    let inside: AbortSignal | undefined = new AbortController().signal;
    const outer = withResourceDeadline(async () => {
      inside = continueAfterDeadline(() => enclosingDeadlineSignal());
    }, opts(60_000));
    await vi.advanceTimersByTimeAsync(0);
    await outer;
    expect(inside).toBeUndefined();
  });

  it('rethrowIfDeadlineStopped rethrows marked not-gone only once the deadline fired', async () => {
    const before = new Error('Waiter aborted');
    expect(() => rethrowIfDeadlineStopped(before)).not.toThrow();
    let thrown: unknown;
    const outer = withResourceDeadline(async () => {
      await new Promise((r) => setTimeout(r, 5_000));
      try {
        rethrowIfDeadlineStopped(Object.assign(new Error('{"state":"ABORTED"}'), { name: 'AbortError' }));
      } catch (e) {
        thrown = e;
      }
    }, opts(1_000));
    const settled = outer.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(6_000);
    await settled;
    expect((thrown as Error).name).toBe('AbortError');
    expect(isMarkedNotGone(thrown)).toBe(true);
  });
});
