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
 * The order is a stable topological order of the step-1 list (#7535). Two
 * kinds of constraint feed it:
 *  - HARD, kept from the input order and never broken: every pair one of whose
 *    ops reaches the other (`opReach`, any kind) unless both are in-place
 *    reverts and the reach is the revert's own dependency, and every pair with
 *    a standalone inline policy (#4821's writer-before-policy order). A
 *    replacement's reversal therefore keeps its place against every op it
 *    reads or that reads it, as #6423's and #7292's reorders expect.
 *  - SOFT: an in-place revert after each in-place revert its OLD record
 *    reaches through unchanged records. Each is added unless, with the hard
 *    ones and the soft ones already added, it would close a cycle; that
 *    dependency then keeps its input-order place.
 * Ties go to the earlier input position, so an op no constraint moves keeps
 * its place. A function walled off from its role policy by the reversal of a
 * layer it names thus still gets the policy reverted first: the policy goes
 * ahead instead of the function going after (#7535).
 */
export function orderInPlaceRevertsAfterDependencies(
  ops: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: Set<string> = new Set()
): CompletedOperation[] {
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
  if (inPlace.size < 2) return [...ops];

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
  // direct-only check misses an op that reaches another through one.
  const reach = opReach(ops, stateResources);

  // Nodes are input positions. Edges aim at an id's FIRST position, the one
  // the replay itself reads (`stepOneIds` in `replay-completed.ts`); a segment
  // lists each logical id once, so a second position only keeps its place.
  const n = ops.length;
  const firstAt = new Map<string, number>();
  ops.forEach((op, at) => {
    if (!firstAt.has(op.logicalId)) firstAt.set(op.logicalId, at);
  });
  const after: Array<Set<number>> = ops.map(() => new Set<number>());
  const hard = (a: number, b: number): void => {
    if (a !== b) after[Math.min(a, b)]!.add(Math.max(a, b));
  };
  const isSoft = (from: string, to: string): boolean =>
    inPlace.has(from) && inPlace.has(to) && nearest.get(from)?.has(to) === true;
  ops.forEach((op, at) => {
    for (const other of reach(op.logicalId)) {
      const to = firstAt.get(other);
      if (to !== undefined && !isSoft(op.logicalId, other)) hard(at, to);
    }
  });
  // A standalone inline policy is a barrier no op crosses. Linking each op to
  // the nearest barrier on either side is the same order in O(n) edges.
  let barrier = -1;
  for (let at = 0; at < n; at++) {
    if (isStandaloneInlinePolicyType(ops[at]!.resourceType)) {
      for (let before = barrier + 1; before < at; before++) hard(before, at);
      if (barrier >= 0) hard(barrier, at);
      barrier = at;
    } else if (barrier >= 0) {
      hard(barrier, at);
    }
  }

  const reaches = (from: number, target: number): boolean => {
    const seen = new Set<number>([from]);
    const stack = [from];
    while (stack.length > 0) {
      const next = stack.pop()!;
      if (next === target) return true;
      for (const to of after[next]!) {
        if (!seen.has(to)) {
          seen.add(to);
          stack.push(to);
        }
      }
    }
    return false;
  };
  ops.forEach((op, at) => {
    if (!inPlace.has(op.logicalId)) return;
    const deps = [...(nearest.get(op.logicalId) ?? [])]
      .map((id) => firstAt.get(id))
      .filter((d): d is number => d !== undefined && d !== at)
      .sort((x, y) => x - y);
    for (const dep of deps) {
      // dep before op, unless op already has to precede dep.
      if (!reaches(at, dep)) after[dep]!.add(at);
    }
  });

  // Kahn's algorithm, always taking the earliest ready input position.
  const indegree = new Array<number>(n).fill(0);
  for (const tos of after) for (const to of tos) indegree[to]!++;
  const ready: number[] = [];
  for (let at = 0; at < n; at++) if (indegree[at] === 0) ready.push(at);
  const out: CompletedOperation[] = [];
  while (ready.length > 0) {
    ready.sort((x, y) => x - y);
    const next = ready.shift()!;
    out.push(ops[next]!);
    for (const to of after[next]!) {
      indegree[to]!--;
      if (indegree[to] === 0) ready.push(to);
    }
  }
  // Every edge is either along the input order or checked against a cycle.
  return out.length === n ? out : [...ops];
}
