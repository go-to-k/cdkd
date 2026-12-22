import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type ResourceDeadlineOptions,
  whileEnclosingDeadlinesPaused,
  withResourceDeadline,
} from './resource-deadline.js';

const raiseScope = new AsyncLocalStorage<(timeoutMs: number) => void>();

/**
 * Raise the enclosing row's DEFAULT deadline to `timeoutMs`, counted from the row's start. Called
 * where an operation enters a route with a longer default: the route is final only once the
 * properties are resolved. Never lowers a deadline, and never touches one the user set.
 */
export function raiseDefaultDeadline(timeoutMs: number): void {
  raiseScope.getStore()?.(timeoutMs);
}

/**
 * `withResourceDeadline` with a deadline that may be raised while it runs (`isDefault`), or only
 * its slow-operation warning when `timeoutMs` is undefined. No deadline scope is entered then, so
 * what the operation runs answers to its own deadlines. `onTimeout` also gets the final limit.
 */
export async function withOptionalResourceDeadline<T>(
  operation: () => Promise<T>,
  opts: Omit<ResourceDeadlineOptions, 'timeoutMs' | 'onTimeout'> & {
    timeoutMs: number | undefined;
    /** The user set no value that covers this operation. */
    isDefault: boolean;
    onTimeout: (elapsedMs: number, timeoutMs: number) => Error;
  }
): Promise<T> {
  const { warnAfterMs, onWarn, onTimeout, isDefault } = opts;
  let limitMs = opts.timeoutMs;
  if (limitMs !== undefined) {
    const raise = (toMs: number): void => {
      if (!isDefault || toMs <= limitMs!) return;
      // A pause re-arms the timers from `timeoutMs`, which reads the raised limit.
      void whileEnclosingDeadlinesPaused(async () => {
        limitMs = toMs;
      });
    };
    return withResourceDeadline(() => raiseScope.run(raise, operation), {
      warnAfterMs,
      get timeoutMs() {
        return limitMs!;
      },
      ...(onWarn && { onWarn }),
      onTimeout: (elapsedMs) => onTimeout(elapsedMs, limitMs!),
    });
  }
  const startedAt = Date.now();
  const warnTimer = setTimeout(() => {
    try {
      onWarn?.(Date.now() - startedAt);
    } catch {
      // Best effort, as in withResourceDeadline.
    }
  }, warnAfterMs);
  try {
    return await operation();
  } finally {
    clearTimeout(warnTimer);
  }
}
