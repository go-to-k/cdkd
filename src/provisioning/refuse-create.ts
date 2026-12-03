import type { CreateContext, ResourceProvider } from '../types/resource.js';
import { withLogMuted } from '../utils/log-mute.js';
import { CdkdError } from '../utils/error-handler.js';

/**
 * Run the replacement provider's `refuseCreate` (go-to-k/cdkd#7619,
 * go-to-k/cdkd#7627) before a destroy-then-create path deletes anything, so a
 * template `create()` would refuse before its first AWS call leaves the old
 * resource in place. Its log lines are muted: the same pre-flight runs again
 * inside `create()`, which prints them once. A provider without the hook is
 * refused by `create()` itself, after the delete.
 */
export function refuseCreateBeforeDelete(
  provider: Pick<ResourceProvider, 'refuseCreate'>,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): void {
  const refuse = provider.refuseCreate;
  if (refuse === undefined) return;
  const result: unknown = withLogMuted(() =>
    refuse.call(provider, logicalId, resourceType, properties, context)
  );
  // An async hook would refuse as an unhandled rejection after the delete
  // went ahead, and keep running muted: refuse the provider instead.
  if (typeof (result as { then?: unknown } | undefined)?.then === 'function') {
    // Its own rejection would otherwise end the process unmasked.
    void Promise.resolve(result).catch(() => undefined);
    throw new CdkdError(
      `${resourceType} ${logicalId}: the provider's refuseCreate returned a promise; it must ` +
        'be synchronous, so nothing was deleted (an internal cdkd error)',
      'REFUSE_CREATE_ASYNC'
    );
  }
}
