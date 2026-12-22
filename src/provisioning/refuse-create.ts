import type {
  CreateContext,
  RefuseCreateAfterReadsContext,
  ResourceProvider,
} from '../types/resource.js';
import { withLogMuted } from '../utils/log-mute.js';
import { CdkdError } from '../utils/error-handler.js';

/** Logs are muted because `create()` runs the same pre-flight again and prints them. */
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
  // An async hook would reject only after the delete went ahead, so refuse the provider.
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
 * Retry reads as the create would, before the delete; mute only the hook's lines, as `create()`
 * repeats them.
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

export interface ReplacedCopy {
  physicalId: string;
  resourceType: string;
  properties: Record<string, unknown> | undefined;
}

/**
 * `resourceType` is the old copy's own type: across a Type change its properties have the old
 * type's shape.
 */
export function replacedCopy(
  record: { physicalId: string; properties?: Record<string, unknown> | undefined },
  resourceType: string
): ReplacedCopy {
  return { physicalId: record.physicalId, resourceType, properties: record.properties };
}
