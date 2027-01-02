import type { ResourceState } from '../../../types/state.js';
import type { CompletedOperation } from '../types.js';
import type { NewCopyReaders } from '../replay-scope.js';
import { canRecordSuperseded } from '../../superseded-resources.js';
import { rollbackRetainsNewResource } from '../messages.js';
import type { DeleteFirstBlocker } from './delete-first.js';
import { isReplacementOp } from './classify.js';

/**
 * What a replay does with a copy its readers still use. The run and the plan both decide through
 * these, so the plan shows what the run does (#9446).
 */
export type NewCopyVerdict =
  | { readonly kind: 'proceed'; readonly keptListed: boolean }
  | { readonly kind: 'held' | 'in-use'; readonly holders: readonly string[] };

/**
 * The old copies a replay's reversals take back. Not when the old id is also the new copy's (an
 * in-place update's id the rollback moves off, a delete-first or same-id re-create): a row on that
 * id may carry the newer record.
 */
export function restoredRecordsOf(
  operations: readonly CompletedOperation[]
): Map<string, ResourceState> {
  return new Map(
    operations.flatMap((op) =>
      isReplacementOp(op) &&
      op.oldDeletedBeforeCreate !== true &&
      op.previousState !== undefined &&
      (op.previousState.physicalId !== op.physicalId ||
        (op.previousState.resourceType ?? op.resourceType) !== op.resourceType)
        ? [[op.logicalId, op.previousState] as const]
        : []
    )
  );
}

/**
 * A reversal deletes the new copy first unless it is retained or blocked; a new key a started
 * reader may hold then goes create-first, kept beside the re-created old one.
 */
export function reversalOrder(
  op: CompletedOperation,
  current: ResourceState,
  readers: NewCopyReaders | undefined,
  blocker: DeleteFirstBlocker | undefined
): { deletedFirst: boolean; keepsHeldNewKey: boolean } {
  const deleteFirst =
    op.oldDeletedBeforeCreate === true &&
    !rollbackRetainsNewResource(current) &&
    blocker === undefined;
  const keepsHeldNewKey =
    deleteFirst &&
    (readers?.settledStarted?.length ?? 0) > 0 &&
    readers?.recordSuperseded !== undefined &&
    canRecordSuperseded(current, {});
  return { deletedFirst: deleteFirst && !keepsHeldNewKey, keepsHeldNewKey };
}

/** A reversal's delete of the new copy (replay-scope.ts `refuseRemovingOrphanReadersCopy`). */
export function reversalVerdict(
  readers: NewCopyReaders | undefined,
  current: ResourceState,
  deletedFirst: boolean,
  /** Readers whose revert AWS refused for good, still naming this copy (the run's alone). */
  lost: readonly string[] = []
): NewCopyVerdict {
  // A retained new copy stays untracked instead (replay-reverse-replacement.ts).
  if (readers === undefined || rollbackRetainsNewResource(current)) {
    return { kind: 'proceed', keptListed: false };
  }
  const keepable = readers.recordSuperseded !== undefined && canRecordSuperseded(current, {});
  // Not a dependent still to run: it needs this op's old copy first.
  const holders = [
    ...new Set([
      ...(readers.settledOrphaned ?? []),
      ...(readers.settledStarted ?? []),
      ...(readers.settledHeldKeys ?? []),
      ...(readers.settledListed ?? []),
      ...(readers.settledKept ?? []),
      ...(readers.settledLeftLive ?? []),
      ...(readers.settledAttempting ?? []),
      ...(readers.failedCopies ?? []),
      ...lost,
    ]),
  ].sort();
  if (!deletedFirst && keepable) return { kind: 'proceed', keptListed: holders.length > 0 };
  if (holders.length === 0) return { kind: 'proceed', keptListed: false };
  // A listed or kept copy stays on every re-run of the rollback: refusing again would never end.
  const lasting = new Set([
    ...(readers.settledListed ?? []),
    ...(readers.settledKept ?? []),
    ...(readers.settledLeftLive ?? []),
    ...(readers.settledAttempting ?? []),
    ...lost,
  ]);
  const transient = new Set([
    ...(readers.settledOrphaned ?? []),
    ...(readers.settledStarted ?? []),
    ...(readers.settledHeldKeys ?? []),
    ...(readers.failedCopies ?? []),
    ...(readers.settledListedQueued ?? []),
  ]);
  return holders.every((id) => lasting.has(id) && !transient.has(id))
    ? { kind: 'held', holders }
    : { kind: 'in-use', holders };
}

/** A re-adopting reversal's delete of the new copy (replay-revert.ts `replayReadopt`). */
export function readoptVerdict(
  readers: NewCopyReaders | undefined,
  current: ResourceState
): NewCopyVerdict {
  // A retained new copy is left untracked; the run asks its readers nothing.
  if (rollbackRetainsNewResource(current)) return { kind: 'proceed', keptListed: false };
  const settled = readers?.settled ?? [];
  const keepListed =
    readers !== undefined &&
    readers.blocking.length === 0 &&
    settled.length > 0 &&
    readers.recordSuperseded !== undefined &&
    canRecordSuperseded(current, {});
  const holders =
    readers === undefined
      ? []
      : [...new Set([...readers.blocking, ...(keepListed ? [] : settled)])];
  return holders.length > 0
    ? { kind: 'in-use', holders }
    : { kind: 'proceed', keptListed: keepListed };
}

/** A rolled-back CREATE's delete (replay-orphan-delete.ts): a settled reader keeps it. */
export function createdDeleteVerdict(readers: NewCopyReaders | undefined): NewCopyVerdict {
  if ((readers?.blocking.length ?? 0) > 0) return { kind: 'in-use', holders: readers!.blocking };
  const settled = readers?.settled ?? [];
  return settled.length > 0
    ? { kind: 'held', holders: settled }
    : { kind: 'proceed', keptListed: false };
}
