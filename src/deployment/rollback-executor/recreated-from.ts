import type { ResourceState } from '../../types/state.js';
import type { CompletedOperation } from './types.js';

/** Whether a rollback re-created the record's copy from the copy `op` journaled (#9435). */
export function recreatedFromOp(
  op: Pick<CompletedOperation, 'physicalId'>,
  current: Pick<ResourceState, 'physicalId' | 'recreatedFrom'>
): boolean {
  const evidence = current.recreatedFrom;
  return (
    typeof op.physicalId === 'string' &&
    evidence !== undefined &&
    evidence !== null &&
    typeof evidence === 'object' &&
    evidence.to === current.physicalId &&
    evidence.from === op.physicalId
  );
}

/**
 * Stamp a re-create's own result onto the record it wrote. An id the replay already knew (the copy
 * it replaces, a move target, another record's copy) is no copy this create made.
 */
export function withRecreatedFrom(
  logicalId: string,
  stateResources: Record<string, ResourceState>,
  isMoveTarget: ((physicalId: string) => boolean) | undefined,
  recreated: { fromId: unknown; createdId: unknown; replacedId: unknown }
): void {
  const record = Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
  const { fromId, createdId, replacedId } = recreated;
  if (record === undefined || record.physicalId !== createdId) return;
  if (typeof fromId !== 'string' || typeof createdId !== 'string' || createdId === '') return;
  if (createdId === fromId || createdId === replacedId) return;
  if (isMoveTarget?.(createdId) === true) return;
  const known = Object.entries(stateResources).some(
    ([id, other]) => id !== logicalId && other?.physicalId === createdId
  );
  if (known) return;
  stateResources[logicalId] = { ...record, recreatedFrom: { from: fromId, to: createdId } };
}
