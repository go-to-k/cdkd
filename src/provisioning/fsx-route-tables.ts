import type { ResourceState } from '../types/state.js';

export interface FsxRouteAttempts {
  key: string;
  lists: readonly string[][];
}

export function routeIds(config: unknown): string[] | undefined {
  const ids = (config as Record<string, unknown> | undefined)?.['RouteTableIds'];
  return Array.isArray(ids) &&
    ids.every((id) => typeof id === 'string' && /^rtb-[0-9a-f]+$/.test(id))
    ? ids
    : undefined;
}

/** An empty association list can be absent in a read, but an absent configuration is unknown. */
export function readRouteIds(config: unknown): string[] | undefined {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return undefined;
  return (config as Record<string, unknown>)['RouteTableIds'] === undefined ? [] : routeIds(config);
}

type Bag = Record<string, unknown>;

/** An omitted list keeps its previous associations. Only an interrupted
 * write's possible route changes can advance that baseline. */
export function withSettledRoutes(
  prior: ResourceState | undefined,
  target: ResourceState,
  read: Record<string, unknown>,
  attempts?: FsxRouteAttempts,
  later?: readonly Bag[],
  unaccepted?: WeakSet<object>
): ((bag: Bag) => Bag) | undefined {
  if (
    (prior && (prior.provisionedBy !== 'sdk' || prior.physicalId !== target.physicalId)) ||
    target.provisionedBy !== 'sdk' ||
    target.resourceType !== 'AWS::FSx::FileSystem'
  )
    return undefined;
  const key =
    attempts?.key ??
    ['OntapConfiguration', 'OpenZFSConfiguration'].find((k) => target.properties?.[k]);
  if (!key) return undefined;
  const live = routeIds(read[key]);
  if (!live) return undefined;
  const declared = routeIds(target.properties?.[key]);
  const before =
    routeIds(prior?.properties?.[key]) ?? readRouteIds(prior?.observedProperties?.[key]) ?? [];
  const ids = new Set(declared ?? before);
  if (!declared) {
    if (Object.hasOwn(target.properties?.[key] ?? {}, 'RouteTableIds')) return undefined;
    const reconcile = (list: string[]) => {
      for (const id of before) if (!list.includes(id) && !live.includes(id)) ids.delete(id);
      for (const id of list) if (live.includes(id)) ids.add(id);
    };
    for (const list of attempts?.lists ?? []) reconcile(list);
    for (const bag of later ?? []) {
      if (unaccepted?.has(bag)) continue;
      const list = routeIds(bag[key]);
      if (list) reconcile(list);
    }
  }
  return (bag) => {
    const config = bag[key] as Bag | undefined;
    if (!config || !readRouteIds(config)) return bag;
    return { ...bag, [key]: { ...config, RouteTableIds: [...ids] } };
  };
}
