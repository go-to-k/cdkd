/** An edge means delete X before Y. Break cycles before dispatch: DagExecutor rejects on deadlock. */
import {
  type ImplicitDeleteEdge,
  type CleanupTarget,
  projectCleanupTarget,
  cleanupRetainedRefs,
  computeImplicitDeleteEdges,
  typesDeletedBefore,
} from '../../../analyzer/implicit-delete-deps.js';
import { nearestMemberDependencies } from '../dependencies.js';

export interface CleanupOrderNode extends CleanupTarget {
  readonly id: string;
  readonly kind: 'deferred' | 'carried' | 'removal';
  readonly logicalId: string;
  readonly resourceType: string;
  readonly dependencies: readonly string[];
  readonly physicalId?: string;
  readonly properties?: Record<string, unknown>;
  readonly retainedRefs?: ReadonlySet<string>;
  /** Removals to run first where no other order forbids it. */
  readonly follows?: readonly string[];
}

type Edges = Map<string, Set<string>>;

const emptyEdges = (nodes: readonly CleanupOrderNode[]): Edges =>
  new Map(nodes.map((node) => [node.id, new Set<string>()]));

export const removalNodeId = (logicalId: string): string => `removal#${logicalId}`;

export interface NestedCleanupRows {
  readonly rows: readonly string[];
  /** What a resource depended on in the old template, for every resource of the stack. */
  readonly dependenciesOf: (logicalId: string) => readonly string[];
}

/** A nested stack's cleanup takes its row's place; own nodes wait for every nested one they can. */
export function cleanupDeleteOrder(
  nodes: readonly CleanupOrderNode[],
  removalOrder: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
  nestedRows?: NestedCleanupRows
): Map<string, Set<string>> {
  const strong = emptyEdges(nodes);
  const typed = emptyEdges(nodes);
  const kindOf = new Map(nodes.map((node) => [node.id, node.kind]));
  const bothRemovals = (a: string, b: string): boolean =>
    kindOf.get(a) === 'removal' && kindOf.get(b) === 'removal';
  // Seed from removalOrder so implicit edges see paths through kept records before testing for
  // cycles.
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
  const placed = nestedRows !== undefined && nestedRows.rows.length > 0 ? nestedRows : undefined;
  const ofCarried: ImplicitDeleteEdge[] = [];
  for (const user of nodes) {
    for (const dep of user.dependencies) {
      if (dep === user.logicalId) continue;
      for (const used of byLogicalId.get(dep) ?? []) {
        if (bothRemovals(used.id, user.id)) continue;
        if (placed !== undefined && (used.kind === 'carried' || user.kind === 'carried')) {
          ofCarried.push({ before: user.id, after: used.id });
        } else strong.get(used.id)!.add(user.id);
      }
    }
  }
  if (placed !== undefined) {
    // Before the edges inferred below, which yield to a recorded dependency.
    existing.push(...placeNestedRows(strong, nodes, placed, ofCarried));
  }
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
  for (const cycle of cyclesOf(union(strong, typed))) {
    for (const id of cycle) for (const other of cycle) typed.get(id)?.delete(other);
  }
  const waitsFor = union(strong, typed);
  for (const cycle of cyclesOf(waitsFor)) {
    for (const id of cycle) for (const other of cycle) waitsFor.get(id)!.delete(other);
  }
  addWeakCarriedOrder(nodes, waitsFor);
  for (const node of nodes) {
    for (const first of (node.follows ?? []).map(removalNodeId)) {
      if (!waitsFor.has(first) || reachedFrom(waitsFor, [first]).has(node.id)) continue;
      waitsFor.get(node.id)!.add(first);
    }
  }
  // A nested stack can hold an old user no current dependency names. No cycle: only a node the
  // nested one does not wait for gets the edge.
  for (const nested of (nestedRows?.rows ?? []).map(nestedNodeId)) {
    const first = reachedFrom(waitsFor, [nested]);
    for (const node of nodes) if (!first.has(node.id)) waitsFor.get(node.id)!.add(nested);
  }
  return waitsFor;
}

export const nestedNodeId = (row: string): string => `nested#${row}`;

function reachedFrom(waitsFor: Edges, starts: Iterable<string>): Set<string> {
  const seen = new Set<string>();
  const stack = [...starts];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(waitsFor.get(id) ?? []));
  }
  return seen;
}

function placeNestedRows(
  waitsFor: Edges,
  nodes: readonly CleanupOrderNode[],
  { rows, dependenciesOf }: NestedCleanupRows,
  directOfCarried: readonly ImplicitDeleteEdge[]
): ImplicitDeleteEdge[] {
  const added: ImplicitDeleteEdge[] = [];
  const isRow = new Set(rows);
  const own = new Map<string, string[]>();
  for (const node of nodes) own.set(node.logicalId, [...(own.get(node.logicalId) ?? []), node.id]);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  // A resource between the two may have nothing to clean up: go through its record.
  const nearest = nearestMemberDependencies(
    [...rows, ...byId.keys()],
    (id) => byId.get(id)?.dependencies ?? dependenciesOf(id),
    (id) => isRow.has(id) || own.has(id)
  );
  const wanted: ImplicitDeleteEdge[] = [];
  for (const row of rows) waitsFor.set(nestedNodeId(row), new Set());
  for (const [user, dependencies] of nearest) {
    const node = byId.get(user);
    const before = node?.id ?? nestedNodeId(user);
    for (const dep of dependencies) {
      if (dep === node?.logicalId) continue;
      for (const after of isRow.has(dep) ? [nestedNodeId(dep)] : own.get(dep)!) {
        // The delete phase already ordered two removals.
        if (byId.get(after)?.kind === 'removal' && node?.kind === 'removal') continue;
        wanted.push({ before, after });
      }
    }
  }
  // An earlier deploy's copy may follow an older template: its edges yield to the others.
  const isOfCarried = ({ before, after }: ImplicitDeleteEdge): boolean =>
    byId.get(before)?.kind === 'carried' || byId.get(after)?.kind === 'carried';
  for (const edge of [
    ...wanted.filter((e) => !isOfCarried(e)),
    ...directOfCarried,
    ...wanted.filter(isOfCarried),
  ]) {
    if (reachedFrom(waitsFor, [edge.before]).has(edge.after)) continue;
    waitsFor.get(edge.after)!.add(edge.before);
    added.push(edge);
  }
  return added;
}

function union(a: Edges, b: Edges): Edges {
  const out: Edges = new Map();
  for (const [id, edges] of a) out.set(id, new Set([...edges, ...(b.get(id) ?? [])]));
  return out;
}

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
