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

function holdsValueAt(bag: unknown, path: string): boolean {
  let node: unknown = bag;
  for (const segment of path.split('.')) {
    if (!isBag(node) || !hasOwnKey(node, segment)) return false;
    node = node[segment];
  }
  return node !== undefined && node !== null;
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

export function withLateReadPathsHealed(
  record: Pick<ResourceState, 'resourceType' | 'lateReadPathsUnsetAtCapture'>,
  provider: Pick<ResourceProvider, 'getDriftLateReadPaths'> | undefined,
  baseline: Bag,
  aws: Bag
): Bag {
  const stamped = Array.isArray(record.lateReadPathsUnsetAtCapture)
    ? new Set(record.lateReadPathsUnsetAtCapture.filter((p) => typeof p === 'string'))
    : new Set<string>();
  let out = baseline;
  for (const path of lateReadPathsOf(provider, record.resourceType)) {
    if (stamped.has(path)) continue;
    out = healAt(out, aws, path.split('.'));
  }
  return out;
}

function healAt(node: Bag, live: unknown, segments: readonly string[]): Bag {
  const [segment, ...rest] = segments;
  if (segment === undefined || !isBag(live) || !hasOwnKey(live, segment)) return node;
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
  if (!isBag(child)) return node;
  const healed = healAt(child, liveChild, rest);
  if (healed === child) return node;
  const out: Bag = { ...node };
  defineOwnKey(out, segment, healed);
  return out;
}
