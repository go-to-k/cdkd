import type { S3StateBackend } from '../../state/s3-state-backend.js';
import type { RollbackJournalSegment } from '../../types/rollback-journal.js';
import type { ResourceState } from '../../types/state.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { shownLogicalId } from './messages.js';
import type { FailedOperation } from './types.js';

/** Stamps the journaled op with the re-create of its old copy; true once the journal holds it. */
export type RecordRecreate = (op: FailedOperation, physicalId: string) => Promise<boolean>;

export interface RecreateStampTarget {
  backend: Pick<S3StateBackend, 'rewriteRollbackJournalFailedOperations'>;
  stackName: string;
  region: string;
  logger: { warn: (message: string) => void };
  writable?: () => boolean;
  /** Whether the step's state save, naming the re-created copy, landed. */
  saved: () => boolean;
}

/** Stamped in memory, not yet in the journal: the next rewrite of the segment from memory owes it. */
const unwritten = new WeakSet<FailedOperation>();

export function stampUnwritten(ops: readonly FailedOperation[]): boolean {
  return ops.some((op) => unwritten.has(op));
}

export function stampsWritten(ops: readonly FailedOperation[]): void {
  for (const op of ops) unwritten.delete(op);
}

/** The journal segment a replay loaded, found again by what a rewrite keeps. */
export function sameJournalSegment(loaded: {
  timestamp?: number | undefined;
  runId?: string | undefined;
}): (segment: RollbackJournalSegment) => boolean {
  return (segment) => segment.timestamp === loaded.timestamp && segment.runId === loaded.runId;
}

function sameJournaledOp(journaled: FailedOperation, op: FailedOperation): boolean {
  return (
    journaled.logicalId === op.logicalId &&
    journaled.changeType === 'UPDATE' &&
    journaled.oldDeletedBeforeCreate === true &&
    journaled.physicalId === op.physicalId
  );
}

/**
 * The stamp is the only proof a re-run has that the record's id names the re-created copy: written
 * only once the step's save landed, so the record already holds the copy's attributes.
 */
export function journalRecreateStamp(
  target: RecreateStampTarget,
  ours: (segment: RollbackJournalSegment) => boolean,
  onStamped?: (op: FailedOperation) => void
): RecordRecreate {
  return async (op, physicalId) => {
    // Under a new id the record itself is the evidence.
    const deleteFirst = op.changeType === 'UPDATE' && op.oldDeletedBeforeCreate === true;
    if (!deleteFirst || physicalId !== op.physicalId || !target.saved()) return false;
    // In memory first: a later rewrite of this segment from memory must carry it.
    op.recreatedPhysicalId = physicalId;
    unwritten.add(op);
    onStamped?.(op);
    if (target.writable?.() === false) return false;
    let held = 0;
    try {
      await target.backend.rewriteRollbackJournalFailedOperations(
        target.stackName,
        target.region,
        (journaled, segment) => {
          if (!ours(segment) || !sameJournaledOp(journaled, op)) return journaled;
          held++;
          return journaled.recreatedPhysicalId === physicalId
            ? journaled
            : { ...journaled, recreatedPhysicalId: physicalId };
        }
      );
    } catch (error) {
      target.logger.warn(
        safeMsg`Could not record in the rollback journal that ${shownLogicalId(op.logicalId)} was re-created: ${displaySafe(describeAwsFailure(error).detail)}. A re-run of the rollback may try to create it again.`
      );
      return false;
    }
    if (held === 0) return false;
    unwritten.delete(op);
    return true;
  };
}

/** A copy an earlier rollback re-created under the id the record still names. */
export function recreatedUnderOwnId(op: FailedOperation, current: ResourceState): boolean {
  const id = op.recreatedPhysicalId;
  return (
    typeof id === 'string' &&
    id !== '' &&
    id === op.physicalId &&
    current.physicalId === id &&
    current.resourceType === op.previousState?.resourceType
  );
}
