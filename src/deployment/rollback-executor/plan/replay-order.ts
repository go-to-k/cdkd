import type { ResourceState } from '../../../types/state.js';
import type { Logger } from '../../../types/config.js';
import { type CompletedOperation } from '../types.js';
import { classifyRollbackOp, type ReplayMoves } from './classify.js';
import { isStandaloneInlinePolicyType } from '../../inline-policy-claims.js';
import { nearestMemberDependencies } from '../../deploy-engine/dependencies.js';
import { rolePoliciesBehind } from './role-policy-order.js';
import { computeImplicitDeleteEdges } from '../../../analyzer/implicit-delete-deps.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { shownLogicalId } from '../messages.js';
import { samePhysicalId } from '../../replacement-name-holder/name-keys.js';
import { canRecordSuperseded } from '../../superseded-resources.js';
import { isCustomResourceType } from '../../../provisioning/custom-resource-secure-references.js';

export interface ReplayStep {
  readonly op: CompletedOperation;
  readonly part: 'all' | 'recreate' | 'delete-new';
}

export type RenamedReversalTest = (op: CompletedOperation) => boolean;

interface Node {
  readonly op: CompletedOperation;
  readonly part: ReplayStep['part'];
  readonly write: boolean;
  readonly oldReady: boolean;
  readonly leaveNew: boolean;
  readonly deletesNew: boolean;
  readonly walled: boolean;
  /** Past this step, no later step of the op can keep its new copy. */
  readonly early: boolean;
}

const stringDeps = (deps: unknown): string[] =>
  Array.isArray(deps) ? deps.filter((d): d is string => typeof d === 'string') : [];

/**
 * Writes run after the old-template dependencies they need, deletes after live references move
 * off. A cycle-closing edge is dropped and logged, never an op.
 */
export function orderReplaySteps(
  base: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: Set<string>,
  renamed: RenamedReversalTest,
  logger?: Pick<Logger, 'warn'>,
  moves?: ReplayMoves,
  /** Each edge between two ops as it is asked for, before a cycle drops it. */
  onEdge?: (first: string, then: string) => void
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
      early: roles.early === true,
    });
  };
  const seen = new Set<string>();
  for (const op of base) {
    const first = !seen.has(op.logicalId);
    seen.add(op.logicalId);
    if (!first) {
      nodeOf(op, 'all', { walled: op.changeType !== 'CREATE' });
      continue;
    }
    if (op.changeType === 'CREATE') {
      const action = classifyRollbackOp(op, stateResources, orphanLogicalIds, moves);
      const leaves = action !== 'skip-already-done' && action !== 'skip-mismatch';
      nodeOf(op, 'all', { leaveNew: leaves, deletesNew: leaves });
      continue;
    }
    const action = classifyRollbackOp(op, stateResources, orphanLogicalIds, moves);
    if (action === 'revert' || action === 'skip-already-done' || action === 'restore-policies') {
      nodeOf(op, 'all', { write: true, oldReady: true, leaveNew: true, walled: true });
    } else if (action === 'reverse-replacement-readopt') {
      nodeOf(op, 'all', { leaveNew: true, deletesNew: true, walled: true });
    } else if (action === 'reverse-replacement') {
      const current = Object.hasOwn(stateResources, op.logicalId)
        ? stateResources[op.logicalId]
        : undefined;
      if (op.oldDeletedBeforeCreate === true) {
        nodeOf(op, 'all', {
          write: true,
          oldReady: true,
          leaveNew: true,
          walled: true,
          early: true,
        });
      } else if (renamed(op)) {
        const early = current !== undefined && !canRecordSuperseded(current, {});
        nodeOf(op, 'recreate', { write: true, oldReady: true, early });
        nodeOf(op, 'delete-new', { leaveNew: true, deletesNew: true, walled: true });
      } else if (op.oldResourceMaySurvive !== undefined) {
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
    if ((!allForward || a > b) && reaches(b, a)) {
      if (report) dropped.push({ first: nodes[a]!.op.logicalId, then: nodes[b]!.op.logicalId });
      return;
    }
    if (a > b) allForward = false;
    after[a]!.add(b);
  };
  // Batch each edge class, base-order edges first, so a cycle within a class keeps the base order.
  let batch: Array<[number, number, boolean]> = [];
  const edge = (a: number, b: number, report: boolean): void => {
    const first = nodes[a]!.op.logicalId;
    const then = nodes[b]!.op.logicalId;
    if (first !== then) onEdge?.(first, then);
    batch.push([a, b, report]);
  };
  const flush = (): void => {
    for (const [a, b, report] of batch.filter(([x, y]) => x < y)) add(a, b, report);
    for (const [a, b, report] of batch.filter(([x, y]) => x > y)) add(a, b, report);
    batch = [];
  };

  nodes.forEach((node, at) => {
    if (node.part === 'recreate') edge(at, at + 1, false);
  });

  flush();

  // A standalone inline policy is a wall no step-1 op crosses; a split re-create is not a wall
  // member.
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
  // A custom resource's revert may move it off its id, and the moved-id cleanup deletes that copy
  // only after its own readers' steps: they go before a delete of what the copy reads.
  const mayMoveOff = (id: string): boolean => {
    const op = firstNode.get(id)?.op;
    return op !== undefined && op.changeType !== 'CREATE' && isCustomResourceType(op.resourceType);
  };
  const readersThroughMoves = (id: string): string[] => {
    const seen = new Set<string>([id]);
    const out: string[] = [];
    const walk = (via: string): void => {
      for (const dependent of dependents.get(via) ?? []) {
        if (seen.has(dependent)) continue;
        seen.add(dependent);
        if (via !== id) out.push(dependent);
        if (mayMoveOff(dependent)) walk(dependent);
      }
    };
    walk(id);
    return out;
  };
  nodes.forEach((node, at) => {
    // IAM refuses a user delete while it has keys: a delete-first reversal of a user waits here for
    // the pure delete of a dependent access key, and for nothing else.
    const userFirst =
      node.op.oldDeletedBeforeCreate === true &&
      !node.deletesNew &&
      node.op.resourceType === 'AWS::IAM::User';
    if ((!node.deletesNew && !userFirst) || !nodesOf(node.op.logicalId).includes(node)) return;
    for (const dependent of dependents.get(node.op.logicalId) ?? []) {
      const from = leaveNewOf(dependent);
      if (from === undefined || from === at) continue;
      const by = nodes[from]!;
      if (
        userFirst &&
        (by.op.resourceType !== 'AWS::IAM::AccessKey' || !by.deletesNew || by.write)
      ) {
        continue;
      }
      edge(from, at, !userFirst);
    }
  });

  flush();

  // A copy-deleting step of a dependent may keep that copy: its outcome must be known before a step
  // that removes a new copy no later step can keep. A cycle (its re-create needs ours) drops it.
  nodes.forEach((node, at) => {
    if (!node.early) return;
    for (const dependent of dependents.get(node.op.logicalId) ?? []) {
      for (const by of nodesOf(dependent)) {
        // A delete-first reversal deletes its new copy without the role.
        if (by.deletesNew || (by.early && by.op.oldDeletedBeforeCreate === true)) {
          edge(indexOf.get(by)!, at, false);
        }
      }
    }
  });

  flush();

  // The implicit delete edges (an access key before its user) over the copies these steps delete.
  const scoped: Record<string, ResourceState> = {};
  for (const id of firstNode.keys()) {
    if (Object.hasOwn(stateResources, id)) scoped[id] = stateResources[id]!;
  }
  for (const { before: first, after: then } of computeImplicitDeleteEdges(scoped, stateResources)) {
    // Only the key-before-user edge: every other implicit edge keeps main's replay order.
    if (
      stateResources[first]?.resourceType !== 'AWS::IAM::AccessKey' ||
      stateResources[then]?.resourceType !== 'AWS::IAM::User'
    ) {
      continue;
    }
    const from = leaveNewOf(first);
    for (const node of nodesOf(then)) {
      const at = indexOf.get(node)!;
      if (from === undefined || from === at) continue;
      // A delete-first reversal deletes the new user too.
      if (node.deletesNew || node.op.oldDeletedBeforeCreate === true) edge(from, at, false);
    }
  }

  flush();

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

  // A reversal that cannot keep its new copy refuses over a dependent whose revert failed, so that
  // revert runs first unless its write needs the re-create. Late, so a cycle drops only these edges
  // or the cleanup's below.
  nodes.forEach((node, at) => {
    if (!node.early) return;
    for (const dependent of dependents.get(node.op.logicalId) ?? []) {
      for (const by of nodesOf(dependent)) {
        if (by.leaveNew) edge(indexOf.get(by)!, at, false);
      }
    }
  });

  flush();

  // Only an ordering of the moved-id cleanup, whose fallback is main's keep: a cycle drops these
  // first, never an edge above.
  nodes.forEach((node, at) => {
    const deletesCopy = node.deletesNew || (node.early && node.op.oldDeletedBeforeCreate === true);
    if (!deletesCopy || !nodesOf(node.op.logicalId).includes(node)) return;
    for (const reader of readersThroughMoves(node.op.logicalId)) {
      const from = leaveNewOf(reader);
      if (from !== undefined && from !== at) edge(from, at, false);
    }
  });

  flush();

  // A policy of a role a write reaches. Last: the write may not need the grant, so a cycle must drop
  // these and never an edge that keeps a copy its readers still name.
  const oldRecord = (id: string): ResourceState | undefined => {
    const op = firstNode.get(id)?.op;
    if (op === undefined) return Object.hasOwn(stateResources, id) ? stateResources[id] : undefined;
    return op.changeType === 'CREATE' ? undefined : op.previousState;
  };
  const grants = rolePoliciesBehind(
    new Set(writers),
    [...firstNode.keys()].filter(hasOldReady),
    [...Object.keys(stateResources), ...firstNode.keys()],
    oldRecord
  );
  nodes.forEach((node, at) => {
    if (!node.write) return;
    for (const policy of grants.get(node.op.logicalId) ?? []) edge(oldReadyOf(policy)!, at, false);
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
  const order = reversed.length === n ? reversed.reverse() : nodes.map((_, at) => at);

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
