import type { ResourceState } from '../../../types/state.js';
import { type CompletedOperation } from '../types.js';
import { nearestMemberDependencies } from '../../deploy-engine/dependencies.js';

/** What an op reaches: the nearest other ops a step-1 reorder must respect. */
export type OpReach = (logicalId: string) => ReadonlySet<string>;

const NONE: ReadonlySet<string> = new Set();

function stringDeps(deps: unknown): string[] {
  return Array.isArray(deps) ? deps.filter((d): d is string => typeof d === 'string') : [];
}

/**
 * go-to-k/cdkd#7377: for each op of a step-1 list, the nearest OTHER ops its
 * records depend on, walking THROUGH records no op of the list changed (#6244).
 * An op's own dependencies are its old record's and its current record's, the
 * union `revertReferences` reads; a record the walk passes through is
 * unchanged, so its one record is both.
 *
 * The step-1 reorders ask it for their limits: a direct-only check lets an op
 * move past another that depends on it through an unchanged record (a
 * schedule re-created on a function that reads the policy it was moved past).
 */
export function opReach(
  ops: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>
): OpReach {
  const opById = new Map<string, CompletedOperation>();
  for (const op of ops) if (!opById.has(op.logicalId)) opById.set(op.logicalId, op);
  const current = (id: string): unknown =>
    Object.hasOwn(stateResources, id) ? stateResources[id]?.dependencies : undefined;
  const dependenciesOf = (id: string): string[] => {
    const op = opById.get(id);
    if (op === undefined) return stringDeps(current(id));
    return [
      ...new Set([...stringDeps(op.previousState?.dependencies), ...stringDeps(current(id))]),
    ];
  };
  const reached = nearestMemberDependencies(opById.keys(), dependenciesOf, (id) => opById.has(id));
  return (logicalId) => reached.get(logicalId) ?? NONE;
}
