/**
 * Drift of a property that was UNSET when a Cloud Control model was captured
 * (go-to-k/cdkd#8224).
 *
 * `cdkd drift` compares the top-level keys of the observed baseline, the read
 * cdkd took after its own write. A Cloud Control read model leaves a property
 * that was never set out of its model (an S3 bucket's
 * `VersioningConfiguration`, an SNS topic's `DisplayName`), so the baseline has
 * no key for it, and a console change that SETS the property was never
 * compared: drift reported the resource clean.
 *
 * The baseline alone cannot say why a key is absent: "unset" and "unknown to
 * the read model when captured" (a property AWS added to the type later, which
 * the read may now return at its default on every resource) look the same, and
 * comparing every absent key would report the second as drift on every record
 * captured before AWS added it. So the capture records the proof, from schema
 * data and with no AWS call: {@link ccUnsetKeysAtCapture} lists each top-level
 * property the committed registry snapshot (`TOP_LEVEL_PROPERTIES`) knew that
 * the read lacked and the template did not declare. A key AWS added after the
 * snapshot is in no list, and a record captured before this field has none, so
 * neither is compared on its absence. Decided at capture rather than at
 * comparison for that reason: the snapshot in the binary that runs `drift` can
 * be newer than the read.
 *
 * {@link unsetAtCaptureDriftKeys} is the ONE predicate detection and
 * `--revert` share: a listed key the baseline still lacks, the template does
 * not declare, and AWS now holds a value for that still reads as set (see its
 * doc for every exclusion: an unset spelling, the schema default, read-only
 * members or service tags alone, a key another resource writes, a masked
 * position). Drift's existing ignore rules still run on the result.
 *
 * The SDK route (go-to-k/cdkd#8234): an SDK provider's `readCurrentState`
 * omits unset keys too, but its key set is cdkd code that changes between
 * releases, so the schema cannot be the universe there: a release that starts
 * reading a key with a placeholder would report it on every older record. The
 * provider DECLARES the universe instead (`getDriftReadbackKeys`: the keys its
 * read reports whenever set), the capture lists only declared keys
 * ({@link readbackKeysOf}), and drift compares a listed key on that route only
 * while the provider still declares it.
 *
 * Performance before parity: nothing here reads AWS. CloudFormation's own
 * drift compares only declared properties, so this goes past parity, as the
 * observed baseline itself does (docs/cli-drift.md is the spec).
 */
import type { ResourceState } from '../types/state.js';
import type { ResourceProvider } from '../types/resource.js';
import { hasOwnKey, ownValue } from '../utils/own-keys.js';
import { TOP_LEVEL_DEFAULTS, TOP_LEVEL_PROPERTIES } from './top-level-required.generated.js';
import { SIBLING_WRITE_PAIRS } from './sibling-owned-members/pairs.js';
import { READ_ONLY_ELEMENT_PATHS } from './read-only-element-paths.generated.js';
import { stampLateReadPaths } from './late-read-paths.js';

/**
 * The top-level properties of `resourceType`'s registry snapshot (the Cloud
 * Control route's universe) that `observed` lacks and `properties` (the
 * template intent) does not declare, sorted; `undefined` for a type the
 * snapshot does not carry. Pure.
 */
export function ccUnsetKeysAtCapture(
  resourceType: string,
  observed: Readonly<Record<string, unknown>>,
  properties: Readonly<Record<string, unknown>> | undefined
): string[] | undefined {
  return unsetKeysOf(TOP_LEVEL_PROPERTIES.get(resourceType), observed, properties);
}

/** The keys of `universe` `observed` lacks and `properties` does not declare, sorted. */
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

/**
 * The keys an SDK provider declares its `readCurrentState` reports whenever
 * set, for `resourceType` (go-to-k/cdkd#8234); `undefined` when the provider
 * declares none or returns a non-list. `observed`: the read a capture is
 * about to record, which lets the provider withhold keys that read could not
 * have seen (go-to-k/cdkd#8527); drift passes none. Pure.
 */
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

/**
 * Stamp {@link ResourceState.ccUnsetKeysAtCapture} on a record whose
 * `observedProperties` a full read just replaced: from the registry snapshot
 * when the read was a Cloud Control one (`routedTo`, the routing decision the
 * read took; the record's `provisionedBy` by default, which a broken Cloud
 * Control route can overrule), from `provider`'s declared readback keys
 * otherwise (go-to-k/cdkd#8234), removed when neither applies (a type
 * the snapshot lacks, a provider declaring none), so a list never outlives
 * the read it describes. Also stamps `lateReadPathsUnsetAtCapture`
 * (`late-read-paths.ts`). Mutates `record`.
 */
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
  // go-to-k/cdkd#8456: the same full read proves which late-read paths it returned.
  stampLateReadPaths(record, provider, routedTo);
}

/**
 * The routing decision (provider and route) for `record` from `registry`, for
 * a stamp; `undefined`
 * when the lookup throws (an unregistered type), which stamps no SDK list.
 */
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

/**
 * After `cdkd drift --accept` rewrote a baseline: each top-level key the
 * previous baseline held and `record.observedProperties` no longer does (an
 * accepted out-of-band REMOVAL) joins the record's list, since the read showed
 * it unset; a record with no list keeps none (its other keys were never
 * proven). Mutates `record`.
 */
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

/**
 * A captured value that records nothing: `null`, `undefined`, `[]` or `{}`.
 * The ONE spelling of "captured empty" the drift skip (`drift-calculator.ts`),
 * the re-capture rule (`undeclared-unset-recapture.ts`) and
 * {@link unsetAtCaptureDriftKeys} share.
 */
export function isCapturedEmpty(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (Array.isArray(value) && value.length === 0) ||
    (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0)
  );
}

/**
 * The top-level keys drift compares although the observed baseline holds no
 * value for them: each key `record.ccUnsetKeysAtCapture` names that the
 * baseline still lacks, and each key the baseline recorded EMPTY
 * ({@link isCapturedEmpty}: the read returned it, so it was known to the read
 * and needs no list, go-to-k/cdkd#8568) that no later re-capture found set by
 * another writer (`undeclaredWrittenKeys`, #8255) and that `emptyUniverse`
 * holds when given (the keys the read reports whenever set). Either kind must
 * be undeclared by `record.properties`, and `aws` must hold a value for it
 * that still reads as SET once the parts no configuration owns are taken out.
 * A key is never compared here when:
 *
 * - its value is empty (`null`, `""`, `[]`, `{}`), the schema's own default,
 *   only read-only members (`readOnlyPaths`, dotted, the type's schema), or
 *   only AWS-service tags (`aws:` keys, `AmazonECSManaged`): an unset key a
 *   read model spells that way is still unset;
 * - another resource writes it onto this one (every non-`none` row of
 *   `SIBLING_WRITE_PAIRS`, the stack's own siblings or not: a writer in
 *   another stack or tool fills it after the capture, the #1498 rule's case);
 * - the record names a masked position under it (`observedMaskedLeaves`): a
 *   secret once echoed there stays uncompared, as before this list existed.
 *
 * The #1498 skip of an undeclared key recorded empty is this same exclusion
 * set: a key no other resource writes and AWS still holds empty is not
 * reported, so only a value set outside cdkd is.
 *
 * Empty for a record with no observed baseline. Sorted. Pure.
 */
export function unsetAtCaptureDriftKeys(
  resourceType: string,
  record: Pick<
    ResourceState,
    | 'observedProperties'
    | 'properties'
    | 'ccUnsetKeysAtCapture'
    | 'observedMaskedLeaves'
    | 'undeclaredWrittenKeys'
  >,
  aws: Readonly<Record<string, unknown>>,
  readOnlyPaths: readonly string[] = [],
  emptyUniverse?: readonly string[]
): string[] {
  const baseline = record.observedProperties;
  if (baseline === undefined) return [];
  const declared = record.properties ?? {};
  const written = Array.isArray(record.undeclaredWrittenKeys) ? record.undeclaredWrittenKeys : [];
  const listed = [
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
        if (hasOwnKey(declared, key) || !hasOwnKey(aws, key)) return false;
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

/**
 * {@link unsetAtCaptureDriftKeys} for the read in hand (go-to-k/cdkd#8234):
 * a Cloud Control read (`ccRead`) compares every listed key; an SDK
 * provider's read only the keys `provider` still declares it reads
 * ({@link readbackKeysOf}), so a list stamped on another route, or by a
 * release that declared more, never compares a key this read cannot return.
 * The one predicate detection and `--revert` share. Pure.
 */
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
  const routeKeys = read.ccRead ? undefined : readbackKeysOf(read.provider, resourceType);
  if (!read.ccRead && routeKeys === undefined) return [];
  // A key recorded empty is compared within the same universe the list is
  // drawn from: the registry snapshot on Cloud Control, the declared readback
  // keys on an SDK provider (go-to-k/cdkd#8568).
  const emptyUniverse = routeKeys ?? TOP_LEVEL_PROPERTIES.get(resourceType) ?? [];
  return unsetAtCaptureDriftKeys(
    resourceType,
    record,
    aws,
    read.readOnlyPaths ?? [],
    emptyUniverse
  ).filter((key) => routeKeys === undefined || routeKeys.includes(key));
}

let siblingWrittenCache: ReadonlyMap<string, ReadonlySet<string>> | undefined;

/**
 * Per parent type, the top-level keys another resource type writes onto it:
 * every `SIBLING_WRITE_PAIRS` verdict but `none` (`table`, `helper`,
 * `live-owned`) whose key is a whole top-level property (each of `A / B / C`;
 * never a nested member such as `Instances.X`).
 */
export function siblingWrittenKeys(): ReadonlyMap<string, ReadonlySet<string>> {
  if (siblingWrittenCache !== undefined) return siblingWrittenCache;
  const out = new Map<string, Set<string>>();
  for (const pair of SIBLING_WRITE_PAIRS) {
    if (pair.verdict === 'none') continue;
    for (const part of pair.key.split('/')) {
      // A WHOLE top-level key only: a nested owned member (a scaler's
      // `GlobalSecondaryIndexes[...].ProvisionedThroughput`) leaves the rest of
      // the key the user's, so a new index there stays drift.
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

/**
 * `value` (the live `key`) without its read-only members, as a copy; `value`
 * when none applies. The paths are the type's dotted read-only paths and its
 * read-only array-element paths (`READ_ONLY_ELEMENT_PATHS`, `*` for every
 * element, go-to-k/cdkd#8077).
 */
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

/** A tag property (`Tags`, `IdentityPoolTags`, `ResourceTags`, ...). */
function isTagKey(key: string): boolean {
  return /Tags$/.test(key);
}

/**
 * Tags holding only AWS-service tags (`aws:` keys, ECS's `AmazonECSManaged`),
 * in either registry shape: a `{ Key, Value }` list or a key-to-value map.
 */
function onlyServiceTags(value: unknown): boolean {
  const service = (key: unknown): boolean =>
    typeof key === 'string' && (key.startsWith('aws:') || key === 'AmazonECSManaged');
  if (Array.isArray(value)) {
    return value.length > 0 && value.every((tag) => isPlainObject(tag) && service(tag['Key']));
  }
  return isPlainObject(value) && Object.keys(value).length > 0 && Object.keys(value).every(service);
}

/**
 * `null`, `undefined`, `""`, or a list or object holding only empty lists and
 * objects (`[]`, `{}`, `[{}]`, `{ Endpoint: {} }` once read-only members
 * left): a read's spelling of "not set". A member's own `""` or `null` is a
 * value (`Tags: { team: "" }` is set).
 */
function isUnsetSpelling(value: unknown): boolean {
  return value === undefined || value === null || value === '' || isEmptyContainer(value);
}

function isEmptyContainer(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(isEmptyContainer);
  return isPlainObject(value) && Object.values(value).every(isEmptyContainer);
}
