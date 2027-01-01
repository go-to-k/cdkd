import { onRecordedCopy } from '../../../deployment/rollback-executor/replay-revert.js';
import { restoredOnUpdatedId } from '../../../deployment/rollback-executor/replay-retry.js';
import { replacedOldResource } from '../../../deployment/deleted-outside-cdkd.js';
import {
  identifierAfterUpdateWith,
  snapshotIdentifierFields,
} from '../../../provisioning/cloud-control/moved-identifier.js';
import { crossRunIdentities } from '../../../deployment/rollback-executor/recreated-copy-vouch.js';
import { movedIdLeftForCleanup } from '../../../deployment/rollback-executor/plan/classify.js';
import {
  recordUnderIdIsNotOwn,
  withPreviousPolicies,
  type RollbackPlanItem,
  type FailedOpPlanItem,
  type FailedOperation,
  type CompletedOperation,
} from '../../../deployment/rollback-executor.js';
import type { ResourceState } from '../../../types/state.js';
import { seedsDeleteFirstGuard } from '../../../deployment/rollback-executor/plan.js';
import { recreatedUnderOwnId } from '../../../deployment/rollback-executor/recreate-stamp.js';
import type { RestoredRecords, RollbackJournalSegment } from '../../../types/rollback-journal.js';
import { revertMayMoveRevision } from '../../../deployment/rollback-executor/revision-readers.js';
import { isCustomResourceType } from '../../../deployment/export-change-guard.js';
import { plannedFinalSnapshotRefused } from '../../../provisioning/final-snapshot.js';

/**
 * Must use the same predicate and route as snapshotNote, or the plan label and previewed state
 * disagree.
 */
export function planItemWillBeRefused(
  resourceType: string,
  effectiveProvisionedBy: 'sdk' | 'cc-api' | undefined,
  skipFinalSnapshot: boolean,
  properties?: Record<string, unknown>
): boolean {
  return plannedFinalSnapshotRefused(
    resourceType,
    effectiveProvisionedBy,
    skipFinalSnapshot,
    properties
  );
}

/** The record `replayRevert` leaves: on the record's own copy when it is not the op's (#9445). */
function revertedPreviewRecord(
  op: CompletedOperation,
  previous: ResourceState,
  current: ResourceState | undefined
): ResourceState {
  if (current === undefined) return previous;
  if (movedIdLeftForCleanup(op)) return { ...previous, physicalId: current.physicalId };
  const otherCopy = typeof op.physicalId === 'string' && current.physicalId !== op.physicalId;
  return otherCopy || crossRunIdentities(op.logicalId, current.physicalId) !== undefined
    ? onRecordedCopy(previous, current, undefined)
    : previous;
}

export function applyPlanToPreview(
  plan: RollbackPlanItem[],
  previewState: Record<string, ResourceState>,
  skipFinalSnapshot: boolean
): void {
  for (const item of plan) {
    const { op, action } = item;
    switch (action) {
      case 'delete-with-final-snapshot':
        // A refused Snapshot delete must keep the record: older segments' items are classified and
        // routed against it.
        if (
          planItemWillBeRefused(
            op.resourceType,
            item.effectiveProvisionedBy,
            skipFinalSnapshot,
            op.properties
          )
        ) {
          break;
        }
        if (op.changeType === 'CREATE') delete previewState[op.logicalId];
        break;
      case 'delete':
      case 'orphan-retain':
      case 'orphan-flag':
        if (op.changeType === 'CREATE') delete previewState[op.logicalId];
        break;
      case 'revert':
        if (op.previousState) {
          previewState[op.logicalId] = revertedPreviewRecord(
            op,
            op.previousState,
            previewState[op.logicalId]
          );
        }
        break;
      case 'reverse-replacement':
      case 'reverse-replacement-readopt':
        if (op.previousState) previewState[op.logicalId] = op.previousState;
        break;
      case 'restore-policies': {
        const current = previewState[op.logicalId];
        if (op.previousState && current) {
          previewState[op.logicalId] = withPreviousPolicies(current, op.previousState);
        }
        break;
      }
      default:
        break;
    }
  }
}

/** The run's revert moves a Cloud Control identifier the restored fields change, as its update does. */
function revertedFailedRecord(
  op: FailedOperation,
  prev: ResourceState,
  current: ResourceState
): ResourceState {
  const restored = restoredOnUpdatedId(prev, current);
  if (restored.provisionedBy !== 'cc-api') return restored;
  const after = identifierAfterUpdateWith(
    {
      resourceType: restored.resourceType,
      physicalId: current.physicalId,
      previous:
        (replacedOldResource(op) ? undefined : op.attemptedProperties) ?? current.properties ?? {},
      desired: prev.properties ?? {},
    },
    snapshotIdentifierFields(restored.resourceType)
  );
  return after?.kind === 'moved' ? { ...restored, physicalId: after.id } : restored;
}

export function applyFailedPlanToPreview(
  plan: FailedOpPlanItem[],
  previewState: Record<string, ResourceState>,
  skipFinalSnapshot: boolean
): void {
  for (const item of plan) {
    const { op, action } = item;
    switch (action) {
      case 'delete-failed-create-with-final-snapshot':
        if (
          planItemWillBeRefused(
            op.resourceType,
            item.effectiveProvisionedBy,
            skipFinalSnapshot,
            op.attemptedProperties
          )
        ) {
          break;
        }
        if (!recordUnderIdIsNotOwn(op, previewState)) delete previewState[op.logicalId];
        break;
      case 'delete-failed-create':
      // A replacement orphan must not drop the record under its id: that is the replaced resource.
      case 'orphan-failed-create-retain':
        if (!recordUnderIdIsNotOwn(op, previewState)) delete previewState[op.logicalId];
        break;
      case 'revert-failed-update':
        if (op.previousState) {
          const current = previewState[op.logicalId];
          previewState[op.logicalId] =
            current === undefined
              ? op.previousState
              : revertedFailedRecord(op, op.previousState, current);
        }
        break;
      default:
        break;
    }
  }
}

/** An item the run counts as a failure, which keeps its segment journaled. */
export function plannedFailure(
  item: RollbackPlanItem | FailedOpPlanItem,
  skipFinalSnapshot: boolean,
  properties: Record<string, unknown> | undefined
): boolean {
  return (
    item.action.startsWith('refuse-') ||
    ((item.action === 'delete-with-final-snapshot' ||
      item.action === 'delete-failed-create-with-final-snapshot') &&
      planItemWillBeRefused(
        item.op.resourceType,
        item.effectiveProvisionedBy,
        skipFinalSnapshot,
        properties
      ))
  );
}

/** The run's revert may settle what the plan still shows as unsettled, and then prove it. */
export const mayYetSettle = (
  view: Readonly<Record<string, ResourceState>>,
  id: string,
  /** The failed updates the run reverts first, which then void no proof. */
  reverted: Iterable<string>
): boolean =>
  [...reverted].includes(id) ||
  (Object.hasOwn(view, id) && (view[id]!.unsettledProperties ?? []).length > 0);

/**
 * The proven ids whose record the run may write again: a planned segment moves one it depends on to
 * another copy or revision, or its own handler may answer another id. Known only once that ran.
 */
export function proofsInDoubt(
  proofs: RestoredRecords,
  planned: readonly RollbackJournalSegment[],
  view: Readonly<Record<string, ResourceState>>
): ReadonlySet<string> {
  const reverted = planned
    .flatMap((segment) => segment.operations)
    .filter((op) => op.previousState);
  const handled = new Set(
    reverted.filter((op) => isCustomResourceType(op.resourceType)).map((op) => op.logicalId)
  );
  const moved = new Set([
    ...handled,
    ...reverted
      .filter((op) => op.previousState!.physicalId !== op.physicalId || revertMayMoveRevision(op))
      .map((op) => op.logicalId),
    ...planned
      .flatMap((segment) => segment.failedOperations ?? [])
      .filter(
        (op) =>
          op.replacementAttempt !== undefined ||
          (seedsDeleteFirstGuard(op) &&
            !(Object.hasOwn(view, op.logicalId) && recreatedUnderOwnId(op, view[op.logicalId]!)))
      )
      .map((op) => op.logicalId),
  ]);
  return new Set(
    Object.keys(proofs).filter(
      (id) =>
        handled.has(id) ||
        (Object.hasOwn(view, id) ? (view[id]!.dependencies ?? []) : []).some((on) => moved.has(on))
    )
  );
}
