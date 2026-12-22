import { AsyncLocalStorage } from 'node:async_hooks';
import type { ResourceOperation } from '../provisioning/slow-cc-operation-timeouts.js';
import {
  enclosingDeadlineRemainingMs,
  type ResourceDeadlineOptions,
  whileEnclosingDeadlinesPaused,
  withResourceDeadline,
} from './resource-deadline.js';

const raiseScope = new AsyncLocalStorage<typeof raiseDefaultDeadline>();

/**
 * Give `operation` a whole `budgetMs` from now under the enclosing row's DEFAULT deadline. Called
 * where an operation enters a route with a longer default: the route is final only once the
 * properties are resolved, and a replacement runs a create and a delete in one row. Counts once
 * per `operation`, so a retry extends nothing, but a CREATE counts again, once, after
 * a DELETE: a delete-first replacement creates only once the old name is free, and a create may be
 * retried after its failed remains are deleted. Never lowers a deadline, and never touches one the
 * user set.
 */
export function raiseDefaultDeadline(
  operation: ResourceOperation,
  resourceType: string,
  budgetMs: number
): void {
  raiseScope.getStore()?.(operation, resourceType, budgetMs);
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
    const entered = new Set<string>();
    let deleting = false;
    const raise: typeof raiseDefaultDeadline = (operation, resourceType, budgetMs) => {
      deleting ||= operation === 'DELETE';
      const phase = `${operation} ${resourceType} ${operation === 'CREATE' && deleting}`;
      if (!isDefault || entered.has(phase)) return;
      entered.add(phase);
      const missingMs = budgetMs - enclosingDeadlineRemainingMs();
      if (missingMs <= 0) return;
      // A pause re-arms the timers from `timeoutMs`, which reads the raised limit.
      void whileEnclosingDeadlinesPaused(async () => {
        limitMs! += missingMs;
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
