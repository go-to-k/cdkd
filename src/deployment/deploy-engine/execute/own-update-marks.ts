import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { FailedOperation } from '../../rollback-executor.js';
import type { RollbackJournalSegment } from '../../../types/rollback-journal.js';
import type { ResourceState } from '../../../types/state.js';
import { failedUpdateResourceIsGone } from '../../deleted-outside-cdkd.js';
import { deletedOutsideReadDeps } from '../rollback/deleted-outside-read.js';

export function ranOwnUpdateMarks(
  engine: Pick<DeployEngine, 'unsettledMarks'>,
  logicalId: string
): boolean {
  return (engine.unsettledMarks.get(logicalId)?.size ?? 0) > 0;
}

/**
 * SDK route only: a provider marks before it sends and never deletes the resource it updates, so a
 * missing one was deleted outside cdkd. A Cloud Control handler may have deleted it itself.
 */
export async function dropMarksOfMissingResource(
  engine: Pick<
    DeployEngine,
    'unsettledMarks' | 'unsettledItemMarks' | 'rollbackDeps' | 'replacementRun'
  >,
  logicalId: string,
  record: ResourceState
): Promise<void> {
  if (!engine.replacementRun.sdkUpdates.has(logicalId) || !ranOwnUpdateMarks(engine, logicalId)) {
    return;
  }
  const gone = await failedUpdateResourceIsGone(deletedOutsideReadDeps(engine.rollbackDeps()), {
    logicalId,
    changeType: 'UPDATE',
    resourceType: record.resourceType,
    previousState: { ...record, provisionedBy: 'sdk' },
  });
  if (!gone) return;
  engine.unsettledMarks.delete(logicalId);
  engine.unsettledItemMarks.delete(logicalId);
}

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
