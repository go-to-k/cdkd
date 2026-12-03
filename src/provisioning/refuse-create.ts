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
  replaced: ReplacedCopy,
  retry: (operation: () => Promise<void>) => Promise<void>
): Promise<void> {
  const refuse = provider.refuseCreateAfterReads;
  if (refuse === undefined) return;
  const hookContext: RefuseCreateAfterReadsContext = {
    ...context,
    replacedPhysicalId: replaced.physicalId,
    replacedResourceType: replaced.resourceType,
    ...(replaced.properties !== undefined && { replacedProperties: replaced.properties }),
  };
  await retry(() =>
    withLogMuted(() => refuse.call(provider, logicalId, resourceType, properties, hookContext))
  );
}

/** The copy a replacement arm deletes next, as {@link refuseCreateAfterReadsBeforeDelete} takes it. */
export interface ReplacedCopy {
  physicalId: string;
  /** Its own type, which a Type change makes differ from the replacement's. */
  resourceType: string;
  /** Its recorded properties, in `resourceType`'s shape. */
  properties: Record<string, unknown> | undefined;
}

/**
 * The copy a replacement arm deletes next, typed: across a Type change its
 * properties are the OLD type's, which a hook reads by `resourceType` (an
 * IAM inline policy moving between `AWS::IAM::RolePolicy` and
 * `AWS::IAM::Policy` still holds the same name on the same role).
 */
export function replacedCopy(
  record: { physicalId: string; properties?: Record<string, unknown> | undefined },
  resourceType: string
): ReplacedCopy {
  return { physicalId: record.physicalId, resourceType, properties: record.properties };
}
