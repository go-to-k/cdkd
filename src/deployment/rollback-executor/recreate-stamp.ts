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
    return await writeStamps(target, ours, [op]);
  };
}

/** Writes the stamps of `ops` still held only in memory; true once the journal holds each. */
export async function writeUnwrittenStamps(
  target: Omit<RecreateStampTarget, 'saved'>,
  ours: (segment: RollbackJournalSegment) => boolean,
  ops: readonly FailedOperation[]
): Promise<boolean> {
  const owed = ops.filter((op) => unwritten.has(op));
  if (owed.length === 0 || target.writable?.() === false) return owed.length === 0;
  return await writeStamps(target, ours, owed);
}

async function writeStamps(
  target: Omit<RecreateStampTarget, 'saved'>,
  ours: (segment: RollbackJournalSegment) => boolean,
  ops: readonly FailedOperation[]
): Promise<boolean> {
  const held = new Set<FailedOperation>();
  try {
    await target.backend.rewriteRollbackJournalFailedOperations(
      target.stackName,
      target.region,
      (journaled, segment) => {
        const op = ours(segment) ? ops.find((o) => sameJournaledOp(journaled, o)) : undefined;
        const id = op?.recreatedPhysicalId;
        if (op === undefined || id === undefined) return journaled;
        held.add(op);
        return journaled.recreatedPhysicalId === id
          ? journaled
          : { ...journaled, recreatedPhysicalId: id };
      }
    );
  } catch (error) {
    for (const op of ops) {
      target.logger.warn(
        safeMsg`Could not record in the rollback journal that ${shownLogicalId(op.logicalId)} was re-created: ${displaySafe(describeAwsFailure(error).detail)}. A re-run of the rollback may try to create it again.`
      );
    }
    return false;
  }
  for (const op of held) unwritten.delete(op);
  return held.size === ops.length;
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
