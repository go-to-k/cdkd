import type { ResourceState } from '../../../types/state.js';
import type { Logger } from '../../../types/config.js';
import { type CompletedOperation } from '../types.js';
import { classifyRollbackOp } from './classify.js';
import { isStandaloneInlinePolicyType } from '../../inline-policy-claims.js';
import { nearestMemberDependencies } from '../../deploy-engine/dependencies.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { shownLogicalId } from '../messages.js';
import { samePhysicalId } from '../../replacement-name-holder/name-keys.js';

/**
 * One step of the completed-op replay. A reversal whose old resource comes
 * back under another physical id (`renamedReverseReplacement`, #5064) may run
 * as two steps, its re-create (`recreate`) and the delete of its new copy
 * (`delete-new`); every other op, and such a reversal whose two halves end up
 * adjacent, runs as one (`all`).
 */
export interface ReplayStep {
  readonly op: CompletedOperation;
  readonly part: 'all' | 'recreate' | 'delete-new';
}

/** The predicate `renamedReverseReplacement` (plan.ts) answers, injected to avoid an import cycle. */
export type RenamedReversalTest = (op: CompletedOperation) => boolean;

interface Node {
  readonly op: CompletedOperation;
  readonly part: ReplayStep['part'];
  /** Writes the op's OLD configuration: AWS checks its referents and grants. */
  readonly write: boolean;
  /** After it, the op's resource is at its old configuration (its old copy exists). */
  readonly oldReady: boolean;
  /** After it, the op's resource no longer names any new copy. */
  readonly leaveNew: boolean;
  /** Deletes a copy (a new copy, or a created resource) something may still name. */
  readonly deletesNew: boolean;
  /** Ordered against standalone inline policies (#4821). */
  readonly walled: boolean;
}

const stringDeps = (deps: unknown): string[] =>
  Array.isArray(deps) ? deps.filter((d): d is string => typeof d === 'string') : [];

/**
 * go-to-k/cdkd#7556: the ONE order the completed-op replay runs in, derived
 * from a single dependency relation over every op kind. It replaces the
 * per-kind reorders that each fixed one shape and left the next (#6423
 * delete-first after its dependencies, #7377 / #7535 in-place reverts after
 * theirs, #5064's re-create hoist, #6591 / #7292's readers after a moved
 * secret or revision, and step 2's CREATE deletes after every other op).
 *
 * The replay's steps, and what each needs of AWS (the trait CloudFormation's
 * `UPDATE_ROLLBACK` orders by, and the TLA+ model `specs/tla/rollback-order`
 * checks):
 *  - a WRITE of an old configuration (an in-place revert, a re-create of an
 *    old copy, a delete-first reversal) is refused unless what that
 *    configuration names or needs a grant from is at its old configuration
 *    too. So a write runs after the step that restores each op its OLD record
 *    reaches, walking through records no op changed and through ops whose
 *    old copy never left (a re-adopt, a created resource);
 *  - a DELETE of a copy (a replacement's new copy, a created resource) is
 *    refused, or for some types takes its dependents with it, while a live
 *    resource still names it. So it runs after the step that moves each op
 *    whose CURRENT record reaches it off it. A delete-first reversal's delete
 *    is exempt: the forward deleted the old copy under the same references.
 *
 * Writes follow the old template's dependencies and deletes the new one's;
 * an edge from a delete never leads back to a write (no delete restores an
 * old configuration, and a re-create precedes its own new copy's delete), so
 * over acyclic records the relation is acyclic and every constraint holds.
 *
 * The base order is today's: reverse completion order with #4821's inline
 * policy reversals, then the CREATE deletes dependents-first. A standalone
 * inline policy stays a wall no other step-1 op crosses (#4821). Each edge is
 * added unless it would close a cycle (malformed records, or a wall), class
 * by class and, within a class, those along the base order first: a dropped
 * edge is logged, its pair keeps the base order unless another edge moves it,
 * and no op is ever dropped. Among
 * the orders the edges allow, the one built from the END, taking the latest
 * base position each time: an op keeps its place unless a constraint moves
 * it, and an op another one needs is pulled AHEAD of it (a re-create runs
 * just before the first op naming its old copy, a CREATE's delete just before
 * the delete of the new copy it names) rather than its dependent pushed back.
 */
export function orderReplaySteps(
  /** The base order: step 1's ops, then the CREATE deletes (`replaySteps`, plan.ts). */
  base: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: Set<string>,
  renamed: RenamedReversalTest,
  logger?: Pick<Logger, 'warn'>
): ReplayStep[] {
  const nodes: Node[] = [];
  const nodeOf = (
    op: CompletedOperation,
    part: Node['part'],
    roles: Partial<Omit<Node, 'op' | 'part'>>
  ): void => {
    nodes.push({
      op,
      part,
      write: roles.write === true,
      oldReady: roles.oldReady === true,
      leaveNew: roles.leaveNew === true,
      deletesNew: roles.deletesNew === true,
      walled: roles.walled === true,
    });
  };
  // A segment lists each logical id once; a repeat keeps its place only.
  const seen = new Set<string>();
  for (const op of base) {
    const first = !seen.has(op.logicalId);
    seen.add(op.logicalId);
    if (!first) {
      nodeOf(op, 'all', { walled: op.changeType !== 'CREATE' });
      continue;
    }
    if (op.changeType === 'CREATE') {
      const action = classifyRollbackOp(op, stateResources, orphanLogicalIds);
      const leaves = action !== 'skip-already-done' && action !== 'skip-mismatch';
      nodeOf(op, 'all', { leaveNew: leaves, deletesNew: leaves });
      continue;
    }
    const action = classifyRollbackOp(op, stateResources, orphanLogicalIds);
    if (action === 'revert' || action === 'skip-already-done' || action === 'restore-policies') {
      // An op already at its old configuration still orders its readers: a
      // resumed replay settles a regenerated secret (#6597) or a moved
      // revision (#7292) at it.
      nodeOf(op, 'all', { write: true, oldReady: true, leaveNew: true, walled: true });
    } else if (action === 'reverse-replacement-readopt') {
      // The old copy never left: re-adopting it only deletes the new one.
      nodeOf(op, 'all', { leaveNew: true, deletesNew: true, walled: true });
    } else if (action === 'reverse-replacement') {
      const current = Object.hasOwn(stateResources, op.logicalId)
        ? stateResources[op.logicalId]
        : undefined;
      if (op.oldDeletedBeforeCreate === true) {
        nodeOf(op, 'all', { write: true, oldReady: true, leaveNew: true, walled: true });
      } else if (renamed(op)) {
        // go-to-k/cdkd#8632: a deferred or unconfirmed old delete splits too.
        // Its old copy is read at the replay: one AWS reports gone is
        // re-created at the first step, before the ops naming it; a survivor
        // is re-adopted at the delete step, as a retained one is.
        nodeOf(op, 'recreate', { write: true, oldReady: true });
        nodeOf(op, 'delete-new', { leaveNew: true, deletesNew: true, walled: true });
      } else if (op.oldResourceMaySurvive !== undefined) {
        // Its old id still held by another record: read and re-adopted at
        // its own step, as a retained one is.
        nodeOf(op, 'all', { leaveNew: true, deletesNew: true, walled: true });
      } else {
        nodeOf(op, 'all', {
          write: true,
          oldReady: true,
          leaveNew: true,
          deletesNew: current?.physicalId !== op.previousState?.physicalId,
          walled: true,
        });
      }
    } else if (
      (action === 'skip-mismatch' || action === 'skip-absent') &&
      op.changeType === 'UPDATE'
    ) {
      // go-to-k/cdkd#7746: a record that no longer matches this op as the
      // plan reads it (or none, `skip-absent`) may still be its old copy restored (by a newer
      // segment's replay, its ids moved since): the replay reads it again with
      // the moves it has by then, and rebuilds its move. Its readers wait for
      // that step, which itself waits for what its old record reaches, as an
      // op already at its old configuration does.
      nodeOf(op, 'all', { write: true, oldReady: true, leaveNew: true, walled: true });
    } else {
      nodeOf(op, 'all', { walled: true });
    }
  }

  const n = nodes.length;
  const firstNode = new Map<string, Node>();
  const indexOf = new Map<Node, number>();
  nodes.forEach((node, at) => {
    indexOf.set(node, at);
    // A split reversal's first node is its re-create; `nodesOf` adds the
    // delete that follows it, and `oldReadyOf` / `leaveNewOf` pick the half.
    if (!firstNode.has(node.op.logicalId)) firstNode.set(node.op.logicalId, node);
  });
  const nodesOf = (id: string): Node[] => {
    const first = firstNode.get(id);
    if (first === undefined) return [];
    const at = indexOf.get(first)!;
    const out = [first];
    const next = nodes[at + 1];
    if (first.part === 'recreate' && next?.op === first.op) out.push(next);
    return out;
  };
  const oldReadyOf = (id: string): number | undefined => {
    const node = nodesOf(id).find((x) => x.oldReady);
    return node === undefined ? undefined : indexOf.get(node);
  };
  const leaveNewOf = (id: string): number | undefined => {
    const node = nodesOf(id).find((x) => x.leaveNew);
    return node === undefined ? undefined : indexOf.get(node);
  };
  const isOp = (id: string): boolean => firstNode.has(id);
  const current = (id: string): unknown =>
    Object.hasOwn(stateResources, id) ? stateResources[id]?.dependencies : undefined;

  // Edges `a -> b`: node a runs first.
  const after: Array<Set<number>> = nodes.map(() => new Set<number>());
  let allForward = true;
  const reaches = (from: number, target: number): boolean => {
    const visited = new Set<number>([from]);
    const stack = [from];
    while (stack.length > 0) {
      const next = stack.pop()!;
      if (next === target) return true;
      for (const to of after[next]!) {
        if (!visited.has(to)) {
          visited.add(to);
          stack.push(to);
        }
      }
    }
    return false;
  };
  const dropped: Array<{ first: string; then: string }> = [];
  const add = (a: number, b: number, report: boolean): void => {
    if (a === b || after[a]!.has(b)) return;
    // Edges along the base order alone cannot close a cycle.
    if ((!allForward || a > b) && reaches(b, a)) {
      if (report) dropped.push({ first: nodes[a]!.op.logicalId, then: nodes[b]!.op.logicalId });
      return;
    }
    if (a > b) allForward = false;
    after[a]!.add(b);
  };
  // Each class of edges is added in one batch, the ones along the base order
  // first: where two of a class close a cycle, the pair keeps the base order.
  let batch: Array<[number, number, boolean]> = [];
  const edge = (a: number, b: number, report: boolean): void => {
    batch.push([a, b, report]);
  };
  const flush = (): void => {
    for (const [a, b, report] of batch.filter(([x, y]) => x < y)) add(a, b, report);
    for (const [a, b, report] of batch.filter(([x, y]) => x > y)) add(a, b, report);
    batch = [];
  };

  // 1. A split reversal re-creates its old copy before deleting its new one.
  nodes.forEach((node, at) => {
    if (node.part === 'recreate') edge(at, at + 1, false);
  });

  flush();

  // 2. A standalone inline policy is a wall no step-1 op crosses (#4821).
  //    Linking each op to the nearest wall on either side is the same order
  //    in O(n) edges. A split re-create is no wall member: it runs where the
  //    first op naming its old copy needs it, as #5064's hoist did.
  let wall = -1;
  for (let at = 0; at < n; at++) {
    const node = nodes[at]!;
    if (!node.walled) continue;
    if (isStandaloneInlinePolicyType(node.op.resourceType)) {
      for (let before = wall + 1; before < at; before++) {
        if (nodes[before]!.walled) edge(before, at, false);
      }
      if (wall >= 0) edge(wall, at, false);
      wall = at;
    } else if (wall >= 0) {
      edge(wall, at, false);
    }
  }

  flush();

  // 3. A write after the step that restores each op its OLD record reaches,
  //    through records no op changed and through ops with no such step (a
  //    re-adopt, a skip): both keep their old record's dependencies.
  const writers = nodes.filter((node) => node.write).map((node) => node.op.logicalId);
  const hasOldReady = (id: string): boolean => oldReadyOf(id) !== undefined;
  const oldDeps = (id: string): string[] => {
    const node = firstNode.get(id);
    if (node === undefined) return stringDeps(current(id));
    if (node.op.changeType === 'CREATE') return [];
    return stringDeps(node.op.previousState?.dependencies);
  };
  const oldNearest = nearestMemberDependencies(writers, oldDeps, hasOldReady);
  nodes.forEach((node, at) => {
    if (!node.write) return;
    for (const dep of oldNearest.get(node.op.logicalId) ?? []) {
      const from = oldReadyOf(dep);
      if (from !== undefined && from !== at) edge(from, at, true);
    }
  });

  flush();

  // 4. A delete after the step that moves each op whose CURRENT record reaches
  //    the deleted copy off it, through records no op changed.
  const newNearest = nearestMemberDependencies(
    [...firstNode.keys()],
    (id) => stringDeps(current(id)),
    isOp
  );
  const dependents = new Map<string, string[]>();
  for (const [id, deps] of newNearest) {
    for (const dep of deps) {
      const list = dependents.get(dep) ?? [];
      list.push(id);
      dependents.set(dep, list);
    }
  }
  nodes.forEach((node, at) => {
    if (!node.deletesNew || !nodesOf(node.op.logicalId).includes(node)) return;
    for (const dependent of dependents.get(node.op.logicalId) ?? []) {
      const from = leaveNewOf(dependent);
      if (from !== undefined && from !== at) edge(from, at, true);
    }
  });

  flush();

  // 5. A re-create of an old copy after the delete of a new copy holding its
  //    old physical id (a chain of renames hands a name down). Last: when
  //    dropped, the replay re-checks the holder before the re-create and
  //    otherwise runs the reversal whole at its delete step.
  nodes.forEach((node, at) => {
    if (!node.write || node.op.changeType !== 'UPDATE') return;
    const oldId = node.op.previousState?.physicalId;
    if (typeof oldId !== 'string' || oldId === '') return;
    const oldType = node.op.previousState?.resourceType ?? node.op.resourceType;
    nodes.forEach((holder, from) => {
      if (!holder.deletesNew || holder.op === node.op || holder.op.changeType === 'CREATE') return;
      const held = Object.hasOwn(stateResources, holder.op.logicalId)
        ? stateResources[holder.op.logicalId]
        : undefined;
      if (typeof held?.physicalId !== 'string') return;
      if (
        held.physicalId === oldId ||
        (held.resourceType === oldType && samePhysicalId(oldType, held.physicalId, oldId))
      ) {
        edge(from, at, true);
      }
    });
  });

  flush();

  if (dropped.length > 0 && logger !== undefined) {
    const pairs = [
      ...new Set(dropped.map((d) => `${shownLogicalId(d.first)} before ${shownLogicalId(d.then)}`)),
    ];
    logger.warn(
      safeMsg`  Rollback: cannot also order ${pairs.join(', ')}: together with the other ordering constraints (the dependencies their records list, a standalone inline policy's place, or a name one replacement hands to another) they form a cycle, so those keep the reverse of the order the deploy completed them in.`
    );
  }

  // Build the order from the END: each time, the latest base position among
  // the nodes whose successors are all placed.
  const outdegree = after.map((tos) => tos.size);
  const before: Array<number[]> = nodes.map(() => []);
  after.forEach((tos, from) => {
    for (const to of tos) before[to]!.push(from);
  });
  const ready = new Set<number>();
  for (let at = 0; at < n; at++) if (outdegree[at] === 0) ready.add(at);
  const reversed: number[] = [];
  while (ready.size > 0) {
    let pick = -1;
    for (const at of ready) if (at > pick) pick = at;
    ready.delete(pick);
    reversed.push(pick);
    for (const from of before[pick]!) {
      outdegree[from]!--;
      if (outdegree[from] === 0) ready.add(from);
    }
  }
  // Every edge was checked against a cycle; this is a guard, never a drop.
  const order = reversed.length === n ? reversed.reverse() : nodes.map((_, at) => at);

  // A split reversal whose halves stayed adjacent runs as one op, as before.
  const steps: ReplayStep[] = [];
  for (let i = 0; i < order.length; i++) {
    const node = nodes[order[i]!]!;
    const next = order[i + 1] === undefined ? undefined : nodes[order[i + 1]!];
    if (node.part === 'recreate' && next?.op === node.op && next.part === 'delete-new') {
      steps.push({ op: node.op, part: 'all' });
      i++;
      continue;
    }
    steps.push({ op: node.op, part: node.part });
  }
  return steps;
}
