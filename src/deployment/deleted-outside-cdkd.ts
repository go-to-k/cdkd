import { DELETED_RESOURCE_REMEDY } from './deleted-resource-remedy.js';
import type { ProviderRegistry } from '../provisioning/provider-registry.js';
import { RESOURCE_NOT_FOUND } from '../types/resource.js';
import { safeMsg } from '../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import type { FailedOperation } from './rollback-executor/types.js';
import type { ResourceState } from '../types/state.js';
import { unsettledPropertiesOf } from '../state/unsettled-properties.js';

export const DELETED_OUTSIDE_READ_TIMEOUT_MS = 30_000;

export interface DeletedOutsideReadDeps {
  providerRegistry: Pick<ProviderRegistry, 'getProviderFor'>;
  withPrinting?: <T>(logicalId: string, read: () => Promise<T>) => Promise<T>;
}

/** Never print the read error: it could echo a resolved secret value. */
export async function failedUpdateResourceIsGone(
  deps: DeletedOutsideReadDeps,
  op: FailedOperation
): Promise<boolean> {
  const record = op.previousState;
  if (op.changeType !== 'UPDATE' || record === undefined) return false;
  if (op.oldDeletedBeforeCreate === true || op.replacementOrphaned !== undefined) return false;
  if (typeof record.physicalId !== 'string' || record.physicalId === '') return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { provider } = deps.providerRegistry.getProviderFor({
      resourceType: record.resourceType,
      provisionedBy: record.provisionedBy,
    });
    if (provider.readCurrentState === undefined) return false;
    const read = provider.readCurrentState.bind(provider);
    const readOnce = (): Promise<unknown> =>
      Promise.resolve().then(() =>
        read(record.physicalId, op.logicalId, record.resourceType, record.properties ?? {})
      );
    const result = await Promise.race([
      deps.withPrinting !== undefined ? deps.withPrinting(op.logicalId, readOnce) : readOnce(),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), DELETED_OUTSIDE_READ_TIMEOUT_MS);
      }),
    ]);
    return result === RESOURCE_NOT_FOUND;
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * An unsettled name left by an earlier deploy is no evidence that this update removed the
 * resource.
 */
export function removedByOwnUpdate(
  op: Pick<FailedOperation, 'ownUpdateMarked' | 'previousState'>,
  record: ResourceState | undefined
): boolean {
  if (op.ownUpdateMarked === true) return true;
  const before = unsettledPropertiesOf(op.previousState);
  return [...unsettledPropertiesOf(record)].some((name) => !before.has(name));
}

export async function partitionDeletedOutsideCdkd(
  deps: DeletedOutsideReadDeps,
  ops: readonly FailedOperation[],
  removedByOwn?: (op: FailedOperation) => boolean
): Promise<{ gone: FailedOperation[]; kept: FailedOperation[] }> {
  const verdicts = await Promise.all(
    ops.map(async (op) =>
      removedByOwn?.(op) === true ? false : failedUpdateResourceIsGone(deps, op)
    )
  );
  return {
    gone: ops.filter((_, i) => verdicts[i]),
    kept: ops.filter((_, i) => !verdicts[i]),
  };
}

export function deletedOutsideCdkdMessage(op: FailedOperation, recordDropped: boolean): string {
  return (
    safeMsg`${op.logicalId} (${op.resourceType}): AWS reports this resource no longer exists ` +
    `(deleted outside cdkd), so its failed update has nothing to revert` +
    (recordDropped
      ? ` and no rollback record is kept for it.`
      : ` and ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'))} drops its record.`) +
    safeMsg` ${DELETED_RESOURCE_REMEDY}`
  );
}

export const DELETED_OUTSIDE_SKIP_CAUSE =
  'AWS reports the resource no longer exists (deleted outside cdkd), so its failed update ' +
  'has nothing to revert; the rollback dropped its record from the journal.';
