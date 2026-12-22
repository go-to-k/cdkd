import { type ResourceDeadlineOptions, withResourceDeadline } from './resource-deadline.js';

/**
 * `withResourceDeadline`, or only its slow-operation warning when `timeoutMs` is undefined. No
 * deadline scope is entered then, so what the operation runs answers to its own deadlines.
 */
export async function withOptionalResourceDeadline<T>(
  operation: () => Promise<T>,
  opts: Omit<ResourceDeadlineOptions, 'timeoutMs'> & { timeoutMs: number | undefined }
): Promise<T> {
  const { timeoutMs, warnAfterMs, onWarn } = opts;
  if (timeoutMs !== undefined) return withResourceDeadline(operation, { ...opts, timeoutMs });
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
