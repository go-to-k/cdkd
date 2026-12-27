export interface RecordedDependency {
  /** The resource whose record lists `on`. */
  id: string;
  on: string;
}

type RecordedResources = Record<
  string,
  { physicalId?: string; properties?: Record<string, unknown>; dependencies?: string[] }
>;

/**
 * The recorded dependencies to leave out so that the rest hold no cycle. A deploy that fails partway
 * leaves records of the old and the new template side by side, which can name each other.
 */
export function cycleClosingDependencies(resources: RecordedResources): RecordedDependency[] {
  const own = (id: string): RecordedResources[string] | undefined =>
    Object.hasOwn(resources, id) ? resources[id] : undefined;
  const dependenciesOf = (id: string): string[] => {
    const deps: unknown = own(id)?.dependencies;
    if (!Array.isArray(deps)) return [];
    return [...new Set(deps)].filter((d): d is string => typeof d === 'string' && !!own(d));
  };
  const looped = idsLeftInCycles(Object.keys(resources), dependenciesOf);
  if (looped.size === 0) return [];

  const candidates = [...looped].flatMap((id) =>
    dependenciesOf(id)
      .filter((on) => looped.has(on))
      .map((on) => ({ id, on }))
  );
  // AWS refuses to delete a resource another one still names, so those edges are placed first.
  const named = candidates.filter(({ id, on }) => holds(own(id)?.properties, own(on)?.physicalId));
  const kept = new Map<string, Set<string>>();
  const dropped: RecordedDependency[] = [];
  for (const edge of new Set([...named, ...candidates])) {
    if (reaches(kept, edge.on, edge.id)) {
      dropped.push(edge);
      continue;
    }
    const set = kept.get(edge.id);
    if (set) set.add(edge.on);
    else kept.set(edge.id, new Set([edge.on]));
  }
  return dropped;
}

/** The ids on a cycle, and any that only lie between two cycles. */
function idsLeftInCycles(ids: string[], dependenciesOf: (id: string) => string[]): Set<string> {
  const left = new Set(ids);
  const forward = new Map(ids.map((id) => [id, dependenciesOf(id)]));
  const backward = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const [id, deps] of forward) for (const on of deps) backward.get(on)!.push(id);
  for (const [out, into] of [
    [forward, backward],
    [backward, forward],
  ] as const) {
    const open = new Map(
      [...left].map((id) => [id, out.get(id)!.filter((other) => left.has(other)).length])
    );
    const free = [...left].filter((id) => open.get(id) === 0);
    for (let id = free.pop(); id !== undefined; id = free.pop()) {
      left.delete(id);
      for (const other of into.get(id)!) {
        if (!left.has(other)) continue;
        const rest = open.get(other)! - 1;
        open.set(other, rest);
        if (rest === 0) free.push(other);
      }
    }
  }
  return left;
}

function reaches(edges: ReadonlyMap<string, ReadonlySet<string>>, from: string, to: string) {
  const seen = new Set([from]);
  const queue = [from];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (id === to) return true;
    for (const next of edges.get(id) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return false;
}

function holds(value: unknown, physicalId: string | undefined): boolean {
  if (!physicalId) return false;
  if (typeof value === 'string') return value.includes(physicalId);
  if (typeof value !== 'object' || value === null) return false;
  return Object.values(value).some((member) => holds(member, physicalId));
}
