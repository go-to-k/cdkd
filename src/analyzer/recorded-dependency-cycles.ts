import {
  HANDLER_TYPES,
  computeImplicitDeleteEdges,
  isCustomResourceType,
  orderingDependencies,
  type DeleteOrderingResource,
  type ImplicitDeleteEdge,
} from './implicit-delete-deps.js';

const RUNTIME_TYPES: ReadonlySet<string> = new Set([...HANDLER_TYPES, 'AWS::IAM::Role']);

export interface RecordedDependency {
  /** The resource whose record lists `on`. */
  id: string;
  on: string;
}

export interface AcyclicDeleteEdges {
  leftOut: RecordedDependency[];
  implicit: ImplicitDeleteEdge[];
}

/**
 * The recorded dependencies to leave out, and the implicit delete edges, that together hold no
 * cycle. A deploy that fails partway leaves records of the old and the new template side by side,
 * which can name each other.
 */
export function acyclicDeleteEdges(
  resources: Record<string, DeleteOrderingResource>
): AcyclicDeleteEdges {
  const own = (id: string): DeleteOrderingResource | undefined =>
    Object.hasOwn(resources, id) ? resources[id] : undefined;
  const dependenciesOf = (id: string): string[] => {
    const deps: unknown = own(id)?.dependencies;
    if (!Array.isArray(deps)) return [];
    return [...new Set(deps)].filter((d): d is string => typeof d === 'string' && !!own(d));
  };
  const looped = idsLeftInCycles(Object.keys(resources), dependenciesOf);
  if (looped.size === 0) {
    return { leftOut: [], implicit: computeImplicitDeleteEdges(resources) };
  }

  const kept = new Map<string, Set<string>>();
  const keep = (id: string, on: string): void => {
    const set = kept.get(id);
    if (set) set.add(on);
    else kept.set(id, new Set([on]));
  };
  const candidates: RecordedDependency[] = [];
  for (const id of Object.keys(resources)) {
    for (const on of dependenciesOf(id)) {
      if (looped.has(id) && looped.has(on)) candidates.push({ id, on });
      else keep(id, on);
    }
  }
  const place = (edges: readonly RecordedDependency[]): RecordedDependency[] =>
    edges.filter(({ id, on }) => {
      if (reaches(kept, on, id)) return true;
      keep(id, on);
      return false;
    });

  // A custom resource's Delete runs its handler, so the handler, its role and its policies go after
  // it. Next come the resources another one still names, which AWS refuses to delete.
  const handlers = customResourceHandlers(resources, dependenciesOf);
  // A service token can also name an SNS topic.
  const isTopicToken = ({ id, on }: RecordedDependency): boolean =>
    isCustomResourceType(own(id)?.resourceType ?? '') &&
    own(on)?.resourceType === 'AWS::SNS::Topic' &&
    holds(own(id)?.properties?.['ServiceToken'], own(on)?.physicalId);
  const runsOn = (edge: RecordedDependency): boolean =>
    isTopicToken(edge) ||
    (handlers.has(edge.id) && RUNTIME_TYPES.has(own(edge.on)?.resourceType ?? ''));
  // The runtime rule has already read the service token, and its type check is the stricter one.
  const isNamed = ({ id, on }: RecordedDependency): boolean =>
    Object.entries(own(id)?.properties ?? {}).some(
      ([key, value]) => key !== 'ServiceToken' && holds(value, own(on)?.physicalId)
    );
  const runtime = candidates.filter(runsOn);
  const others = candidates.filter((edge) => !runsOn(edge));
  const leftOut = [
    ...place(runtime.filter(isNamed)),
    ...place(runtime.filter((edge) => !isNamed(edge))),
  ];
  const implicit = computeImplicitDeleteEdges(
    Object.fromEntries(
      Object.entries(resources).map(([id, resource]) => [
        id,
        { ...resource, [orderingDependencies]: [...(kept.get(id) ?? [])] },
      ])
    )
  );
  for (const { before, after } of implicit) keep(before, after);
  const named = new Set(others.filter(isNamed));
  leftOut.push(...place([...named]), ...place(others.filter((edge) => !named.has(edge))));
  return { leftOut, implicit };
}

/** The custom resources, and every handler their recorded dependencies lead to. */
function customResourceHandlers(
  resources: Record<string, DeleteOrderingResource>,
  dependenciesOf: (id: string) => string[]
): Set<string> {
  const found = new Set(
    Object.keys(resources).filter((id) => isCustomResourceType(resources[id]!.resourceType))
  );
  for (const id of found) {
    for (const on of dependenciesOf(id)) {
      if (HANDLER_TYPES.has(resources[on]!.resourceType)) found.add(on);
    }
  }
  return found;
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
  if (typeof value === 'string') return spells(value, physicalId);
  if (typeof value !== 'object' || value === null) return false;
  return Object.values(value).some((member) => holds(member, physicalId));
}

/** As a whole name: `seed` is not in `seed-handler`. */
function spells(text: string, id: string): boolean {
  const joins = (char: string | undefined): boolean =>
    char !== undefined && /[A-Za-z0-9_-]/.test(char);
  for (let at = text.indexOf(id); at !== -1; at = text.indexOf(id, at + 1)) {
    if (!joins(text[at - 1]) && !joins(text[at + id.length])) return true;
  }
  return false;
}
