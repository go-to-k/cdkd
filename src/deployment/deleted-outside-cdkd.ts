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
    return await readSaysGone(() =>
      deps.withPrinting !== undefined ? deps.withPrinting(op.logicalId, readOnce) : readOnce()
    );
  } catch {
    return false;
  }
}

/** Bounded; a read that fails or does not answer in time is no evidence. */
export async function readSaysGone(read: () => Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      read(),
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
  op: Pick<
    FailedOperation,
    'ownUpdateMarked' | 'previousState' | 'replacementAttempt' | 'updatedViaSdk'
  >,
  record: ResourceState | undefined
): boolean {
  if (op.replacementAttempt === 'old-delete-sent') return true;
  if (op.updatedViaSdk === true) return false;
  if (op.ownUpdateMarked === true) return true;
  const before = unsettledPropertiesOf(op.previousState);
  return [...unsettledPropertiesOf(record)].some((name) => !before.has(name));
}

/** For a live resource whose delete was sent and is not proven to have changed nothing. */
function unprovenOldDeleteMessage(): string {
  return (
    `the replacement tried to delete this resource, and cdkd cannot prove that the attempt ` +
    `changed nothing. AWS did not report the resource as gone, but it may have lost settings or ` +
    `may still be deleting, so cdkd does not report it as reverted. Compare it with ` +
    `${proseQuoted(cdkdRemedy('cdkd drift'))}, put back what is missing with ` +
    `${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))}, and then run ` +
    `${proseQuoted(cdkdRemedy('cdkd deploy'))}. If AWS deletes it, run this rollback again: it ` +
    `creates the resource again when cdkd can read that it is gone.`
  );
}

/**
 * Whether the attempted properties went to a replacement copy only. A force-quit can journal the
 * new copy's id: that copy did get them.
 */
export function replacedOldResource(
  op: Pick<FailedOperation, 'replacementAttempt' | 'physicalId' | 'previousState'>
): boolean {
  return op.replacementAttempt !== undefined && op.physicalId === op.previousState?.physicalId;
}

/** The old copy still holds every earlier value, so none counts as moved. */
export function withNothingAttempted(op: FailedOperation): FailedOperation {
  return { ...op, attemptedProperties: undefined, secretMoves: {} };
}

export async function assertOldResourceIntact(
  deps: DeletedOutsideReadDeps,
  op: FailedOperation,
  current: ResourceState,
  fromRecord: boolean
): Promise<void> {
  // A later segment may have moved the record to another copy: the old id says nothing of it.
  if (current.physicalId !== op.physicalId) return;
  if (await failedUpdateResourceIsGone(deps, op)) {
    throw new Error('AWS reports that the resource being replaced no longer exists.');
  }
  if (!fromRecord && op.replacementAttempt === 'old-delete-sent') {
    throw new Error(unprovenOldDeleteMessage());
  }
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
