/** Old baselines lack newly read paths; heal them for comparison only, never write to state. */
import type { ResourceState } from '../types/state.js';
import type { ResourceProvider } from '../types/resource.js';
import { hasOwnKey, defineOwnKey } from '../utils/own-keys.js';

type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function lateReadPathsOf(
  provider: Pick<ResourceProvider, 'getDriftLateReadPaths'> | undefined,
  resourceType: string
): string[] {
  const paths = provider?.getDriftLateReadPaths?.(resourceType);
  return Array.isArray(paths)
    ? paths.filter((p): p is string => typeof p === 'string' && p !== '' && !p.includes('*'))
    : [];
}

/** `[Key]` is each element of a list, matched between two reads by its `Key` member. */
const listKeyOf = (segment: string | undefined): string | undefined =>
  /^\[(.+)\]$/.exec(segment ?? '')?.[1];

function holdsValueAt(bag: unknown, path: string): boolean {
  const holds = (node: unknown, [segment, ...rest]: readonly string[]): boolean => {
    if (segment === undefined) return node !== undefined && node !== null;
    if (listKeyOf(segment) !== undefined) {
      return Array.isArray(node) && node.length > 0 && node.every((item) => holds(item, rest));
    }
    return isBag(node) && hasOwnKey(node, segment) && holds(node[segment], rest);
  };
  return holds(bag, path.split('.'));
}

export function stampLateReadPaths(
  record: Pick<
    ResourceState,
    'resourceType' | 'observedProperties' | 'lateReadPathsUnsetAtCapture'
  >,
  provider: Pick<ResourceProvider, 'getDriftLateReadPaths'> | undefined,
  routedTo: ResourceState['provisionedBy']
): void {
  const observed = record.observedProperties;
  const paths =
    observed === undefined || routedTo === 'cc-api'
      ? []
      : lateReadPathsOf(provider, record.resourceType).filter((p) => !holdsValueAt(observed, p));
  if (paths.length === 0) delete record.lateReadPathsUnsetAtCapture;
  else record.lateReadPathsUnsetAtCapture = [...new Set(paths)].sort();
}

export function stampAcceptedLateReadPaths(
  record: Pick<
    ResourceState,
    'resourceType' | 'observedProperties' | 'lateReadPathsUnsetAtCapture'
  >,
  provider: Pick<ResourceProvider, 'getDriftLateReadPaths'> | undefined,
  seeded: boolean,
  acceptedPaths: readonly string[]
): void {
  const listed = new Set(
    Array.isArray(record.lateReadPathsUnsetAtCapture)
      ? record.lateReadPathsUnsetAtCapture.filter((p) => typeof p === 'string')
      : []
  );
  for (const path of lateReadPathsOf(provider, record.resourceType)) {
    if (holdsValueAt(record.observedProperties, path)) {
      listed.delete(path);
    } else if (
      seeded ||
      acceptedPaths.some((a) => a === path || a.startsWith(`${path}.`) || path.startsWith(`${a}.`))
    ) {
      listed.add(path);
    }
  }
  if (listed.size > 0) record.lateReadPathsUnsetAtCapture = [...listed].sort();
  else delete record.lateReadPathsUnsetAtCapture;
}

/**
 * A template baseline names no unset path, and a list is compared whole, so there every path inside
 * a list takes the live value.
 */
export function withLateReadPathsHealed(
  record: Pick<
    ResourceState,
    'resourceType' | 'lateReadPathsUnsetAtCapture' | 'observedProperties'
  >,
  provider: Pick<ResourceProvider, 'getDriftLateReadPaths'> | undefined,
  baseline: Bag,
  aws: Bag
): Bag {
  const observed = record.observedProperties !== undefined;
  const stamped = Array.isArray(record.lateReadPathsUnsetAtCapture)
    ? new Set(record.lateReadPathsUnsetAtCapture.filter((p) => typeof p === 'string'))
    : new Set<string>();
  // An older cdkd stamped the holder of a path that now names one of its members.
  const wasUnset = (path: string): boolean =>
    [...stamped].some((p) => p === path || path.startsWith(`${p}.`));
  let out = baseline;
  for (const path of lateReadPathsOf(provider, record.resourceType)) {
    if (observed ? wasUnset(path) : !path.includes('[')) continue;
    out = healAt(out, aws, path.split('.')) as Bag;
  }
  return out;
}

function healAt(
  node: unknown,
  live: unknown,
  segments: readonly string[],
  inList = false
): unknown {
  const [segment, ...rest] = segments;
  const listKey = listKeyOf(segment);
  if (listKey !== undefined) {
    if (!Array.isArray(node) || !Array.isArray(live)) return node;
    const healed = node.map((item: unknown): unknown => {
      const id = isBag(item) ? item[listKey] : undefined;
      const matches = live.filter((other) => isBag(other) && other[listKey] === id);
      return id === undefined || matches.length !== 1
        ? item
        : healAt(item, matches[0], rest, true);
    });
    return healed.some((item, i) => item !== node[i]) ? healed : node;
  }
  if (segment === undefined || !isBag(node) || !isBag(live) || !hasOwnKey(live, segment)) {
    return node;
  }
  const liveChild = live[segment];
  if (rest.length === 0) {
    if (liveChild === undefined || liveChild === null) return node;
    if (hasOwnKey(node, segment) && node[segment] !== undefined && node[segment] !== null) {
      return node;
    }
    const out: Bag = { ...node };
    defineOwnKey(out, segment, structuredClone(liveChild));
    return out;
  }
  const child = hasOwnKey(node, segment) ? node[segment] : undefined;
  // An item the older read left without the holder gets it with the member.
  const from = inList ? (child ?? {}) : child;
  const healed = healAt(from, liveChild, rest, inList);
  if (healed === from) return node;
  const out: Bag = { ...node };
  defineOwnKey(out, segment, healed);
  return out;
}
