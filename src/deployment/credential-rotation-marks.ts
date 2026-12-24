/**
 * Whether a rotated credential's new copy may be held by a reader: the deploy marks the rotation
 * when such a reader's op starts. A leaf, so the state layer reads the marks the rollback reads.
 */
import { createOnlyCredentialAttributesOf } from '../provisioning/create-only-credential-attributes.js';
import type { CompletedOperation } from './rollback-executor/types.js';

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
      if (typeof name === 'string' && /^[A-Za-z0-9]+(\.[A-Za-z0-9]+)?$/.test(name))
        readers.add(name);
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

/**
 * Marks `op` started by every reader it already names, its published Outputs included, and by
 * `holders`: a replay judging it alone then keeps the key for all of them.
 */
export function adoptStartedReaders(
  op: CompletedOperation,
  outputsPublished: boolean,
  holders?: unknown
): void {
  const named = (Array.isArray(holders) ? holders : [])
    .map((h) => (h as { logicalId?: unknown } | null)?.logicalId)
    .filter((id): id is string => typeof id === 'string');
  const readers = new Set([...startedCredentialReaders(op, outputsPublished), ...named]);
  if (readers.size === 0 && !Array.isArray(holders)) return;
  op.readersPresent = true;
  op.readerStarted = true;
  op.startedReaders = [...readers].sort();
}

/**
 * The new access key of a journaled rotation a reader may hold, which the rollback would keep:
 * a record of that key until the rollback settles it. `undefined` for anything else.
 */
export function heldRotationKey(op: unknown): string | undefined {
  const o = op as CompletedOperation | null;
  if (o === null || typeof o !== 'object' || o.resourceType !== 'AWS::IAM::AccessKey')
    return undefined;
  return startedCredentialReaders(o, true).length > 0 ? (o.physicalId as string) : undefined;
}
