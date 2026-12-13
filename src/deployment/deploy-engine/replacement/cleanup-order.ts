/**
 * go-to-k/cdkd#7209: the delete order of a cleanup pass (the deferred deletes
 * of this deploy's replacements, the superseded entries an earlier deploy
 * recorded, and the resources removed from the template), as one dependency
 * graph for `DagExecutor`, as CloudFormation's cleanup phase orders them.
 *
 * Built from each node's OWN record, never from the live `state.resources`:
 * an old copy's record is not the live row of its logical id. Every edge
 * reads "delete X before Y":
 *
 * - recorded: a node whose record depends on logical id `L` goes before every
 *   other node of `L` (an old subnet before its old VPC, go-to-k/cdkd#6374; an
 *   old alias before the removed version it points at, go-to-k/cdkd#6977; a
 *   removed resource before the old copy of a replaced one it used);
 * - per resource: `computeImplicitDeleteEdges` over the records (a composite
 *   alarm before the alarm its rule names);
 * - type pair: a node of a type `typesDeletedBefore` names for type `T` goes
 *   before every node of type `T` (an old Events rule before an old event bus);
 * - between two removals, only `removalOrder` (`buildDeletionDependencies`,
 *   the order the removal deletes always took);
 * - weak: a carried old copy no other edge touches goes after every deferred
 *   old copy and every removal, as the carried ones always did. A use no
 *   record shows would otherwise let a carried delete wait out an "in use"
 *   refusal in a slot while the delete releasing it cannot start.
 *
 * A cycle would stall `DagExecutor` (it rejects on deadlock), so it is broken
 * before dispatch: first the type-pair edges inside each cycle go, keeping the
 * recorded order; the edges inside each cycle still left then go too, and those
 * rows run side by side once everything outside it they wait for is done, as
 * the former waves ran whatever a cycle left at once.
 */
import {
  type ImplicitDeleteEdge,
  type CleanupTarget,
  projectCleanupTarget,
  cleanupRetainedRefs,
  computeImplicitDeleteEdges,
  typesDeletedBefore,
} from '../../../analyzer/implicit-delete-deps.js';

/** One node as the order sees it. `id` is the node's namespaced id. */
export interface CleanupOrderNode extends CleanupTarget {
  readonly id: string;
  readonly kind: 'deferred' | 'carried' | 'removal';
  readonly logicalId: string;
  readonly resourceType: string;
  readonly dependencies: readonly string[];
  readonly physicalId?: string;
  readonly properties?: Record<string, unknown>;
  readonly retainedRefs?: ReadonlySet<string>;
}

type Edges = Map<string, Set<string>>;

const emptyEdges = (nodes: readonly CleanupOrderNode[]): Edges =>
  new Map(nodes.map((node) => [node.id, new Set<string>()]));

/** The node id of a removed resource in the cleanup pass (a logical id holds no `#`). */
export const removalNodeId = (logicalId: string): string => `removal#${logicalId}`;

/**
 * Per node id, the ids of the nodes it waits for (deleted before it). The
 * recorded and type-pair lookups go through per-logical-id and per-type
 * indexes. `removalOrder`: per removed logical id, the removed logical ids
 * deleted before it.
 */
export function cleanupDeleteOrder(
  nodes: readonly CleanupOrderNode[],
  removalOrder: ReadonlyMap<string, ReadonlySet<string>> = new Map()
): Map<string, Set<string>> {
  const strong = emptyEdges(nodes);
  const typed = emptyEdges(nodes);
  const kindOf = new Map(nodes.map((node) => [node.id, node.kind]));
  // Two removals are ordered by `removalOrder` alone.
  const bothRemovals = (a: string, b: string): boolean =>
    kindOf.get(a) === 'removal' && kindOf.get(b) === 'removal';
  // A path through a kept record exists only in removalOrder. Let the
  // implicit edges for old copies see it before deciding what would cycle.
  const existing: ImplicitDeleteEdge[] = [];
  for (const [removed, before] of removalOrder) {
    const id = removalNodeId(removed);
    if (!strong.has(id)) continue;
    for (const other of before) {
      const otherId = removalNodeId(other);
      if (otherId === id || !strong.has(otherId)) continue;
      strong.get(id)!.add(otherId);
      existing.push({ before: otherId, after: id });
    }
  }
  const byLogicalId = new Map<string, CleanupOrderNode[]>();
  const byType = new Map<string, CleanupOrderNode[]>();
  const index = (map: Map<string, CleanupOrderNode[]>, key: string, node: CleanupOrderNode) => {
    const list = map.get(key);
    if (list === undefined) map.set(key, [node]);
    else list.push(node);
  };
  for (const node of nodes) {
    index(byLogicalId, node.logicalId, node);
    index(byType, node.resourceType, node);
  }
  for (const user of nodes) {
    for (const dep of user.dependencies) {
      // An old copy and another old copy of its own logical id are no edge.
      if (dep === user.logicalId) continue;
      for (const used of byLogicalId.get(dep) ?? []) {
        if (!bothRemovals(used.id, user.id)) strong.get(used.id)!.add(user.id);
      }
    }
  }
  // Keyed by node id, so the edges come back in node ids. Each dependency maps
  // to every node of that logical id, so the edges' cycle guard sees the
  // strong edges above (over-approximated: it only skips more).
  const records = Object.fromEntries(
    nodes.map((node) => [
      node.id,
      {
        resourceType: node.resourceType,
        ...(node.physicalId !== undefined && { physicalId: node.physicalId }),
        ...(node.properties !== undefined && { properties: node.properties }),
        ...projectCleanupTarget(node),
        ...(node.retainedRefs !== undefined && { [cleanupRetainedRefs]: node.retainedRefs }),
        dependencies: node.dependencies.flatMap((dep) =>
          dep === node.logicalId ? [] : (byLogicalId.get(dep) ?? []).map((used) => used.id)
        ),
      },
    ])
  );
  for (const { before, after } of computeImplicitDeleteEdges(records, records, existing)) {
    if (
      before !== after &&
      strong.has(before) &&
      strong.has(after) &&
      !bothRemovals(before, after)
    ) {
      strong.get(after)!.add(before);
    }
  }
  for (const [type, later] of byType) {
    for (const earlierType of typesDeletedBefore(type)) {
      if (earlierType === type) continue;
      for (const earlier of byType.get(earlierType) ?? []) {
        for (const node of later) {
          if (bothRemovals(node.id, earlier.id) || strong.get(node.id)!.has(earlier.id)) continue;
          typed.get(node.id)!.add(earlier.id);
        }
      }
    }
  }
  // A cycle: the type-pair edges inside it go first.
  for (const cycle of cyclesOf(union(strong, typed))) {
    for (const id of cycle) for (const other of cycle) typed.get(id)!.delete(other);
  }
  const waitsFor = union(strong, typed);
  // Still a cycle on recorded edges alone: every edge inside it goes.
  for (const cycle of cyclesOf(waitsFor)) {
    for (const id of cycle) for (const other of cycle) waitsFor.get(id)!.delete(other);
  }
  addWeakCarriedOrder(nodes, waitsFor);
  return waitsFor;
}

function union(a: Edges, b: Edges): Edges {
  const out: Edges = new Map();
  for (const [id, edges] of a) out.set(id, new Set([...edges, ...(b.get(id) ?? [])]));
  return out;
}

/**
 * A carried node no edge touches waits for every deferred and removal node.
 * It has no edge, so this adds no cycle.
 */
function addWeakCarriedOrder(nodes: readonly CleanupOrderNode[], waitsFor: Edges): void {
  const touched = new Set<string>();
  for (const [id, edges] of waitsFor) {
    if (edges.size === 0) continue;
    touched.add(id);
    for (const other of edges) touched.add(other);
  }
  const deferred = nodes.filter((node) => node.kind !== 'carried').map((node) => node.id);
  if (deferred.length === 0) return;
  for (const node of nodes) {
    if (node.kind !== 'carried' || touched.has(node.id)) continue;
    for (const id of deferred) waitsFor.get(node.id)!.add(id);
  }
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
