/**
 * go-to-k/cdkd#7209: the delete order of a cleanup pass's old copies (the
 * deferred deletes of this deploy's replacements, and the superseded entries
 * an earlier deploy recorded), as one dependency graph for `DagExecutor`.
 *
 * Built from each old copy's OWN record, never from the live
 * `state.resources`: an old copy's record is not the live row of its logical
 * id. Two kinds of edge, both "delete X before Y":
 *
 * - an old copy whose record depends on logical id `L` goes before every old
 *   copy of `L` (an old subnet before its old VPC, go-to-k/cdkd#6374);
 * - an old copy of a type `typesDeletedBefore` names for type `T` goes before
 *   every old copy of type `T` (an old Lambda before an old subnet).
 *
 * A cycle among old copies would stall `DagExecutor` (it rejects on deadlock),
 * so the edges among the members of each cycle are dropped before dispatch:
 * those rows run side by side once everything outside the cycle they wait for
 * is done, as the former waves ran whatever a cycle left at once.
 */
import { typesDeletedBefore } from '../../../analyzer/implicit-delete-deps.js';

/** One old copy as the order sees it. `id` is the node's namespaced id. */
export interface CleanupOrderNode {
  readonly id: string;
  readonly logicalId: string;
  readonly resourceType: string;
  readonly dependencies: readonly string[];
}

/**
 * Per node id, the ids of the nodes it waits for (deleted before it). Linear
 * in nodes plus edges: lookups go through per-logical-id and per-type indexes.
 */
export function cleanupDeleteOrder(nodes: readonly CleanupOrderNode[]): Map<string, Set<string>> {
  const waitsFor = new Map<string, Set<string>>(nodes.map((node) => [node.id, new Set<string>()]));
  const byLogicalId = new Map<string, CleanupOrderNode[]>();
  const byType = new Map<string, CleanupOrderNode[]>();
  for (const node of nodes) {
    const sameId = byLogicalId.get(node.logicalId);
    if (sameId === undefined) byLogicalId.set(node.logicalId, [node]);
    else sameId.push(node);
    const sameType = byType.get(node.resourceType);
    if (sameType === undefined) byType.set(node.resourceType, [node]);
    else sameType.push(node);
  }
  for (const user of nodes) {
    for (const dep of user.dependencies) {
      // An old copy and another old copy of its own logical id are no edge.
      if (dep === user.logicalId) continue;
      for (const used of byLogicalId.get(dep) ?? []) waitsFor.get(used.id)!.add(user.id);
    }
  }
  for (const [type, later] of byType) {
    for (const earlierType of typesDeletedBefore(type)) {
      if (earlierType === type) continue;
      for (const earlier of byType.get(earlierType) ?? []) {
        for (const node of later) waitsFor.get(node.id)!.add(earlier.id);
      }
    }
  }
  for (const cycle of cyclesOf(waitsFor)) {
    for (const id of cycle) {
      const edges = waitsFor.get(id)!;
      for (const other of cycle) edges.delete(other);
    }
  }
  return waitsFor;
}

/** The strongly connected components of more than one node (Tarjan, iterative). */
function cyclesOf(waitsFor: ReadonlyMap<string, ReadonlySet<string>>): Set<string>[] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: Set<string>[] = [];
  let next = 0;
  for (const root of waitsFor.keys()) {
    if (index.has(root)) continue;
    const frames: Array<{ id: string; edges: Iterator<string> }> = [];
    const open = (id: string): void => {
      index.set(id, next);
      low.set(id, next);
      next++;
      stack.push(id);
      onStack.add(id);
      frames.push({ id, edges: (waitsFor.get(id) ?? new Set<string>()).values() });
    };
    open(root);
    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!;
      const step = frame.edges.next();
      if (!step.done) {
        const to = step.value;
        if (!waitsFor.has(to)) continue;
        if (!index.has(to)) open(to);
        else if (onStack.has(to)) low.set(frame.id, Math.min(low.get(frame.id)!, index.get(to)!));
        continue;
      }
      frames.pop();
      const parent = frames[frames.length - 1];
      if (parent !== undefined) {
        low.set(parent.id, Math.min(low.get(parent.id)!, low.get(frame.id)!));
      }
      if (low.get(frame.id) !== index.get(frame.id)) continue;
      const component = new Set<string>();
      for (let member = stack.pop(); member !== undefined; member = stack.pop()) {
        onStack.delete(member);
        component.add(member);
        if (member === frame.id) break;
      }
      if (component.size > 1) cycles.push(component);
    }
  }
  return cycles;
}
