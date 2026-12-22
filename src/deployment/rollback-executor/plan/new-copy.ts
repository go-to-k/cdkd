import { plannedFinalSnapshotRefused } from '../../../provisioning/final-snapshot.js';
import type { FailedOperation, FailedOpActionKind, FailedOpPlanItem } from '../types.js';
import { isReplacementOrphan } from './failed-ops.js';

export type NewCopyVerdict = 'none' | 'pending' | 'left';

export function deletesNewCopy(action: FailedOpActionKind): boolean {
  return action === 'delete-failed-create' || action === 'delete-failed-create-with-final-snapshot';
}

/**
 * Orphans are journaled after their UPDATE, so newest-first replay meets them first; an unmet one
 * counts as pending.
 */
export function newCopyVerdict(
  op: FailedOperation,
  failedOps: readonly FailedOperation[],
  settled: (orphan: FailedOperation) => boolean,
  pending: (orphan: FailedOperation) => boolean
): NewCopyVerdict {
  const copies = failedOps.filter(
    (s) =>
      s !== op &&
      isReplacementOrphan(s) &&
      s.logicalId === op.logicalId &&
      s.replacedPhysicalId === op.physicalId &&
      !settled(s)
  );
  if (copies.length === 0) return 'none';
  return copies.some((s) => pending(s) || failedOps.indexOf(s) < failedOps.indexOf(op))
    ? 'pending'
    : 'left';
}

export function plannedNewCopy(
  item: FailedOpPlanItem,
  plan: readonly FailedOpPlanItem[],
  skipFinalSnapshot: boolean
): NewCopyVerdict {
  if (item.action !== 'recreate-failed-replaced-deleted') return 'none';
  const planned = new Map(plan.map((p) => [p.op, p]));
  const refused = (p: FailedOpPlanItem | undefined): boolean =>
    p !== undefined &&
    p.action === 'delete-failed-create-with-final-snapshot' &&
    plannedFinalSnapshotRefused(
      p.op.resourceType,
      p.effectiveProvisionedBy,
      skipFinalSnapshot,
      p.op.attemptedProperties
    );
  const ops = plan.map((p) => p.op);
  return newCopyVerdict(
    item.op,
    ops,
    (s) => {
      const p = planned.get(s);
      return (
        p !== undefined &&
        deletesNewCopy(p.action) &&
        !refused(p) &&
        ops.indexOf(s) > ops.indexOf(item.op)
      );
    },
    (s) => refused(planned.get(s))
  );
}
