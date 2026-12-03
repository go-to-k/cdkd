import type { CreateContext, ResourceProvider } from '../types/resource.js';
import { withLogMuted } from '../utils/log-mute.js';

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
  withLogMuted(() => refuse.call(provider, logicalId, resourceType, properties, context));
}
