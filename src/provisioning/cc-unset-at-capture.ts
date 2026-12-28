/**
 * Unset keys are decided at capture, not at drift: the drift binary's schema snapshot can be newer
 * than the read.
 */
import type { ResourceState } from '../types/state.js';
import type { ResourceProvider } from '../types/resource.js';
import { hasOwnKey, ownValue } from '../utils/own-keys.js';
import { calculateResourceDrift } from '../analyzer/drift-calculator.js';
import { recordedSecrecyOf } from '../deployment/secret-redaction/recorded-secrecy.js';
import { TOP_LEVEL_DEFAULTS, TOP_LEVEL_PROPERTIES } from './top-level-required.generated.js';
import { SIBLING_WRITE_PAIRS } from './sibling-owned-members/pairs.js';
import { READ_ONLY_ELEMENT_PATHS } from './read-only-element-paths.generated.js';
import { stampAcceptedLateReadPaths, stampLateReadPaths } from './late-read-paths.js';

export function ccUnsetKeysAtCapture(
  resourceType: string,
  observed: Readonly<Record<string, unknown>>,
  properties: Readonly<Record<string, unknown>> | undefined
): string[] | undefined {
  return unsetKeysOf(TOP_LEVEL_PROPERTIES.get(resourceType), observed, properties);
}

function unsetKeysOf(
  universe: readonly string[] | undefined,
  observed: Readonly<Record<string, unknown>>,
  properties: Readonly<Record<string, unknown>> | undefined
): string[] | undefined {
  if (universe === undefined) return undefined;
  return [...new Set(universe)]
    .filter((key) => !hasOwnKey(observed, key) && !hasOwnKey(properties ?? {}, key))
    .sort();
}

export function readbackKeysOf(
  provider: Pick<ResourceProvider, 'getDriftReadbackKeys'> | undefined,
  resourceType: string,
  observed?: Readonly<Record<string, unknown>>
): readonly string[] | undefined {
  const keys =
    observed === undefined
      ? provider?.getDriftReadbackKeys?.(resourceType)
      : provider?.getDriftReadbackKeys?.(resourceType, observed);
  return Array.isArray(keys)
    ? keys.filter((key): key is string => typeof key === 'string')
    : undefined;
}

export function stampCcUnsetKeysAtCapture(
  record: Pick<
    ResourceState,
    | 'resourceType'
    | 'provisionedBy'
    | 'observedProperties'
    | 'properties'
    | 'ccUnsetKeysAtCapture'
    | 'lateReadPathsUnsetAtCapture'
  >,
  provider?: Pick<ResourceProvider, 'getDriftReadbackKeys' | 'getDriftLateReadPaths'>,
  routedTo: ResourceState['provisionedBy'] = record.provisionedBy
): void {
  const keys =
    record.observedProperties === undefined
      ? undefined
      : routedTo === 'cc-api'
        ? ccUnsetKeysAtCapture(record.resourceType, record.observedProperties, record.properties)
        : unsetKeysOf(
            readbackKeysOf(provider, record.resourceType, record.observedProperties),
            record.observedProperties,
            record.properties
          );
  if (keys === undefined) delete record.ccUnsetKeysAtCapture;
  else record.ccUnsetKeysAtCapture = keys;
  stampLateReadPaths(record, provider, routedTo);
}

export function stampProviderOf(
  registry: {
    getProviderFor(input: Pick<ResourceState, 'resourceType' | 'provisionedBy'>): {
      provider: ResourceProvider;
      provisionedBy: ResourceState['provisionedBy'];
    };
  },
  record: Pick<ResourceState, 'resourceType' | 'provisionedBy'>
): { provider: ResourceProvider; provisionedBy: ResourceState['provisionedBy'] } | undefined {
  try {
    return registry.getProviderFor({
      resourceType: record.resourceType,
      provisionedBy: record.provisionedBy,
    });
  } catch {
    return undefined;
  }
}

export function listAcceptedRemovals(
  record: Pick<ResourceState, 'observedProperties' | 'ccUnsetKeysAtCapture'>,
  previousBaseline: Readonly<Record<string, unknown>> | undefined
): void {
  const listed = record.ccUnsetKeysAtCapture;
  const now = record.observedProperties;
  if (!Array.isArray(listed) || previousBaseline === undefined || now === undefined) return;
  // An own `undefined` is a removal too: the persisted JSON drops it.
  const removed = Object.keys(previousBaseline).filter(
    (key) =>
      previousBaseline[key] !== undefined &&
      (!hasOwnKey(now, key) || ownValue(now as Record<string, unknown>, key) === undefined)
  );
  if (removed.length === 0) return;
  record.ccUnsetKeysAtCapture = [...new Set([...listed, ...removed])].sort();
}

/** A declared value cdkd cannot read here (a reference, a mask, an intrinsic) counts as held. */
function holdsDeclaredValue(
  resourceType: string,
  record: Pick<ResourceState, 'properties'>,
  key: string,
  live: unknown
): boolean {
  if (recordedSecrecyOf(record, { field: 'properties', key }) !== 'clear') return true;
  const declared = ownValue(record.properties ?? {}, key);
  if (/"(Fn::[A-Za-z]+|Ref)":/.test(JSON.stringify(declared) ?? '')) return true;
  const scalar = (value: unknown): boolean =>
    ['string', 'number', 'boolean'].includes(typeof value);
  if (scalar(declared) && scalar(live) && String(declared) === String(live)) return true;
  return (
    calculateResourceDrift(
      { [key]: declared },
      { [key]: live },
      { resourceType, declaredProperties: { [key]: declared } }
    ).length === 0
  );
}

/** Declared keys `drift --accept` took a removal of, which the baseline still lacks. */
export function acceptedRemovalsOf(
  record: Pick<ResourceState, 'observedProperties' | 'properties' | 'acceptedRemovedKeys'>
): string[] {
  const baseline = record.observedProperties;
  const keys = record.acceptedRemovedKeys;
  if (baseline === undefined || !Array.isArray(keys)) return [];
  return keys.filter(
    (key): key is string =>
      typeof key === 'string' &&
      hasOwnKey(record.properties ?? {}, key) &&
      !hasOwnKey(baseline, key)
  );
}

/** After `drift --accept` wrote the baseline: the declared keys it removed join the list. */
export function listAcceptedDeclaredRemovals(
  record: Pick<ResourceState, 'observedProperties' | 'properties' | 'acceptedRemovedKeys'>,
  previousBaseline: Readonly<Record<string, unknown>> | undefined,
  acceptedKeys: ReadonlySet<string>
): void {
  const now = record.observedProperties;
  if (now === undefined) return;
  const removed = Object.keys(previousBaseline ?? {}).filter(
    (key) =>
      acceptedKeys.has(key) &&
      hasOwnKey(record.properties ?? {}, key) &&
      previousBaseline![key] !== undefined &&
      (!hasOwnKey(now, key) || ownValue(now as Record<string, unknown>, key) === undefined)
  );
  const keys = [...new Set([...acceptedRemovalsOf(record), ...removed])].sort();
  if (keys.length > 0) record.acceptedRemovedKeys = keys;
  else delete record.acceptedRemovedKeys;
}

/** After `taken` keys of the baseline took AWS's value. An unset-key list is started where the route has one. */
export function relistTakenKeys(
  record: Parameters<typeof stampCcUnsetKeysAtCapture>[0],
  previousBaseline: Readonly<Record<string, unknown>>,
  taken: readonly string[],
  provider: Parameters<typeof stampCcUnsetKeysAtCapture>[1]
): void {
  stampAcceptedLateReadPaths(record, provider, false, taken);
  const stamped = { ...record };
  stampCcUnsetKeysAtCapture(stamped, provider);
  const listed = record.ccUnsetKeysAtCapture ?? (stamped.ccUnsetKeysAtCapture && []);
  if (!Array.isArray(listed)) return;
  record.ccUnsetKeysAtCapture = listed.filter((key) => !taken.includes(key));
  listAcceptedRemovals(record, previousBaseline);
}

export function isCapturedEmpty(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (Array.isArray(value) && value.length === 0) ||
    (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0)
  );
}

export function unsetAtCaptureDriftKeys(
  resourceType: string,
  record: Pick<
    ResourceState,
    | 'observedProperties'
    | 'properties'
    | 'ccUnsetKeysAtCapture'
    | 'observedMaskedLeaves'
    | 'undeclaredWrittenKeys'
    | 'acceptedRemovedKeys'
  >,
  aws: Readonly<Record<string, unknown>>,
  readOnlyPaths: readonly string[] = [],
  emptyUniverse?: readonly string[]
): string[] {
  const baseline = record.observedProperties;
  if (baseline === undefined) return [];
  const declared = record.properties ?? {};
  const written = Array.isArray(record.undeclaredWrittenKeys) ? record.undeclaredWrittenKeys : [];
  const accepted = acceptedRemovalsOf(record);
  const listed = [
    ...accepted,
    ...(Array.isArray(record.ccUnsetKeysAtCapture) ? record.ccUnsetKeysAtCapture : []).filter(
      (key) => typeof key === 'string' && !hasOwnKey(baseline, key)
    ),
    ...Object.keys(baseline).filter(
      (key) =>
        isCapturedEmpty(ownValue(baseline as Record<string, unknown>, key)) &&
        !written.includes(key) &&
        (emptyUniverse === undefined || emptyUniverse.includes(key))
    ),
  ];
  const defaults = TOP_LEVEL_DEFAULTS.get(resourceType);
  const siblingWritten = siblingWrittenKeys().get(resourceType);
  const masked = new Set(
    (Array.isArray(record.observedMaskedLeaves) ? record.observedMaskedLeaves : []).map((leaf) =>
      Array.isArray(leaf) ? leaf[0] : undefined
    )
  );
  const live = aws as Record<string, unknown>;
  return [
    ...new Set(
      listed.filter((key): key is string => {
        if (typeof key !== 'string') return false;
        if (!hasOwnKey(aws, key)) return false;
        // A declared key is the template's to compare, unless --accept took its removal.
        if (
          hasOwnKey(declared, key) &&
          (!accepted.includes(key) ||
            holdsDeclaredValue(resourceType, record, key, ownValue(live, key)))
        ) {
          return false;
        }
        if (siblingWritten?.has(key) === true || masked.has(key)) return false;
        const value = withoutReadOnlyMembers(resourceType, ownValue(live, key), key, readOnlyPaths);
        if (isUnsetSpelling(value) || (isTagKey(key) && onlyServiceTags(value))) return false;
        return !(
          defaults !== undefined &&
          hasOwnKey(defaults, key) &&
          JSON.stringify(ownValue(defaults as Record<string, unknown>, key)) ===
            JSON.stringify(ownValue(live, key))
        );
      })
    ),
  ].sort();
}

export function unsetKeysForRead(
  resourceType: string,
  record: Parameters<typeof unsetAtCaptureDriftKeys>[1],
  aws: Readonly<Record<string, unknown>>,
  read: {
    ccRead: boolean;
    provider?: Pick<ResourceProvider, 'getDriftReadbackKeys'> | undefined;
    readOnlyPaths?: readonly string[];
  }
): string[] {
  // Same bag as the capture: the read's key list must equal the one the stamp was made from.
  const routeKeys = read.ccRead
    ? undefined
    : readbackKeysOf(read.provider, resourceType, record.observedProperties);
  const accepted = acceptedRemovalsOf(record);
  const emptyUniverse =
    routeKeys ?? (read.ccRead ? (TOP_LEVEL_PROPERTIES.get(resourceType) ?? []) : []);
  return unsetAtCaptureDriftKeys(
    resourceType,
    record,
    aws,
    read.readOnlyPaths ?? [],
    emptyUniverse
  ).filter(
    (key) => accepted.includes(key) || (read.ccRead ? true : routeKeys?.includes(key) === true)
  );
}

let siblingWrittenCache: ReadonlyMap<string, ReadonlySet<string>> | undefined;

export function siblingWrittenKeys(): ReadonlyMap<string, ReadonlySet<string>> {
  if (siblingWrittenCache !== undefined) return siblingWrittenCache;
  const out = new Map<string, Set<string>>();
  for (const pair of SIBLING_WRITE_PAIRS) {
    if (pair.verdict === 'none') continue;
    for (const part of pair.key.split('/')) {
      // Whole top-level keys only: a nested owned member leaves the rest of the key the user's.
      const top = part.trim();
      if (!/^[A-Za-z0-9]+$/.test(top)) continue;
      const keys = out.get(pair.parent) ?? new Set<string>();
      keys.add(top);
      out.set(pair.parent, keys);
    }
  }
  siblingWrittenCache = out;
  return out;
}

function withoutReadOnlyMembers(
  resourceType: string,
  value: unknown,
  key: string,
  readOnlyPaths: readonly string[]
): unknown {
  const below = [
    ...readOnlyPaths.filter((path) => path.startsWith(`${key}.`)).map((path) => path.split('.')),
    ...(READ_ONLY_ELEMENT_PATHS.get(resourceType) ?? []).filter((path) => path[0] === key),
  ].map((path) => path.slice(1));
  if (below.length === 0 || typeof value !== 'object' || value === null) return value;
  const copy = structuredClone(value);
  for (const segments of below) stripAt(copy, segments);
  return copy;
}

function stripAt(node: unknown, segments: readonly string[]): void {
  if (segments.length === 0) return;
  const [head, ...rest] = segments;
  if (head === '*') {
    if (Array.isArray(node)) for (const element of node) stripAt(element, rest);
    return;
  }
  if (!isPlainObject(node)) return;
  if (rest.length === 0) delete node[head!];
  else stripAt(node[head!], rest);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTagKey(key: string): boolean {
  return /Tags$/.test(key);
}

function onlyServiceTags(value: unknown): boolean {
  const service = (key: unknown): boolean =>
    typeof key === 'string' && (key.startsWith('aws:') || key === 'AmazonECSManaged');
  if (Array.isArray(value)) {
    return value.length > 0 && value.every((tag) => isPlainObject(tag) && service(tag['Key']));
  }
  return isPlainObject(value) && Object.keys(value).length > 0 && Object.keys(value).every(service);
}

/** A member's own "" or null is a value, not an unset spelling. */
function isUnsetSpelling(value: unknown): boolean {
  return value === undefined || value === null || value === '' || isEmptyContainer(value);
}

function isEmptyContainer(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(isEmptyContainer);
  return isPlainObject(value) && Object.values(value).every(isEmptyContainer);
}
