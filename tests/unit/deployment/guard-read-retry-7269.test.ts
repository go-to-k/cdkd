/**
 * go-to-k/cdkd#7269: `withGuardReadRetry`, the one throttle retry of every
 * AWS read a pre-flight guard bases a verdict on. Throttle-only, bounded, no
 * extra call when nothing is throttled, cut short by the caller's deadline
 * and by Ctrl-C. Each guard's own wiring is pinned in
 * `guard-read-throttle-invariant-7269.test.ts`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  GUARD_READ_MAX_THROTTLE_RETRIES,
  guardReadRetryDelays,
  withGuardReadRetry,
} from '../../../src/deployment/guard-read-retry.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  isInterruptedWaitError,
} from '../../../src/provisioning/interrupt-watch.js';

const throttle = (): Error =>
  Object.assign(new Error('Rate exceeded'), {
    name: 'ThrottlingException',
    $metadata: { httpStatusCode: 400 },
  });

describe('withGuardReadRetry (#7269)', () => {
  let slept: number[];
  beforeEach(() => {
    slept = [];
    guardReadRetryDelays.sleep = async (ms) => {
      slept.push(ms);
    };
  });
  afterEach(() => {
    delete guardReadRetryDelays.sleep;
  });

  it('makes exactly one call when nothing is throttled', async () => {
    const read = vi.fn(async () => 'answer');
    await expect(withGuardReadRetry(read, 'A')).resolves.toBe('answer');
    expect(read).toHaveBeenCalledTimes(1);
    expect(slept).toEqual([]);
  });

  it('retries a throttle on the describe-type schedule, then gives up with the throttle', async () => {
    const error = throttle();
    const read = vi.fn(async () => {
      throw error;
    });
    await expect(withGuardReadRetry(read, 'A')).rejects.toBe(error);
    expect(read).toHaveBeenCalledTimes(GUARD_READ_MAX_THROTTLE_RETRIES + 1);
    // 1s -> 2s -> 4s -> 8s, in withRetry's 1s steps.
    expect(slept.reduce((a, b) => a + b, 0)).toBe(15_000);
  });

  it.each([
    ['a 429', Object.assign(new Error('Too Many Requests'), { $metadata: { httpStatusCode: 429 } })],
    ['S3 SlowDown', Object.assign(new Error('slow down'), { name: 'SlowDown', $metadata: { httpStatusCode: 503 } })],
  ])('retries %s', async (_label, error) => {
    const read = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce('answer');
    await expect(withGuardReadRetry(read, 'A')).resolves.toBe('answer');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['access denied', Object.assign(new Error('denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } })],
    ['not found', Object.assign(new Error('nope'), { name: 'ResourceNotFoundException', $metadata: { httpStatusCode: 400 } })],
    ['a 500', Object.assign(new Error('internal'), { name: 'InternalFailure', $metadata: { httpStatusCode: 500 } })],
    ['a network error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
    ['a "Rate exceeded" message under a generic name', new Error('Rate exceeded')],
  ])('rethrows %s at once, with no retry', async (_label, error) => {
    const read = vi.fn(async () => {
      throw error;
    });
    await expect(withGuardReadRetry(read, 'A')).rejects.toBe(error);
    expect(read).toHaveBeenCalledTimes(1);
    expect(slept).toEqual([]);
  });

  it('makes no further attempt once the caller stopped waiting (signal aborted)', async () => {
    const done = new AbortController();
    const read = vi.fn(async () => {
      done.abort();
      throw throttle();
    });
    await expect(withGuardReadRetry(read, 'A', { signal: done.signal })).rejects.toMatchObject({
      name: 'ThrottlingException',
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('the default backoff sleep ends at once when the signal aborts', async () => {
    delete guardReadRetryDelays.sleep;
    const done = new AbortController();
    const read = vi.fn(async () => {
      throw throttle();
    });
    const started = Date.now();
    const pending = withGuardReadRetry(read, 'A', { signal: done.signal });
    setTimeout(() => done.abort(), 20);
    await expect(pending).rejects.toMatchObject({ name: 'ThrottlingException' });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  describe('Ctrl-C', () => {
    let baseline: readonly unknown[] = [];
    beforeEach(() => {
      disarmInterruptWatchForTests();
      interruptWatchTestSeam.commandOwnsInterrupts = () => true;
      interruptWatchTestSeam.forceQuit = () => undefined;
      baseline = process.listeners('SIGINT');
    });
    afterEach(() => {
      disarmInterruptWatchForTests();
      delete interruptWatchTestSeam.commandOwnsInterrupts;
      delete interruptWatchTestSeam.forceQuit;
    });

    it('aborts the throttle backoff with the interrupt error', async () => {
      const read = vi.fn(async () => {
        // The Ctrl-C lands while the read is in flight.
        for (const listener of process.listeners('SIGINT').filter((l) => !baseline.includes(l))) {
          (listener as unknown as () => void)();
        }
        throw throttle();
      });
      const error = await withGuardReadRetry(read, 'A').catch((e: unknown) => e);
      expect(isInterruptedWaitError(error)).toBe(true);
      expect(read).toHaveBeenCalledTimes(1);
    });
  });
});
