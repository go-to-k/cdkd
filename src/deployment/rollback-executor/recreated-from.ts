import type { ResourceState } from '../../types/state.js';
import type { CompletedOperation, RollbackExecutorContext } from './types.js';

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
 * it replaces, a move target, another record's or a listed superseded copy) is no copy this create
 * made: a name-idempotent create can return one.
 */
export function withRecreatedFrom(
  logicalId: string,
  stateResources: Record<string, ResourceState>,
  known: { isMoveTarget: (physicalId: string) => boolean; listedIds: Iterable<string> },
  recreated: { fromId: unknown; createdId: unknown; replacedId: unknown }
): void {
  const record = Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
  const { fromId, createdId, replacedId } = recreated;
  if (record === undefined || record.physicalId !== createdId) return;
  if (typeof fromId !== 'string' || typeof createdId !== 'string') return;
  if (createdId === replacedId || known.isMoveTarget(createdId)) return;
  if ([...known.listedIds].includes(createdId)) return;
  const recorded = Object.entries(stateResources).some(
    ([id, other]) => id !== logicalId && other?.physicalId === createdId
  );
  if (recorded) return;
  stateResources[logicalId] = { ...record, recreatedFrom: { from: fromId, to: createdId } };
}

/** The copies `supersededResources` lists, which a re-create's answer must not be read as. */
export function listedSupersededIds(
  ctx: Pick<RollbackExecutorContext, 'supersededResources'>
): string[] {
  return (ctx.supersededResources ?? [])
    .map((entry) => entry?.state?.physicalId)
    .filter((id): id is string => typeof id === 'string');
}
