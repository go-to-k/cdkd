import type { RollbackJournalSegment } from '../types/rollback-journal.js';
import { splitImportedOps } from '../types/rollback-journal.js';
import type { ResourceState } from '../types/state.js';
import { displayStackName, safeMsg } from '../utils/display-safe.js';
import { pasteableCommand } from '../utils/pasteable-command.js';
import { NESTED_PENDING_PARENT_REASON } from './nested-child-journal.js';
import { revertFailedHasNothingToDo } from './deploy-engine/rollback/applied-nothing.js';
import { failedOpsAfterCompleted, seedsDeleteFirstGuard } from './rollback-executor/plan.js';
import {
  attemptUsesCompletedCreate,
  readsRegeneratingSecret,
} from './rollback-executor/regenerated-secrets.js';
import type { FailedOperation } from './rollback-executor/types.js';

export interface NestedChildFailedOps {
  /** What the child's revert replays before a segment's completed operations. */
  replay: Map<RollbackJournalSegment, FailedOperation[]>;
  /** What only a rollback of the child itself handles: it must run after other reverts. */
  left: FailedOperation[];
}

/**
 * The failed operations of one run in a nested stack's journal, newest attempt first. An attempt
 * that succeeded, or a later operation on the same resource, settled the older failure.
 */
export function nestedChildFailedOps(
  segments: readonly RollbackJournalSegment[],
  stateResources: Record<string, ResourceState>
): NestedChildFailedOps {
  const replay: NestedChildFailedOps['replay'] = new Map();
  const left: FailedOperation[] = [];
  const settled = new Set<string>();
  for (const segment of [...segments].reverse()) {
    if (segment.reason === NESTED_PENDING_PARENT_REASON) break;
    const completed = segment.operations ?? [];
    for (const op of completed) settled.add(op.logicalId);
    const failed = splitImportedOps(segment.failedOperations ?? [], segment).replay.filter(
      (op) =>
        !settled.has(op.logicalId) &&
        // An automatic rollback already left the rest at its pre-deploy value.
        (segment.reason !== 'auto-rollback-clean' ||
          op.changeType === 'CREATE' ||
          op.resourceType === 'AWS::CloudFormation::Stack') &&
        !revertFailedHasNothingToDo(op) &&
        // The child's next deploy, or its own rollback, settles a create no record names.
        !(op.changeType === 'CREATE' && op.physicalIdRecoveredFromError !== undefined)
    );
    for (const op of failed) settled.add(op.logicalId);
    const late = new Set(failedOpsAfterCompleted(failed, completed));
    const now = failed.filter(
      (op) =>
        !late.has(op) &&
        op.pendingCloudControlRequest === undefined &&
        (seedsDeleteFirstGuard(op) ||
          !readsRegeneratingSecret(op.logicalId, stateResources, completed) ||
          attemptUsesCompletedCreate(op.attemptedProperties, completed))
    );
    if (now.length > 0) replay.set(segment, now);
    left.push(...failed.filter((op) => !now.includes(op)));
  }
  return { replay, left };
}

export function childFailedOpLeftWarning(op: FailedOperation, childStackName: string): string {
  return (
    safeMsg`Nested stack ${displayStackName(childStackName)}: its failed ${op.changeType} of ` +
    safeMsg`${op.logicalId} is not reverted with its parent. Revert it with: ` +
    pasteableCommand(
      'cdkd rollback',
      [{ value: childStackName, hole: 'nested stack' }],
      ['--revert-failed']
    ).command
  );
}
