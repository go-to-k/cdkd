import { unsettledItemsOf, unsettledPropertiesOf } from '../state/unsettled-properties.js';
import type { ResourceState } from '../types/state.js';
import type { ResourceUpdateResult, UpdateContext } from '../types/resource.js';

type Bag = Readonly<Record<string, unknown>>;
export type FsxRouteKey = 'OntapConfiguration' | 'OpenZFSConfiguration';

export function routeKey(properties: Bag): FsxRouteKey | undefined {
  if (properties['OntapConfiguration']) return 'OntapConfiguration';
  if (properties['OpenZFSConfiguration']) return 'OpenZFSConfiguration';
  return undefined;
}

export function routeIds(value: unknown): string[] | undefined {
  return Array.isArray(value) &&
    value.every((id) => typeof id === 'string' && /^rtb-[0-9a-f]+$/.test(id))
    ? value
    : undefined;
}

type RecordForRoutes = Pick<
  ResourceState,
  | 'properties'
  | 'observedProperties'
  | 'unsettledItems'
  | 'unsettledProperties'
  | 'awsReadRecordedKeys'
  | 'retainedFsxRouteTableIds'
  | 'noEchoLeaves'
>;

function managedIds(record: RecordForRoutes, key: FsxRouteKey): string[] | undefined {
  const config = record.properties[key] as Bag | undefined;
  if (!config || record.awsReadRecordedKeys?.includes(key)) return undefined;
  if (!Object.hasOwn(config, 'RouteTableIds')) return routeIds(record.retainedFsxRouteTableIds);
  if (
    record.noEchoLeaves?.some(
      (path) =>
        !path.length || (path[0] === key && (path.length === 1 || path[1] === 'RouteTableIds'))
    )
  )
    return undefined;
  return routeIds(config['RouteTableIds']);
}

// A refresh during a revert can observe its target. Only an ID shared with that
// target is known to be untouched when the whole configuration is marked.
function acceptedAbsences(record: RecordForRoutes, key: FsxRouteKey, managed?: string[]): string[] {
  if (!managed?.length) return [];
  const observed = routeIds(
    (record.observedProperties?.[key] as Bag | undefined)?.['RouteTableIds']
  );
  if (!observed) return [];
  const missing = managed.filter((id) => !observed.includes(id));
  if (!missing.length || !unsettledPropertiesOf(record).has(key)) return missing;
  const target = unsettledItemsOf(record).get(key + '.RouteTableIds');
  return missing.filter((id) => target?.has(id));
}

export function fsxRouteContext(
  record: RecordForRoutes,
  attempts: readonly Bag[] = []
): UpdateContext['fsxRoutes'] {
  const key = routeKey(record.properties);
  if (!key) return undefined;
  const lists: string[][] = [];
  let managed = managedIds(record, key);
  for (const attempt of attempts) {
    const config = attempt[key] as Bag | undefined;
    if (!config || !Object.hasOwn(config, 'RouteTableIds')) continue;
    const ids = routeIds(config['RouteTableIds']);
    if (ids) lists.push(ids);
    else managed = undefined;
  }
  const absent = acceptedAbsences(record, key, managed);
  return { managed, attempts: lists, ...(absent?.length && { acceptedAbsent: absent }) };
}

export function newFsxRoutes(properties: Bag): Pick<ResourceState, 'retainedFsxRouteTableIds'> {
  const key = routeKey(properties);
  const config = key && (properties[key] as Bag);
  return config &&
    String(config['DeploymentType']).startsWith('MULTI_AZ_') &&
    !Object.hasOwn(config, 'RouteTableIds')
    ? { retainedFsxRouteTableIds: [] }
    : {};
}

// Keep a concurrent operator's association visible as drift on a sibling update.
export function routeBaseline(
  record: ResourceState,
  read: Bag,
  prior?: ResourceState,
  restored?: ResourceState,
  attempts: readonly string[][] = []
): ((bag: Bag) => Record<string, unknown>) | undefined {
  if (!prior || prior.physicalId !== record.physicalId || record.provisionedBy !== 'sdk')
    return undefined;
  const key = routeKey(record.properties);
  if (!key) return undefined;
  const live = routeIds((read[key] as Bag | undefined)?.['RouteTableIds']);
  if (!live) return undefined;
  const managed = managedIds(record, key);
  if (!managed) return undefined;
  const previous = managedIds(prior, key);
  // The first capture can follow a sibling edit. Observe the AWS default without claiming it.
  const expected = prior.observedProperties
    ? routeIds((prior.observedProperties[key] as Bag | undefined)?.['RouteTableIds'])
    : prior.retainedFsxRouteTableIds?.length === 0
      ? live
      : undefined;
  // A delta leaves common IDs alone, including a removal the operator accepted.
  const pending = unsettledPropertiesOf(prior).has(key);
  const changed =
    previous &&
    (previous.length !== managed.length || previous.some((id) => !managed.includes(id)));
  const absent = acceptedAbsences(prior, key, previous);
  const kept = managed.filter(
    (id) => !absent.includes(id) || attempts.some((ids) => !ids.includes(id))
  );
  // A pending revert may have saved a partial forward observation beside its earlier default.
  const earlier =
    pending && changed && restored?.physicalId === record.physicalId
      ? routeIds((restored.observedProperties?.[key] as Bag | undefined)?.['RouteTableIds'])
      : undefined;
  const attempted = new Set(attempts.flat());
  if (pending) {
    for (const id of unsettledItemsOf(prior).get(key + '.RouteTableIds') ?? []) attempted.add(id);
  }
  const others = previous
    ? [
        ...new Set([...(expected ?? []), ...(earlier?.filter((id) => live.includes(id)) ?? [])]),
      ].filter((id) => !previous.includes(id) && !managed.includes(id) && !attempted.has(id))
    : [];
  return (bag) => {
    const config = bag[key] as Bag | undefined;
    if (!config || (config['RouteTableIds'] !== undefined && !routeIds(config['RouteTableIds'])))
      return bag;
    return { ...bag, [key]: { ...config, RouteTableIds: [...kept, ...others] } };
  };
}

export function writtenFsxRoutes(
  prior: ResourceState,
  record: ResourceState,
  read: Record<string, unknown>,
  items = unsettledItemsOf(prior)
): Record<string, unknown> {
  if (record.provisionedBy !== 'sdk' || prior.physicalId !== record.physicalId) return read;
  const key = routeKey(record.properties);
  if (!key) return read;
  const before = managedIds(prior, key);
  const after = managedIds(record, key);
  if (!before || !after) return read;
  const pending = items.get(key + '.RouteTableIds') ?? [];
  return scopedFsxRoutes(read, { ids: new Set([...before, ...after, ...pending]) });
}

// A route outside the update is drift, not a pending write.
export function scopedFsxRoutes(
  read: Record<string, unknown>,
  scope: NonNullable<ResourceUpdateResult['fsxRouteScope']>
): Record<string, unknown> {
  const key = routeKey(read);
  if (!key) return read;
  const config = read[key] as Bag;
  const ids = routeIds(config['RouteTableIds']);
  const scoped = { ...config };
  for (const member of scope.untouched ?? []) delete scoped[member];
  const included = scope.ids;
  if (included && ids) scoped['RouteTableIds'] = ids.filter((id) => included.has(id));
  return { ...read, [key]: scoped };
}

export function withRecreatedFsxRoutes(
  record: ResourceState,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (record.resourceType !== 'AWS::FSx::FileSystem' || !record.retainedFsxRouteTableIds)
    return properties;
  const key = routeKey(properties);
  if (!key) return properties;
  const config = properties[key] as Bag;
  if (Object.hasOwn(config, 'RouteTableIds')) return properties;
  const ids = managedIds(record, key);
  return ids?.length ? { ...properties, [key]: { ...config, RouteTableIds: ids } } : properties;
}
