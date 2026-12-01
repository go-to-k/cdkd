import type { ResourceState } from '../../../types/state.js';
import { type CompletedOperation } from '../types.js';
import { classifyRollbackOp } from './classify.js';
import { isStandaloneInlinePolicyType } from '../../inline-policy-claims.js';
import { nearestMemberDependencies } from '../../deploy-engine/dependencies.js';
import { opReach } from './op-reach.js';

/**
 * go-to-k/cdkd#7377: step 1 in reverse completion order, except that an
 * in-place revert runs after the in-place reverts of what its OLD record
 * depends on, as CloudFormation's `UPDATE_ROLLBACK` applies the old template
 * in its own dependency order. Reverted first, an op meets its dependency's
 * NEW configuration, and AWS can refuse the old one against it: a DynamoDB
 * stream mapping's OnFailure destination is refused while the function role's
 * policy still lacks `sqs:SendMessage` on it, because the policy's revert came
 * later. #6423 (delete-first reversals), #6591 (regenerated secrets) and
 * #7292 (moved revisions) were instances of this rule for their own ops.
 *
 * The dependency is followed THROUGH records the segment did not change (the
 * mapping reads the function, whose record depends on the policy), as the
 * deploy orders them (#6244). Only in-place reverts count, at either end: a
 * replacement's reversal deletes the new copy its dependents still name until
 * their own reverts move them off it, so the walk stops at one, and an op
 * never moves past any other op it names, directly or through unchanged
 * records.
 *
 * Each move goes to just after the last such dependency, taking along the
 * in-place reverts in between that depend on the moved op, with the limits
 * `orderDeleteFirstAfterDependencies` keeps: never past another op that
 * depends on a moved one, nor past a standalone inline policy (#4821's
 * writer-before-policy order). Processed latest-first and repeated until
 * nothing moves, so a chain settles dependencies-first; a cycle stops at the
 * bound. A move a wall refuses goes the other way: the dependency's revert
 * moves ahead of the op (`moveDependencyAhead`, #7535).
 */
export function orderInPlaceRevertsAfterDependencies(
  ops: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: Set<string> = new Set()
): CompletedOperation[] {
  const out = [...ops];
  const inPlace = new Set<string>();
  const opById = new Map<string, CompletedOperation>();
  for (const op of ops) {
    if (!opById.has(op.logicalId)) opById.set(op.logicalId, op);
    if (
      op.changeType === 'UPDATE' &&
      classifyRollbackOp(op, stateResources, orphanLogicalIds) === 'revert'
    ) {
      inPlace.add(op.logicalId);
    }
  }
  if (inPlace.size < 2) return out;

  const stringDeps = (deps: unknown): string[] =>
    Array.isArray(deps) ? deps.filter((d): d is string => typeof d === 'string') : [];
  const dependenciesOf = (id: string): string[] => {
    const op = opById.get(id);
    if (op !== undefined) {
      // An op's revert restores its OLD record; any other op is a wall.
      return inPlace.has(id) ? stringDeps(op.previousState?.dependencies) : [];
    }
    return stringDeps(
      Object.hasOwn(stateResources, id) ? stateResources[id]?.dependencies : undefined
    );
  };
  const nearest = nearestMemberDependencies(inPlace, dependenciesOf, (id) => inPlace.has(id));
  // The nearest ops of ANY kind, through unchanged records, for the walls: a
  // direct-only check misses an op that reaches the moved one through one.
  const reach = opReach(ops, stateResources);
  const carriedBy = (other: CompletedOperation, c: CompletedOperation): boolean =>
    nearest.get(other.logicalId)?.has(c.logicalId) === true;

  // Each pass that moves settles at least one op for good, so out.length
  // passes are enough for an acyclic graph; a cycle stops at the bound.
  for (let pass = 0; pass <= out.length; pass++) {
    let moved = false;
    for (const op of [...out].reverse()) {
      if (!inPlace.has(op.logicalId)) continue;
      const deps = nearest.get(op.logicalId);
      if (deps === undefined || deps.size === 0) continue;
      const from = out.indexOf(op);
      let last = -1;
      out.forEach((other, at) => {
        if (other !== op && inPlace.has(other.logicalId) && deps.has(other.logicalId)) last = at;
      });
      if (last <= from) continue;
      const between = out.slice(from + 1, last + 1);
      // The in-place reverts in between that depend on the moved op move WITH
      // it, after it, so a chain settles instead of each link blocking the next.
      const carried = new Set<CompletedOperation>([op]);
      for (let grew = true; grew;) {
        grew = false;
        for (const other of between) {
          if (carried.has(other) || !inPlace.has(other.logicalId)) continue;
          if ([...carried].some((c) => carriedBy(other, c))) {
            carried.add(other);
            grew = true;
          }
        }
      }
      // The dependency itself depends on the moved op: a cycle.
      if (carried.has(out[last]!)) continue;
      const staying = between.filter((other) => !carried.has(other));
      if (
        staying.some(
          (other) =>
            isStandaloneInlinePolicyType(other.resourceType) ||
            [...carried].some(
              (c) =>
                reach(other.logicalId).has(c.logicalId) ||
                (!inPlace.has(other.logicalId) && reach(c.logicalId).has(other.logicalId))
            )
        )
      ) {
        // go-to-k/cdkd#7535: walled off from its dependencies, the op cannot
        // go after them, so each dependency that can goes ahead of it instead.
        for (let at = last; at > from; at--) {
          if (deps.has(out[at]!.logicalId) && moveDependencyAhead(out, from, at, inPlace, reach)) {
            moved = true;
            break;
          }
        }
        continue;
      }
      const movedOps = [op, ...between.filter((other) => carried.has(other))];
      out.splice(from, last + 1 - from, ...staying, ...movedOps);
      moved = true;
    }
    if (!moved) break;
  }
  return out;
}

/**
 * go-to-k/cdkd#7535: moves the in-place revert at `last` to just before the op
 * at `from` that depends on it, when a wall keeps that op from going after its
 * dependencies
 * (a replacement's reversal the op names: the function must leave the new
 * layer before the reversal deletes it, while the role policy it depends on
 * reverts after the reversal). CloudFormation's `UPDATE_ROLLBACK` reverts the
 * policy first; reverse completion order left it last, and the function's
 * event invoke config was restored against the NEW policy and refused.
 *
 * The dependency passes only ops it does not reach, and of the ops that reach
 * it only in-place reverts, which want it first: every other pair keeps its
 * order, as the forward move's walls do. Neither it nor a passed op may be a
 * standalone inline policy (#4821).
 */
function moveDependencyAhead(
  out: CompletedOperation[],
  from: number,
  last: number,
  inPlace: ReadonlySet<string>,
  reach: (logicalId: string) => ReadonlySet<string>
): boolean {
  const dependency = out[last]!;
  if (isStandaloneInlinePolicyType(dependency.resourceType)) return false;
  const passed = out.slice(from, last);
  const dependencyReaches = reach(dependency.logicalId);
  if (
    passed.some(
      (other) =>
        isStandaloneInlinePolicyType(other.resourceType) ||
        dependencyReaches.has(other.logicalId) ||
        (!inPlace.has(other.logicalId) && reach(other.logicalId).has(dependency.logicalId))
    )
  ) {
    return false;
  }
  out.splice(last, 1);
  out.splice(from, 0, dependency);
  return true;
}
