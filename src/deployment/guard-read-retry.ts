/**
 * go-to-k/cdkd#7269 (a recurrence of #2566): the ONE throttle retry every
 * AWS read a pre-flight guard bases a verdict on goes through.
 *
 * A guard that cannot tell refuses (the generated-name guard's `failed`, a
 * restore source that could not be verified, a rollback survivor whose holder
 * was not read), and that is right for "cannot tell". A THROTTLE is not
 * "cannot tell" but "ask again": refusing on it fails a deploy the AWS CDK CLI
 * / CloudFormation completes, whenever other work in the account (CI,
 * `deploy --all`, a monitoring tool) shares the API's rate. So the read is
 * retried on a throttle and on nothing else, the `describe-type.ts` / #2566
 * shape:
 *
 * - THROTTLE-ONLY (`isThrottlingError`: a throttling error name or a 429 /
 *   503). Every other error is an answer (access denied, not found) or one a
 *   second identical call will not change, and is rethrown at once, so a
 *   guard's verdict for it is unchanged.
 * - BOUNDED: {@link GUARD_READ_MAX_THROTTLE_RETRIES} retries at the default
 *   backoff (1s -> 2s -> 4s -> 8s, at most ~15s of sleep).
 * - NO CALL when nothing is throttled: the first attempt is the read itself.
 * - Ctrl-C ABORTS the backoff: the shared interrupt watch is threaded, so an
 *   interrupt during a sleep throws `InterruptedWaitError`, which every guard
 *   already reads as a failed read.
 * - A caller racing the read against its own deadline passes `signal`: once it
 *   aborts, no further attempt is made and the backoff sleep ends, so a read
 *   the caller stopped waiting for does not keep retrying behind it. A read
 *   wrapped inside the provider (S3's `GetBucketLocation` / `ListBuckets`) sees
 *   no caller signal: it stays bounded by the schedule and runs on after the
 *   caller's deadline on unref'd timers, while the caller keeps the deadline's
 *   verdict.
 * - The error is `withRetry`'s: a non-throttle 5xx or socket failure carries
 *   its auxiliary / replay-may-collide marks (#3972 / #3978), which only the
 *   name-collision classifiers read and no guard does.
 *
 * The retry's per-attempt line goes to the debug logger under `label` only
 * (pass a logical id or a type, never a physical id: it can be
 * secret-derived), followed by the throttle's own message.
 */
import { withRetry } from './retry.js';
import { isThrottlingError } from './retryable-errors/marks.js';
import { startInterruptWatch } from '../provisioning/interrupt-watch.js';
import { getLogger } from '../utils/logger.js';

/** Retries after the first attempt, throttle-shaped failures only. */
export const GUARD_READ_MAX_THROTTLE_RETRIES = 4;

/**
 * Test seam: overriding `sleep` lets unit tests drive the backoff schedule
 * without real waits (mirrors `describeTypeRetryDelays`).
 */
export const guardReadRetryDelays: { sleep?: (ms: number) => Promise<void> } = {};

/**
 * For a provider read that answers its own failure with a value (an
 * `unsettledInTransition` hook answering every name): a throttle is thrown
 * instead, so the caller's {@link withGuardReadRetry} can ask again. Every
 * other failure keeps the provider's answer.
 */
export function rethrowIfThrottled(error: unknown): void {
  if (isThrottlingError(error)) throw error;
}

/** An unref'd sleep ended early by `signal`: never holds the process open. */
export function backoffSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener('abort', done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
  });
}

/**
 * Run the guard read `read`, retrying a throttle (and only a throttle) with a
 * bounded backoff. Resolves or rejects as `read` does otherwise.
 */
export async function withGuardReadRetry<T>(
  read: () => Promise<T>,
  label: string,
  options: {
    signal?: AbortSignal;
    /**
     * No retry line at all: for a read whose error text must never print (a
     * NoEcho readback, whose failure could echo the value).
     */
    silent?: boolean;
  } = {}
): Promise<T> {
  const { signal } = options;
  const watch = startInterruptWatch(`guard read ${label}`);
  // A backoff the signal cut short sends no further read: the last failure
  // is rethrown instead, which `isRetryable` then declines.
  let lastFailure: { error: unknown } | undefined;
  const attempt = async (): Promise<T> => {
    if (signal?.aborted === true && lastFailure !== undefined) throw lastFailure.error;
    try {
      return await read();
    } catch (error) {
      lastFailure = { error };
      throw error;
    }
  };
  try {
    return await withRetry(attempt, label, {
      stopAtResourceDeadline: true,
      maxRetries: GUARD_READ_MAX_THROTTLE_RETRIES,
      // `(classificationText, error)` — the ERROR is the second argument.
      isRetryable: (_message, error) => signal?.aborted !== true && isThrottlingError(error),
      ...(options.silent !== true && { logger: getLogger().child('guard-read') }),
      isInterrupted: watch.isInterrupted,
      onInterrupted: watch.onInterrupted,
      sleep: guardReadRetryDelays.sleep ?? ((ms: number) => backoffSleep(ms, signal)),
    });
  } finally {
    watch.dispose();
  }
}
