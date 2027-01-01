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

type MarkedBy = Pick<DeployEngine, 'unsettledMarks' | 'replacementRun'>;

/** Whether AWS accepted a write that the provider's own marks may not describe. */
export function ranAcceptedWrite(engine: MarkedBy, logicalId: string): boolean {
  return engine.replacementRun.ranAcceptedWrite(logicalId);
}

type RunFlags = Pick<FailedOperation, 'ownUpdateMarked' | 'acceptedWrite'>;

function runFlags(engine: MarkedBy, logicalId: string): RunFlags {
  return {
    ...(ranOwnUpdateMarks(engine, logicalId) && { ownUpdateMarked: true as const }),
    ...(ranAcceptedWrite(engine, logicalId) && { acceptedWrite: true as const }),
  };
}

const sameFlags = (a: RunFlags, b: RunFlags): boolean =>
  a.ownUpdateMarked === b.ownUpdateMarked && a.acceptedWrite === b.acceptedWrite;

function withFlags(op: FailedOperation, flags: RunFlags): FailedOperation {
  const { ownUpdateMarked: _own, acceptedWrite: _accepted, ...rest } = op;
  return { ...rest, ...flags };
}

/**
 * SDK route only, no delete reported: a provider marks before it sends and deletes nothing else, so
 * a missing resource was deleted outside cdkd. A Cloud Control handler may have deleted it itself.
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
  engine: MarkedBy,
  failedOperations: readonly FailedOperation[]
): FailedOperation[] {
  const stamped: FailedOperation[] = [];
  for (const op of failedOperations) {
    if (op.changeType !== 'UPDATE') continue;
    const flags = { ...runFlags(engine, op.logicalId) };
    if (op.ownUpdateMarked === true) flags.ownUpdateMarked = true;
    if (sameFlags(op, flags)) continue;
    Object.assign(op, flags);
    stamped.push(op);
  }
  return stamped;
}

/** Right before the journal write: AWS's answer can come while the state is being saved. */
export function refreshAcceptedWrites(
  engine: MarkedBy,
  failedOperations: readonly FailedOperation[]
): void {
  for (const op of failedOperations) {
    if (op.changeType !== 'UPDATE') continue;
    const returned = engine.replacementRun.returnedAfterDeadline.has(op.logicalId);
    if (returned || ranAcceptedWrite(engine, op.logicalId)) op.acceptedWrite = true;
    else delete op.acceptedWrite;
  }
}

export function syncOwnUpdateMarks(
  engine: MarkedBy,
  failedOperations: readonly FailedOperation[]
): FailedOperation[] {
  const changed: FailedOperation[] = [];
  for (const op of failedOperations) {
    if (op.changeType !== 'UPDATE') continue;
    const flags = runFlags(engine, op.logicalId);
    if (sameFlags(op, flags)) continue;
    delete op.ownUpdateMarked;
    delete op.acceptedWrite;
    Object.assign(op, flags);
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
  const marked = new Map<string, RunFlags>(
    changed.map((op) => [
      op.logicalId,
      { ownUpdateMarked: op.ownUpdateMarked, acceptedWrite: op.acceptedWrite },
    ])
  );
  const ours = (segment: RollbackJournalSegment): boolean =>
    segment.runId === runId && segment.reason === 'auto-rollback-started';
  try {
    await engine.stateBackend.rewriteRollbackJournalFailedOperations(
      stackName,
      engine.stackRegion,
      (op, segment) => {
        const want = marked.get(op.logicalId);
        if (!ours(segment) || op.changeType !== 'UPDATE' || want === undefined) return op;
        return sameFlags(op, want) ? op : withFlags(op, want);
      }
    );
  } catch (error) {
    engine.logger.debug(
      safeMsg`Could not record the failed update's own marks in the rollback journal: ${asIsMessage(describeAwsFailure(error).detail)}`
    );
  }
}
