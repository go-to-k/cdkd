/**
 * go-to-k/cdkd#7340 / #7570: what became of the new copy a failed delete-first
 * replacement left (its journaled replacement orphan), which may hold the old
 * resource's name. ONE rule, read by the replay (`NewCopyTracker`, from what
 * each orphan's arm did) and by the `cdkd rollback` plan (from what each
 * orphan's arm is planned to do), so the plan row of a
 * `recreate-failed-replaced-deleted` op names the arm the replay takes.
 */
import { plannedFinalSnapshotRefused } from '../../../provisioning/final-snapshot.js';
import type { FailedOperation, FailedOpActionKind, FailedOpPlanItem } from '../types.js';
import { isReplacementOrphan } from './failed-ops.js';

/**
 * `none`: no orphan, or its delete settled it (deleted, or found gone).
 * `pending`: its delete failed or was kept for a re-run. `left`: kept for good
 * (`Retain`, a warned skip).
 */
export type NewCopyVerdict = 'none' | 'pending' | 'left';

/** The failed-op arms that delete a replacement orphan when they complete. */
export function deletesNewCopy(action: FailedOpActionKind): boolean {
  return action === 'delete-failed-create' || action === 'delete-failed-create-with-final-snapshot';
}

/**
 * The verdict for `op`'s new copy among `failedOps`, given which orphans were
 * `settled` (deleted) and which are `pending`. An orphan is journaled after its
 * UPDATE, so the newest-first replay meets it first; one not met yet counts as
 * pending.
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

/**
 * The plan's {@link newCopyVerdict} for `item`, read from the segment's failed
 * plan: an orphan planned for a delete the replay runs first settles, unless
 * that delete is a final snapshot the replay refuses, which keeps it pending;
 * any other planned arm (`Retain`, a skip) leaves it. `none` for every op but a planned re-create.
 */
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
    // Settled only by a delete the newest-first replay runs before this op.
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
