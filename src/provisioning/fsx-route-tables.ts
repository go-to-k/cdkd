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

/** The unchanged template would carry the old baseline across an accepted write.
 * Only that write's possible route changes can advance it. */
export function withSettledRoutes(
  prior: ResourceState | undefined,
  target: ResourceState,
  read: Record<string, unknown>,
  attempts: FsxRouteAttempts
): Record<string, unknown> | undefined {
  const { key, lists } = attempts;
  if (
    !prior ||
    prior.provisionedBy !== 'sdk' ||
    prior.physicalId !== target.physicalId ||
    target.provisionedBy !== 'sdk' ||
    target.resourceType !== 'AWS::FSx::FileSystem' ||
    Object.hasOwn(target.properties?.[key] ?? {}, 'RouteTableIds')
  )
    return prior?.observedProperties;
  const observed = prior.observedProperties;
  const before = routeIds(observed?.[key]);
  const live = routeIds(read[key]);
  if (!before || !live) return observed;
  const ids = new Set(before);
  for (const list of lists) {
    for (const id of before) if (!list.includes(id) && !live.includes(id)) ids.delete(id);
    for (const id of list) if (live.includes(id)) ids.add(id);
  }
  const config = observed?.[key] as Record<string, unknown>;
  return { ...observed, [key]: { ...config, RouteTableIds: [...ids] } };
}
