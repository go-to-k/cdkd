import {
  advisoryTypePairEdges,
  computeImplicitDeleteEdges,
} from '../../analyzer/implicit-delete-deps.js';
import type { Logger } from '../../types/config.js';
import type { ResourceState, StackState } from '../../types/state.js';
import { DagExecutor } from '../dag-executor.js';
import { safeMsg } from '../../utils/display-safe.js';

export function hasPending<T>(executor: DagExecutor<T>): boolean {
  for (const node of executor.values()) {
    if (node.state === 'pending') return true;
  }
  return false;
}

export function nearestMemberDependencies(
  ids: Iterable<string>,
  dependenciesOf: (id: string) => readonly string[],
  isMember: (id: string) => boolean
): Map<string, Set<string>> {
  const through = new Map<string, Set<string>>();
  const visiting = new Set<string>();
  // A walk cut by the cycle guard yields a partial set, so it must not be memoized.
  let guardHits = 0;
  const collect = (deps: readonly string[], into: Set<string>): void => {
    for (const dep of deps) {
      if (isMember(dep)) {
        into.add(dep);
        continue;
      }
      for (const reached of membersBehind(dep)) into.add(reached);
    }
  };
  const membersBehind = (id: string): Set<string> => {
    const cached = through.get(id);
    if (cached) return cached;
    const reached = new Set<string>();
    if (visiting.has(id)) {
      guardHits++;
      return reached;
    }
    const hitsBefore = guardHits;
    visiting.add(id);
    collect(dependenciesOf(id), reached);
    visiting.delete(id);
    if (guardHits === hitsBefore) through.set(id, reached);
    return reached;
  };
  const result = new Map<string, Set<string>>();
  for (const id of ids) {
    const reached = new Set<string>();
    collect(dependenciesOf(id), reached);
    reached.delete(id);
    result.set(id, reached);
  }
  return result;
}

export function recordedDependencies(
  resources: Record<string, ResourceState>
): (id: string) => string[] {
  return (id) => {
    const deps = Object.hasOwn(resources, id) ? resources[id]?.dependencies : undefined;
    return Array.isArray(deps) ? deps.filter((d): d is string => typeof d === 'string') : [];
  };
}

export function buildDeletionDependencies(
  deleteIds: Set<string>,
  state: StackState,
  logger: Pick<Logger, 'debug'>
): Map<string, Set<string>> {
  const dependedBy = new Map<string, Set<string>>();
  for (const id of deleteIds) {
    dependedBy.set(id, new Set());
  }

  const nearest = nearestMemberDependencies(deleteIds, recordedDependencies(state.resources), (d) =>
    deleteIds.has(d)
  );
  for (const [id, deps] of nearest) {
    for (const dep of deps) dependedBy.get(dep)!.add(id);
  }

  addImplicitDeleteDependencies(deleteIds, state, dependedBy, logger);

  return dependedBy;
}

/**
 * Type-pair edges are advisory: drop any that would close a cycle with recorded or per-resource
 * edges.
 */
export function addImplicitDeleteDependencies(
  deleteIds: Set<string>,
  state: StackState,
  dependedBy: Map<string, Set<string>>,
  logger: Pick<Logger, 'debug'>
): void {
  const scoped: Record<string, ResourceState> = {};
  for (const id of deleteIds) {
    const resource = state.resources[id];
    if (resource) scoped[id] = resource;
  }
  for (const { before, after } of computeImplicitDeleteEdges(scoped, state.resources)) {
    if (!dependedBy.has(after)) dependedBy.set(after, new Set());
    if (!dependedBy.get(after)!.has(before)) {
      dependedBy.get(after)!.add(before);
      logger.debug(
        safeMsg`Implicit delete dependency: ${before} (${scoped[before]?.resourceType}) must be deleted before ${after} (${scoped[after]?.resourceType})`
      );
    }
  }

  const deleteBefore = new Map<string, Set<string>>();
  for (const [id, firsts] of dependedBy) {
    for (const first of firsts) {
      let set = deleteBefore.get(first);
      if (!set) deleteBefore.set(first, (set = new Set()));
      set.add(id);
    }
  }
  const typePairs = advisoryTypePairEdges(scoped, deleteBefore);
  for (const { before, after } of typePairs.edges) {
    if (!dependedBy.has(after)) dependedBy.set(after, new Set());
    dependedBy.get(after)!.add(before);
    logger.debug(
      safeMsg`Implicit delete dependency: ${before} (${scoped[before]?.resourceType}) must be deleted before ${after} (${scoped[after]?.resourceType})`
    );
  }
  for (const { before, after } of typePairs.dropped) {
    logger.debug(
      safeMsg`Skipped type-based delete order: ${before} (${scoped[before]?.resourceType}) before ${after} (${scoped[after]?.resourceType}) would contradict the recorded order`
    );
  }
}
