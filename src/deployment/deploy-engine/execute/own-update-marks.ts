/**
 * go-to-k/cdkd#8662: the journaled form of this run's unsettled marks.
 *
 * The automatic rollback decides whether a failed UPDATE's gone resource was
 * removed by that update's own handler from the run's marks (#8642). A later
 * `cdkd rollback --revert-failed` has no marks, and the record cannot tell
 * them apart from an earlier deploy's name the update marked again. So each
 * failed UPDATE whose run marks are not empty carries
 * `FailedOperation.ownUpdateMarked` into every journal write. After the
 * automatic rollback the flag follows the marks left: a mark that landed
 * after the op was journaled (a call the deadline abandoned, which the
 * rollback waits for) sets it, and a revert that proved every marked key
 * (the marks dropped, the resource put back) clears it; the segment a
 * rollback that did not finish keeps is rewritten to match.
 */
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { FailedOperation } from '../../rollback-executor.js';
import type { RollbackJournalSegment } from '../../../types/rollback-journal.js';

/** Whether this run's update of `logicalId` reached AWS and marked keys unsettled. */
export function ranOwnUpdateMarks(
  engine: Pick<DeployEngine, 'unsettledMarks'>,
  logicalId: string
): boolean {
  return (engine.unsettledMarks.get(logicalId)?.size ?? 0) > 0;
}

/**
 * Set `ownUpdateMarked` on every failed UPDATE in `failedOperations` whose run
 * marks are not empty and that does not carry it yet. Returns the ops it set.
 */
export function stampOwnUpdateMarks(
  engine: Pick<DeployEngine, 'unsettledMarks'>,
  failedOperations: readonly FailedOperation[]
): FailedOperation[] {
  const stamped: FailedOperation[] = [];
  for (const op of failedOperations) {
    if (op.changeType !== 'UPDATE' || op.ownUpdateMarked === true) continue;
    if (!ranOwnUpdateMarks(engine, op.logicalId)) continue;
    op.ownUpdateMarked = true;
    stamped.push(op);
  }
  return stamped;
}

/**
 * After the automatic rollback: make `ownUpdateMarked` on every failed UPDATE
 * in `failedOperations` follow the run's marks left (set, or cleared once a
 * revert proved and dropped them). Returns the ops it changed.
 */
export function syncOwnUpdateMarks(
  engine: Pick<DeployEngine, 'unsettledMarks'>,
  failedOperations: readonly FailedOperation[]
): FailedOperation[] {
  const changed: FailedOperation[] = [];
  for (const op of failedOperations) {
    if (op.changeType !== 'UPDATE') continue;
    const marked = ranOwnUpdateMarks(engine, op.logicalId);
    if (marked === (op.ownUpdateMarked === true)) continue;
    if (marked) op.ownUpdateMarked = true;
    else delete op.ownUpdateMarked;
    changed.push(op);
  }
  return changed;
}

/**
 * Write the `ownUpdateMarked` of `changed` into the `auto-rollback-started`
 * segment this run wrote, which a rollback that did not finish keeps for
 * `cdkd rollback`. Only that segment's UPDATE ops of the same logical ids;
 * nothing without a run id to match it by. Best-effort: on failure the
 * segment keeps the flag as first written.
 */
export async function journalOwnUpdateMarks(
  engine: Pick<DeployEngine, 'stateBackend' | 'stackRegion' | 'logger' | 'options'>,
  stackName: string,
  changed: readonly FailedOperation[]
): Promise<void> {
  const runId = engine.options.eventRecorder?.runId;
  if (changed.length === 0 || runId === undefined) return;
  const marked = new Map(changed.map((op) => [op.logicalId, op.ownUpdateMarked === true]));
  const ours = (segment: RollbackJournalSegment): boolean =>
    segment.runId === runId && segment.reason === 'auto-rollback-started';
  try {
    await engine.stateBackend.rewriteRollbackJournalFailedOperations(
      stackName,
      engine.stackRegion,
      (op, segment) => {
        const want = marked.get(op.logicalId);
        if (!ours(segment) || op.changeType !== 'UPDATE' || want === undefined) return op;
        if (want === (op.ownUpdateMarked === true)) return op;
        if (want) return { ...op, ownUpdateMarked: true };
        const { ownUpdateMarked: _dropped, ...rest } = op;
        return rest;
      }
    );
  } catch (error) {
    engine.logger.debug(
      safeMsg`Could not record the failed update's own marks in the rollback journal: ${asIsMessage(describeAwsFailure(error).detail)}`
    );
  }
}
