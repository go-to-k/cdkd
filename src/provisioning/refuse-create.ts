import type {
  CreateContext,
  RefuseCreateAfterReadsContext,
  ResourceProvider,
} from '../types/resource.js';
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

/**
 * Await the replacement provider's `refuseCreateAfterReads`
 * (go-to-k/cdkd#7632) before a destroy-then-create path deletes anything: the
 * refusals `create()` makes after an AWS read (another owner holding a
 * principal or a name, a region-dependent shape) leave the old resource in
 * place too. Called right after {@link refuseCreateBeforeDelete}, in the same
 * scopes. Muted for the awaited chain alone: `create()` repeats the reads and
 * prints their lines once. `replaced` is the copy the arm deletes next, which
 * the hook's ownership checks treat as this stack's own. A provider without
 * the hook is refused by `create()` itself, after the delete.
 *
 * `retry` is the arm's own inner retry around its `create()` (the engine's
 * `withRetry`, the replay's inner loop): a throttle or a 5xx on one of the
 * hook's reads is retried as the create's would be, still before the delete.
 * Its lines print; only the hook's own are muted. A read failure that
 * outlasts it fails the replacement before the delete (the old copy is kept,
 * and a re-run retries).
 */
export async function refuseCreateAfterReadsBeforeDelete(
  provider: Pick<ResourceProvider, 'refuseCreateAfterReads'>,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context: CreateContext | undefined,
  replaced: { physicalId: string; properties: Record<string, unknown> | undefined },
  retry: (operation: () => Promise<void>) => Promise<void>
): Promise<void> {
  const refuse = provider.refuseCreateAfterReads;
  if (refuse === undefined) return;
  const hookContext: RefuseCreateAfterReadsContext = {
    ...context,
    replacedPhysicalId: replaced.physicalId,
    ...(replaced.properties !== undefined && { replacedProperties: replaced.properties }),
  };
  await retry(() =>
    withLogMuted(() => refuse.call(provider, logicalId, resourceType, properties, hookContext))
  );
}

/**
 * The copy a replacement arm deletes next, as {@link refuseCreateAfterReadsBeforeDelete}
 * takes it: its properties only when it is of the replacement's own type (a
 * type change leaves nothing the new create's ownership checks could match).
 */
export function replacedCopy(
  record: { physicalId: string; properties?: Record<string, unknown> | undefined },
  sameType: boolean
): { physicalId: string; properties: Record<string, unknown> | undefined } {
  return { physicalId: record.physicalId, properties: sameType ? record.properties : undefined };
}
