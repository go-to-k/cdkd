/**
 * Retry only throttles, within a bounded budget: refusing on a brief throttle fails a good deploy.
 * Every other error rethrows at once.
 */
import { withRetry } from './retry.js';
import { isMarkedNonRetryable, isThrottlingError } from './retryable-errors/marks.js';
import { startInterruptWatch } from '../provisioning/interrupt-watch.js';
import { getLogger } from '../utils/logger.js';

export const GUARD_READ_MAX_THROTTLE_RETRIES = 4;

export const guardReadRetryDelays: { sleep?: (ms: number) => Promise<void> } = {};

export function rethrowIfThrottled(error: unknown): void {
  if (isThrottlingError(error)) throw error;
}

/** Never unref the timer: the caller awaits it, and Node ends a command whose loop drains. */
export function backoffSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
  });
}

export async function withGuardReadRetry<T>(
  read: () => Promise<T>,
  label: string,
  options: {
    signal?: AbortSignal;
    /** Suppresses the retry log, for reads whose error text could echo a NoEcho value. */
    silent?: boolean;
  } = {}
): Promise<T> {
  const { signal } = options;
  const watch = startInterruptWatch(`guard read ${label}`);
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

export type BoundedReadRetry = <T>(read: () => Promise<T>, label: string) => Promise<T>;

/**
 * For reads made one after another: once `limit` in a row stay throttled, the next ones are sent
 * once each until one answers, or every resource would wait out the whole backoff.
 */
export function boundedReadRetry(limit: number): BoundedReadRetry {
  let throttledInARow = 0;
  return async (read, label) => {
    try {
      const answer =
        throttledInARow < limit
          ? await withGuardReadRetry(read, label, { silent: true })
          : await read();
      throttledInARow = 0;
      return answer;
    } catch (error) {
      // A marked error is an answer kept from another read, whose throttle says nothing of this one.
      const throttled = isThrottlingError(error) && !isMarkedNonRetryable(error);
      throttledInARow = throttled ? throttledInARow + 1 : 0;
      throw error;
    }
  };
}
