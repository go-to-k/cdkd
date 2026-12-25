import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { FailedOperation } from '../../rollback-executor.js';
import type { RollbackJournalSegment } from '../../../types/rollback-journal.js';

export function ranOwnUpdateMarks(
  engine: Pick<DeployEngine, 'unsettledMarks'>,
  logicalId: string
): boolean {
  return (engine.unsettledMarks.get(logicalId)?.size ?? 0) > 0;
}

type MarkedBy = Pick<DeployEngine, 'unsettledMarks' | 'replacementRun'>;

/** Whether only the accepted write itself, no mark of the provider's, tells what may be left. */
export function ranAcceptedWrite(engine: MarkedBy, logicalId: string): boolean {
  return (
    engine.replacementRun.acceptedWrites.has(logicalId) && !ranOwnUpdateMarks(engine, logicalId)
  );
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
