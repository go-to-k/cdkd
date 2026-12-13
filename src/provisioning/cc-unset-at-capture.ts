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
 * Performance before parity: nothing here reads AWS. CloudFormation's own
 * drift compares only declared properties, so this goes past parity, as the
 * observed baseline itself does (docs/cli-drift.md is the spec).
 */
import type { ResourceState } from '../types/state.js';
import { hasOwnKey, ownValue } from '../utils/own-keys.js';
import { TOP_LEVEL_DEFAULTS, TOP_LEVEL_PROPERTIES } from './top-level-required.generated.js';
import { SIBLING_WRITE_PAIRS } from './sibling-owned-members/pairs.js';
import { READ_ONLY_ELEMENT_PATHS } from './read-only-element-paths.generated.js';

/**
 * The top-level properties of `resourceType`'s registry snapshot that
 * `observed` lacks and `properties` (the template intent) does not declare,
 * sorted; `undefined` for a type the snapshot does not carry. Pure.
 */
export function ccUnsetKeysAtCapture(
  resourceType: string,
  observed: Readonly<Record<string, unknown>>,
  properties: Readonly<Record<string, unknown>> | undefined
): string[] | undefined {
  const schema = TOP_LEVEL_PROPERTIES.get(resourceType);
  if (schema === undefined) return undefined;
  return schema
    .filter((key) => !hasOwnKey(observed, key) && !hasOwnKey(properties ?? {}, key))
    .sort();
}

/**
 * Stamp {@link ResourceState.ccUnsetKeysAtCapture} on a record whose
 * `observedProperties` a full Cloud Control read just replaced: set on a
 * `provisionedBy: 'cc-api'` record of a type the snapshot carries, removed
 * otherwise (a record that left the route, a type the snapshot lacks), so a
 * list never outlives the read it describes on another route. Mutates
 * `record`.
 */
export function stampCcUnsetKeysAtCapture(
  record: Pick<
    ResourceState,
    'resourceType' | 'provisionedBy' | 'observedProperties' | 'properties' | 'ccUnsetKeysAtCapture'
  >
): void {
  const keys =
    record.provisionedBy === 'cc-api' && record.observedProperties !== undefined
      ? ccUnsetKeysAtCapture(record.resourceType, record.observedProperties, record.properties)
      : undefined;
  if (keys === undefined) delete record.ccUnsetKeysAtCapture;
  else record.ccUnsetKeysAtCapture = keys;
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
 * The top-level keys drift compares although the observed baseline lacks
 * them: each key `record.ccUnsetKeysAtCapture` names that the baseline still
 * lacks, `record.properties` does not declare, and `aws` holds a value for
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
 * Empty for a record with no observed baseline or no list. Sorted. Pure.
 */
export function unsetAtCaptureDriftKeys(
  resourceType: string,
  record: Pick<
    ResourceState,
    'observedProperties' | 'properties' | 'ccUnsetKeysAtCapture' | 'observedMaskedLeaves'
  >,
  aws: Readonly<Record<string, unknown>>,
  readOnlyPaths: readonly string[] = []
): string[] {
  const baseline = record.observedProperties;
  const listed = record.ccUnsetKeysAtCapture;
  if (baseline === undefined || !Array.isArray(listed)) return [];
  const declared = record.properties ?? {};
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
        if (hasOwnKey(baseline, key) || hasOwnKey(declared, key) || !hasOwnKey(aws, key)) {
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
