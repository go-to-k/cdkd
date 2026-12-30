import {
  recordUnderIdIsNotOwn,
  withPreviousPolicies,
  type RollbackPlanItem,
  type FailedOpPlanItem,
} from '../../../deployment/rollback-executor.js';
import type { ResourceState } from '../../../types/state.js';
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
        if (op.previousState) previewState[op.logicalId] = op.previousState;
        break;
      default:
        break;
    }
  }
}
