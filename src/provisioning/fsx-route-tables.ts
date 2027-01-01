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

export interface FsxRouteWrite {
  at: number;
  pending: boolean;
  ids: string[];
}

export function routeWrite(
  bag: Bag | undefined,
  at: number,
  pending = false
): FsxRouteWrite | undefined {
  const ids = routeIds(bag?.['OntapConfiguration']) ?? routeIds(bag?.['OpenZFSConfiguration']);
  return ids ? { at, pending, ids } : undefined;
}

/** Snapshot versions repeat the last successful declaration even after a later
 * attempt failed. Only its first appearance is evidence of a write. */
export function routeHistory(
  prior: ResourceState,
  versions: readonly (FsxRouteWrite | undefined)[],
  journal: readonly FsxRouteWrite[] = []
): FsxRouteWrite[] {
  const writes = [...journal];
  let previous = routeWrite(prior.properties, 0);
  for (let i = versions.length - 1; i >= 0; i--) {
    const next = versions[i];
    if (
      next &&
      !(
        next.ids.length === previous?.ids.length &&
        next.ids.every((id) => previous!.ids.includes(id))
      )
    ) {
      writes.push(next);
    }
    previous = next;
  }
  return writes.sort((a, b) => b.at - a.at);
}

/** An omitted list keeps its previous associations. Only an interrupted
 * write's possible route changes can advance that baseline. */
export function withSettledRoutes(
  prior: ResourceState | undefined,
  target: ResourceState,
  read: Record<string, unknown>,
  attempts?: FsxRouteAttempts,
  history?: readonly FsxRouteWrite[]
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
  const ids = new Set(declared);
  if (!declared) {
    if (Object.hasOwn(target.properties?.[key] ?? {}, 'RouteTableIds')) return undefined;
    let before =
      routeIds(prior?.properties?.[key]) ?? readRouteIds(prior?.observedProperties?.[key]);
    const pending = [...(attempts?.lists ?? [])];
    // Newest first. A completed declaration supersedes all older associations.
    for (const write of history ?? []) {
      if (!write.pending) {
        before = write.ids;
        break;
      }
      pending.push(write.ids);
    }
    if (!before && !pending.length) return undefined;
    for (const id of before ?? []) ids.add(id);
    for (const list of pending) {
      for (const id of before ?? []) if (!list.includes(id) && !live.includes(id)) ids.delete(id);
      for (const id of list) if (live.includes(id)) ids.add(id);
    }
  }
  return (bag) => {
    const config = bag[key] as Bag | undefined;
    if (!config || !readRouteIds(config)) return bag;
    return { ...bag, [key]: { ...config, RouteTableIds: [...ids] } };
  };
}
