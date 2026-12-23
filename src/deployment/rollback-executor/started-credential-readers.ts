/**
 * Whether a rotated credential's new copy may be held by a reader: the deploy marks the rotation
 * when such a reader's op starts, so the rollback never deletes that copy.
 */
import {
  heldRotationKey,
  isCredentialRotation,
  startedCredentialReaders,
} from '../credential-rotation-marks.js';
import { decidesRotationHolds, type RollbackJournalSegment } from '../../types/rollback-journal.js';
import type { CompletedOperation } from './types.js';
import { noteHeldAccessKey } from '../stack-access-keys.js';

export {
  isCredentialRotation,
  startedCredentialReaders,
  UNNAMED_READER,
} from '../credential-rotation-marks.js';

/** Marks every rotation among `completed` that `reads` names: a reader's op is starting. */
export function markReaderStarted(
  completed: readonly CompletedOperation[],
  reader: string,
  reads: ReadonlySet<string>
): void {
  for (const op of completed) {
    if (op.logicalId === reader || !reads.has(op.logicalId) || !isCredentialRotation(op)) continue;
    op.readerStarted = true;
    const names = Array.isArray(op.startedReaders) ? op.startedReaders : [];
    if (!names.includes(reader)) op.startedReaders = [...names, reader];
  }
}

/** Holds each rotation's new key a reader may hold, before the first destructive step. */
export function holdStartedRotations(
  ops: Iterable<CompletedOperation>,
  outputsPublished = false
): void {
  for (const op of ops) {
    if (startedCredentialReaders(op, outputsPublished).length > 0)
      noteHeldAccessKey(op.physicalId!);
  }
}

/** Whether a segment's started rotation still needs the journal mark before a rollback holds it. */
export function needsRotationHoldMark(segments: readonly RollbackJournalSegment[]): boolean {
  return segments.some(
    (segment) =>
      !decidesRotationHolds(segment) &&
      segment.operations.some((op) => heldRotationKey(op) !== undefined)
  );
}
