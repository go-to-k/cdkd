/**
 * The readers whose operation started in the failed deploy after a rotated credential's new copy
 * was created: any of them may hold its secret, so the rollback never deletes that copy.
 */
import { createOnlyCredentialAttributesOf } from '../../provisioning/create-only-credential-attributes.js';
import { journaledCredentialReads } from '../credential-reads.js';
import type { ResourceState } from '../../types/state.js';
import type { CompletedOperation, FailedOperation } from './types.js';

/** A completed create-first replacement of a type with a create-only credential. */
export function isCredentialRotation(op: CompletedOperation): boolean {
  return (
    op.changeType === 'UPDATE' &&
    createOnlyCredentialAttributesOf(op.resourceType).length > 0 &&
    typeof op.physicalId === 'string' &&
    op.physicalId !== op.previousState?.physicalId
  );
}

/**
 * Whether `op` may have read `producer`'s credential. A journaled list answers; a malformed one,
 * or none where the producer's op did not promise one, counts any reference or no record at all.
 */
function mayRead(
  op: CompletedOperation | FailedOperation,
  producer: string,
  absentMeansNone: boolean,
  stateResources: Record<string, ResourceState>,
  failed = false
): boolean {
  if (op.credentialReads === undefined) {
    if (absentMeansNone) return false;
    // A failed update may have applied a template that newly reads it: its old record proves nothing.
    if (failed) return true;
    const current = Object.hasOwn(stateResources, op.logicalId)
      ? stateResources[op.logicalId]
      : undefined;
    const records = [op.previousState, current].filter((r) => r !== undefined);
    return (
      records.length === 0 ||
      records.some((r) => Array.isArray(r.dependencies) && r.dependencies.includes(producer))
    );
  }
  const reads = journaledCredentialReads(op);
  return reads === undefined || reads.some((read) => read.producer === producer);
}

/**
 * Logical ids (and `Outputs.<name>` of a nested child's published Outputs) whose op of any kind,
 * completed or not, may have read `target`'s new copy. Empty for anything but a rotation.
 */
export function startedCredentialReaders(
  target: CompletedOperation,
  completed: readonly CompletedOperation[],
  failed: readonly FailedOperation[] | undefined,
  stateResources: Record<string, ResourceState>,
  outputsPublished: boolean
): string[] {
  if (!isCredentialRotation(target)) return [];
  const journaled = target.credentialReadersJournaled === true;
  const created = completed.indexOf(target);
  const readers = new Set<string>();
  completed.forEach((op, i) => {
    // An op that completed before the new copy existed cannot have read it.
    if (op.logicalId === target.logicalId || (created >= 0 && i < created)) return;
    if (mayRead(op, target.logicalId, journaled, stateResources)) readers.add(op.logicalId);
  });
  for (const op of failed ?? []) {
    if (op.logicalId === target.logicalId) continue;
    if (mayRead(op, target.logicalId, false, stateResources, true)) readers.add(op.logicalId);
  }
  if (outputsPublished) {
    const outputs: unknown = target.newCredentialOutputReads;
    // Without the marker, an absent list is an older journal's: unknown.
    if (outputs === undefined ? !journaled : !Array.isArray(outputs)) readers.add('Outputs');
    for (const name of Array.isArray(outputs) ? outputs : []) {
      readers.add(typeof name === 'string' ? `Outputs.${name}` : 'Outputs');
    }
  }
  return [...readers].sort();
}

/** Whether failed `op` reads a rotation among `completed`: its journal entry must outlive it. */
export function readsRotation(
  op: FailedOperation,
  completed: readonly CompletedOperation[]
): boolean {
  return completed.some(
    (target) =>
      isCredentialRotation(target) &&
      target.logicalId !== op.logicalId &&
      mayRead(op, target.logicalId, false, {}, true)
  );
}
