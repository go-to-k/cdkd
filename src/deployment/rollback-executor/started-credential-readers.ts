/**
 * Whether a rotated credential's new copy may be held by a reader: the deploy marks the rotation
 * when such a reader's op starts, so the rollback never deletes that copy.
 */
import { createOnlyCredentialAttributesOf } from '../../provisioning/create-only-credential-attributes.js';
import type { CompletedOperation } from './types.js';
import { noteHeldAccessKey } from '../stack-access-keys.js';

/** A completed create-first replacement of a type with a create-only credential. */
export function isCredentialRotation(op: CompletedOperation): boolean {
  return (
    op.changeType === 'UPDATE' &&
    createOnlyCredentialAttributesOf(op.resourceType).length > 0 &&
    typeof op.physicalId === 'string' &&
    op.physicalId !== op.previousState?.physicalId
  );
}

/** Shown for a reader the journal does not name (an older journal, or none recorded). */
export const UNNAMED_READER = 'UnrecordedReader';

/**
 * The readers (logical ids, and `Outputs.<name>` of a nested child's published Outputs) that may
 * hold `target`'s new copy; empty only when the rotation's own marks prove none started.
 */
export function startedCredentialReaders(
  target: CompletedOperation,
  outputsPublished: boolean
): string[] {
  if (!isCredentialRotation(target)) return [];
  const readers = new Set<string>();
  const present: unknown = target.readersPresent;
  const started: unknown = target.readerStarted;
  const names: unknown = target.startedReaders;
  // Absent, malformed or contradictory marks keep: only an explicit `false` proves none started.
  if (
    typeof present !== 'boolean' ||
    typeof started !== 'boolean' ||
    (started === false && names !== undefined)
  ) {
    readers.add(UNNAMED_READER);
  } else if (started) {
    for (const name of Array.isArray(names) ? names : []) {
      if (typeof name === 'string' && /^[A-Za-z0-9]+$/.test(name)) readers.add(name);
    }
    if (readers.size === 0) readers.add(UNNAMED_READER);
  }
  if (outputsPublished) {
    const outputs: unknown = target.newCredentialOutputReads;
    if (outputs !== undefined && !Array.isArray(outputs)) readers.add('Outputs');
    for (const name of Array.isArray(outputs) ? outputs : []) {
      readers.add(typeof name === 'string' ? `Outputs.${name}` : 'Outputs');
    }
  }
  return [...readers].sort();
}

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
