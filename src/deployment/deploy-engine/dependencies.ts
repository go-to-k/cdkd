import {
  advisoryTypePairEdges,
  computeImplicitDeleteEdges,
} from '../../analyzer/implicit-delete-deps.js';
import type { Logger } from '../../types/config.js';
import type { ResourceState, StackState } from '../../types/state.js';
import { DagExecutor } from '../dag-executor.js';
import { safeMsg } from '../../utils/display-safe.js';

/**
 * Build a per-resource map of "must be deleted before me" dependencies for
 * the DELETE phase, derived from state-recorded dependencies plus implicit
 * type-based ordering rules.
 *
 * For a resource X, the returned set contains every resource Y such that Y
 * must finish deleting before X starts — i.e., Y depends on X (or is otherwise
 * required to vanish first per implicit type rules).
 */
/**
 * Returns true if the executor still has un-started pending nodes —
 * used to distinguish "SIGINT cancelled real work" from "SIGINT landed
 * after all nodes already completed" (the latter should not error).
 */
export function hasPending<T>(executor: DagExecutor<T>): boolean {
  for (const node of executor.values()) {
    if (node.state === 'pending') return true;
  }
  return false;
}

/**
 * go-to-k/cdkd#6244: for each of `ids`, the NEAREST dependencies that are
 * members of the phase being executed, walking THROUGH every non-member
 * (a `NO_CHANGE` row) instead of dropping it. An unchanged resource is
 * already satisfied only for itself: when it reads a changed resource and a
 * changed resource reads it (`MyRes` → a `cr.Provider` framework function →
 * the `onEvent` function), the reader must still wait for the changed one
 * behind it, as CloudFormation orders them.
 *
 * Memoized per non-member node, so a large template walks each unchanged node
 * once; a cycle guard keeps a malformed graph from recursing forever (the
 * executor reports the deadlock itself).
 */
export function nearestMemberDependencies(
  ids: Iterable<string>,
  dependenciesOf: (id: string) => readonly string[],
  isMember: (id: string) => boolean
): Map<string, Set<string>> {
  const through = new Map<string, Set<string>>();
  const visiting = new Set<string>();
  // Bumped each time the cycle guard cuts a walk short: a node whose walk saw
  // a bump holds a partial set (the cut ancestor's members are missing), so it
  // is not memoized and a later caller walks it again in full.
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

/** The string dependencies a state record lists, for `nearestMemberDependencies`. */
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

  // id depends on dep → dep must be deleted AFTER id (i.e., id is in dep's
  // deletion deps). A kept record between them is walked through (#6244):
  // `DependsOn` is not diffed, so a NO_CHANGE record can still sit between two
  // deleted ones in the recorded graph.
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
 * Add implicit delete dependency edges: the per-resource ones
 * (`computeImplicitDeleteEdges`), then the type-based ones
 * (`IMPLICIT_DELETE_DEPENDENCIES`), which are ADVISORY (go-to-k/cdkd#7888): a
 * type-pair edge that would close a cycle with the edges already in
 * `dependedBy` (recorded and per-resource) is dropped, and the recorded order
 * kept.
 *
 * Some AWS resources have ordering constraints during deletion that are NOT
 * expressed via Ref/GetAtt in CloudFormation templates. For example, a NAT
 * gateway must be gone before its VPC's internet gateway detaches. This adds
 * edges so that such resources are deleted BEFORE the ones they implicitly
 * hold.
 */
export function addImplicitDeleteDependencies(
  deleteIds: Set<string>,
  state: StackState,
  dependedBy: Map<string, Set<string>>,
  logger: Pick<Logger, 'debug'>
): void {
  // Per-resource implicit delete edges that cannot be inferred from a
  // type-pair rule (e.g. CompositeAlarm -> the metric alarms its AlarmRule
  // references by name, which carry no Ref / Fn::GetAtt edge).
  const scoped: Record<string, ResourceState> = {};
  for (const id of deleteIds) {
    const resource = state.resources[id];
    if (resource) scoped[id] = resource;
  }
  for (const { before, after } of computeImplicitDeleteEdges(scoped, state.resources)) {
    // `before` must be deleted before `after`, so `before` is in `after`'s
    // deletion deps (picked / deleted first).
    if (!dependedBy.has(after)) dependedBy.set(after, new Set());
    if (!dependedBy.get(after)!.has(before)) {
      dependedBy.get(after)!.add(before);
      logger.debug(
        safeMsg`Implicit delete dependency: ${before} (${scoped[before]?.resourceType}) must be deleted before ${after} (${scoped[after]?.resourceType})`
      );
    }
  }

  // The type pairs last, judged against every edge above.
  // first -> the ids deleted after it.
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
