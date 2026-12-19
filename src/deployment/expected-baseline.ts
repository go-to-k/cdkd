/**
 * go-to-k/cdkd#8661 (recurrence of #8212, #8654): a drift baseline written
 * from a fresh read keeps every difference drift would have reported.
 *
 * `cdkd drift` compares AWS with the record's baseline: its
 * `observedProperties` when it holds one, else its `properties` (what cdkd
 * claims applied). A writer that installs a fresh read of AWS as that
 * baseline at a moment AWS already disagrees with it makes drift compare AWS
 * with itself: the difference is reported clean from then on, and `--revert`
 * has nothing to restore. That happened at the migration's import (#8654),
 * the deploy-start refresh of a record whose capture was missed (a failed
 * `--no-rollback` deploy, an interrupt, a failed read), an import's
 * re-capture of a record it kept, a plain import's key left at the
 * template's value, and a rollback's in-place revert that AWS reported
 * applied but never took.
 *
 * {@link baselineHoldingExpected} is the ONE remedy. It runs drift's own
 * comparison (`computeDriftChanges`) of the record's baseline against the
 * read, and answers the read with the EXPECTED value at each difference:
 *  - against a prior observed baseline (`'drift-baseline'`, the record holds
 *    one): the whole top-level key as that baseline held it, in AWS's own
 *    spelling, so drift's verdict is the one it gave before the write;
 *  - against `properties` (`'template'`, or a record with no baseline): only
 *    the differing LEAVES take the record's value, scalars in AWS's type, so
 *    a member AWS fills in that the record never sets stays as read; a leaf
 *    under a list AWS orders differently takes the record's whole list there;
 *    `Tags` merge (the record's tags at its values over AWS's, a tag only AWS
 *    holds kept).
 * `keys` limits the keys considered, and `proof` (template mode) seeds a key
 * only where that bag held the record's value under the same comparison: the
 * comparator reads this key's spelling for this resource.
 *
 * NOT SEEDED: a key holding a secret on either side (a dynamic reference, a
 * mask, a `NoEcho` or derived-secret coordinate), answered by name in
 * `unseeded`; a key the record keeps unsettled (drift compares it against
 * `properties` already, `unsettled-changes.ts`); a key a Cloud Control read
 * model is recorded to omit, which the read lacks; an accepted create-only
 * drop; a key the read lacks that an SDK route does not declare it reads
 * whenever set (`getDriftReadbackKeys`), so its absence is no removal. WHAT IS WRITTEN comes from the record itself, which state already
 * persists; the caller keeps its write going through the state redaction.
 *
 * NO AWS CALL: the comparison runs inside `withoutDriftLookups` (a
 * canonicalizer's lookup answers nothing, so the pair stays as read), the
 * schema paths come from what this run already looked up or the committed
 * snapshot, and no principal id is resolved. Never mutates its arguments.
 */
import { computeDriftChanges } from '../cli/commands/drift/compare-changes.js';
import { settledWriteOnlyDriftPaths } from '../cli/commands/drift/baseline-keys.js';
import { revertPathSegments } from '../cli/commands/drift/redaction.js';
import { withoutDriftLookups } from '../provisioning/drift-lookup-scope.js';
import { readbackKeysOf } from '../provisioning/cc-unset-at-capture.js';
import { getReadOnlyPropertyPathsWithoutLookup } from '../provisioning/read-only-properties.js';
import { recordedSecrecyOf } from './secret-redaction/recorded-secrecy.js';
import { unsettledPropertiesOf } from '../state/unsettled-properties.js';
import { acceptedCreateOnlyDropsOf } from '../types/state/helpers.js';
import type { PropertyDrift } from '../analyzer/drift-calculator.js';
import type { ResourceProvider, ReadCurrentStateContext } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { isDeepStrictEqual } from 'node:util';

const TAGS = 'Tags';

/** Why a differing key keeps AWS's read. */
type UnseededReason = 'secret' | 'tags-shape';

/** What {@link baselineHoldingExpected} answered. */
export interface ExpectedBaseline {
  /** The baseline to record: `read` itself when nothing was seeded. */
  baseline: Record<string, unknown>;
  /** Top-level keys holding the expected value at a difference, sorted. */
  seeded: string[];
  /** Differing keys left at AWS's read, which drift therefore does not report. */
  unseeded: { key: string; reason: UnseededReason }[];
}

interface ExpectedBaselineArgs {
  logicalId: string;
  /** The record the read becomes the baseline of, as drift would compare it. */
  record: ResourceState;
  /** The fresh read about to be installed (already redacted where the caller redacts first). */
  read: Record<string, unknown>;
  provider: ResourceProvider;
  readContext?: ReadCurrentStateContext;
  /** What the record claims applied, where it is not yet its `properties` (the import's reconciled bag). */
  claimed?: Record<string, unknown>;
  /** `'template'` compares `properties` even where the record holds a baseline. */
  against?: 'drift-baseline' | 'template';
  /** Only these top-level keys are seeded. */
  keys?: ReadonlySet<string>;
  /** Template mode: seed a key only where this bag held the record's value. */
  proof?: Record<string, unknown>;
}

/** The read with the expected value at each difference drift would report; see the header. */
export async function baselineHoldingExpected(
  args: ExpectedBaselineArgs
): Promise<ExpectedBaseline> {
  const { record, read } = args;
  const prior = args.against === 'template' ? undefined : record.observedProperties;
  const declared = args.claimed ?? record.properties ?? {};
  const expected = prior ?? declared;
  const changes = await compare(args, expected, prior === undefined);
  const byKey = groupByKey(changes, args.keys, expected, read);
  if (byKey.size > 0 && args.proof !== undefined && prior === undefined) {
    // A key is proven when the proof bag holds the record's value there: the
    // same seeding over it would change nothing.
    const proof = args.proof;
    const proofChanges = groupByKey(
      await compare(args, declared, true, proof),
      args.keys,
      declared,
      proof
    );
    for (const key of [...byKey.keys()]) {
      const against = proofChanges.get(key);
      if (
        against !== undefined &&
        seedKey(structuredClone(proof), proof, declared, key, against) !== 'same'
      ) {
        byKey.delete(key);
      }
    }
  }
  const skipped = keysNeverSeeded(record, read);
  const baseline = structuredClone(read);
  const seeded = new Set<string>();
  const unseeded: ExpectedBaseline['unseeded'] = [];
  for (const [key, keyChanges] of [...byKey].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (skipped.has(key)) continue;
    if (
      secretBearingKey(record, read, key) ||
      (prior !== undefined && secretBearingKey(record, prior, key))
    ) {
      unseeded.push({ key, reason: 'secret' });
      continue;
    }
    if (prior !== undefined) {
      if (hasOwnKey(prior, key)) setOwn(baseline, key, structuredClone(prior[key]));
      else delete baseline[key];
    } else {
      // A key the read lacks is AWS's removal only where the route reads it
      // whenever it is set (`getDriftReadbackKeys`; a Cloud Control model).
      if (!hasOwnKey(read, key) && !readsKeyWhenSet(args.provider, record, key, read)) continue;
      const outcome = seedKey(baseline, read, declared, key, keyChanges);
      if (outcome === 'tags-shape') unseeded.push({ key, reason: 'tags-shape' });
      if (outcome !== 'wrote') continue;
    }
    seeded.add(key);
  }
  return {
    baseline: seeded.size > 0 ? baseline : read,
    seeded: [...seeded].sort(),
    unseeded,
  };
}

/** Whether `record`'s route reads `key` back whenever AWS holds it (go-to-k/cdkd#8234). */
function readsKeyWhenSet(
  provider: ResourceProvider,
  record: ResourceState,
  key: string,
  read: Record<string, unknown>
): boolean {
  if (record.provisionedBy === 'cc-api') return true;
  return readbackKeysOf(provider, record.resourceType, read)?.includes(key) === true;
}

/** The comparison's changes per top-level key, `keys` only when given. */
function groupByKey(
  changes: readonly PropertyDrift[],
  keys: ReadonlySet<string> | undefined,
  ...bags: Record<string, unknown>[]
): Map<string, PropertyDrift[]> {
  const out = new Map<string, PropertyDrift[]>();
  for (const change of changes) {
    const key = topLevelKeyOf(change.path, ...bags);
    if (key === undefined || (keys !== undefined && !keys.has(key))) continue;
    out.set(key, [...(out.get(key) ?? []), change]);
  }
  return out;
}

/**
 * Seed `declared`'s value at `key` into `baseline` (a copy of `live`):
 * `'wrote'`, `'same'` when every difference is made of members only AWS holds
 * (nothing to seed), `'tags-shape'` for tags cdkd cannot merge.
 */
function seedKey(
  baseline: Record<string, unknown>,
  live: Record<string, unknown>,
  declared: Record<string, unknown>,
  key: string,
  changes: readonly PropertyDrift[]
): 'wrote' | 'same' | 'tags-shape' {
  if (key === TAGS) {
    const held = hasOwnKey(live, TAGS) ? live[TAGS] : undefined;
    const tags = expectedTagsOverLive(declared[TAGS], held);
    if (tags === undefined) return 'tags-shape';
    if (isDeepStrictEqual(tags, held)) return 'same';
    setOwn(baseline, TAGS, tags);
    return 'wrote';
  }
  let wrote = false;
  for (const change of changes) wrote = seedLeaf(baseline, live, declared, change, key) || wrote;
  return wrote ? 'wrote' : 'same';
}

/** Drift's comparison of `baseline` against `aws` (the read unless given), with no AWS call. */
function compare(
  args: ExpectedBaselineArgs,
  baseline: Record<string, unknown>,
  againstTemplate: boolean,
  aws: Record<string, unknown> = args.read
): Promise<PropertyDrift[]> {
  const { record, logicalId, provider } = args;
  const cloudControl = record.provisionedBy === 'cc-api';
  return withoutDriftLookups(() =>
    computeDriftChanges({
      // Observed mode compares `baseline`, which is the record's own baseline.
      resource: record,
      logicalId,
      provider,
      comparisonBaseline: baseline,
      aws,
      againstTemplate,
      resolvePrincipalUniqueId: async () => undefined,
      ...(args.readContext && { readContext: args.readContext }),
      ...(cloudControl && {
        readOnlyPathsLookup: getReadOnlyPropertyPathsWithoutLookup(record.resourceType),
        writeOnlyPathsLookup: settledWriteOnlyDriftPaths(record.resourceType),
      }),
    })
  );
}

/**
 * Keys drift answers some other way, so a difference there is not seeded: one
 * the record keeps unsettled, an accepted create-only drop, and one a Cloud
 * Control read model is recorded to omit that the read lacks.
 */
function keysNeverSeeded(record: ResourceState, read: Record<string, unknown>): Set<string> {
  const out = new Set<string>([
    ...unsettledPropertiesOf(record),
    ...acceptedCreateOnlyDropsOf(record),
  ]);
  const omitted = Array.isArray(record.ccReadModelOmittedKeys) ? record.ccReadModelOmittedKeys : [];
  for (const key of omitted) if (typeof key === 'string' && !hasOwnKey(read, key)) out.add(key);
  return out;
}

/** The top-level key a comparator path sits under, in either bag. */
function topLevelKeyOf(path: string, ...bags: Record<string, unknown>[]): string | undefined {
  for (const bag of bags) {
    if (hasOwnKey(bag, path)) return path;
    for (const key of Object.keys(bag)) {
      if (path.startsWith(`${key}.`) || path.startsWith(`${key}[`)) return key;
    }
  }
  const head = revertPathSegments(path)[0];
  return typeof head === 'string' ? head : undefined;
}

/**
 * Whether `key` carries anything secret on either side: a dynamic reference
 * or a mask in the record's value, a mask in the read, or a coordinate a
 * secret-tracking field of the record names under it. Shared with the
 * import's reconciliation (go-to-k/cdkd#8212).
 */
export function secretBearingKey(
  resource: Pick<ResourceState, 'properties' | 'noEchoLeaves' | 'maskedPropertyFingerprints'> &
    Partial<
      Pick<
        ResourceState,
        'derivedSecretLeaves' | 'observedMaskedLeaves' | 'maskedPropertyInputFingerprints'
      >
    >,
  observed: Record<string, unknown>,
  key: string
): boolean {
  if (recordedSecrecyOf(resource, { field: 'properties', key }) !== 'clear') return true;
  if (recordedSecrecyOf({ properties: observed }, { field: 'properties', key }) !== 'clear') {
    return true;
  }
  const coordinates = [
    ...(Array.isArray(resource.derivedSecretLeaves) ? resource.derivedSecretLeaves : []),
    ...(Array.isArray(resource.observedMaskedLeaves) ? resource.observedMaskedLeaves : []),
  ];
  if (coordinates.some((c) => Array.isArray(c) && c[0] === key)) return true;
  const inputs = resource.maskedPropertyInputFingerprints;
  return inputs !== null && typeof inputs === 'object' && hasOwnKey(inputs, key);
}

/**
 * Write the record's value at one difference into `baseline`, merged over
 * AWS's (a member only AWS holds, such as a generated id, stays), and answer
 * whether anything changed: a difference made only of members the record
 * never sets is no difference. A path through a list whose read element does
 * not sit where the comparison put it (a list the comparator sorts) is
 * written at the list.
 */
function seedLeaf(
  baseline: Record<string, unknown>,
  read: Record<string, unknown>,
  declared: Record<string, unknown>,
  change: PropertyDrift,
  key: string
): boolean {
  let segments = revertPathSegments(change.path);
  let expected = change.stateValue;
  if (segments[0] !== key || !hasOwnKey(declared, key)) {
    segments = [key];
    expected = declared[key];
  } else {
    const firstIndex = segments.findIndex((s) => typeof s === 'number');
    if (firstIndex > 0 && !isDeepStrictEqual(valueAt(read, segments), change.awsValue)) {
      segments = segments.slice(0, firstIndex);
      expected = valueAt(declared, segments);
    }
  }
  const live = valueAt(read, segments);
  if (expected === undefined) {
    if (live === undefined) return false;
    if (deleteLeaf(baseline, segments)) return true;
    setOwn(baseline, key, structuredClone(declared[key]));
    return true;
  }
  const merged = expectedOverLive(expected, live);
  if (isDeepStrictEqual(merged, live)) return false;
  if (!setLeaf(baseline, segments, merged)) {
    // A shape the read does not share (a scalar where the record holds a
    // struct): the record's whole value, which drift reports as it stands.
    setOwn(baseline, key, structuredClone(declared[key]));
  }
  return true;
}

/**
 * `expected` over `live`: an object keeps each member only `live` holds, a
 * list of the same length merges element by element, and a scalar takes
 * AWS's type ({@link inAwsType}); anything else is `expected`.
 */
function expectedOverLive(expected: unknown, live: unknown): unknown {
  if (isPlainRecord(expected) && isPlainRecord(live)) {
    const out = structuredClone(live);
    for (const key of Object.keys(expected)) {
      setOwn(
        out,
        key,
        expectedOverLive(expected[key], Object.hasOwn(live, key) ? live[key] : undefined)
      );
    }
    return out;
  }
  if (Array.isArray(expected) && Array.isArray(live) && expected.length === live.length) {
    return expected.map((item, i) => expectedOverLive(item, live[i]));
  }
  return inAwsType(expected, live);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * `expected` in the scalar type AWS reports at that leaf, when the record
 * spells it otherwise (a `Number` parameter's `"60"` for AWS's `60`); any
 * other value as it is.
 */
function inAwsType(expected: unknown, aws: unknown): unknown {
  if (typeof expected === 'string') {
    if (typeof aws === 'number' && expected.trim() !== '' && Number.isFinite(Number(expected))) {
      return Number(expected);
    }
    // CloudFormation's boolean text, any case.
    if (typeof aws === 'boolean' && /^(?:true|false)$/i.test(expected)) {
      return /^true$/i.test(expected);
    }
  }
  if (typeof aws === 'string' && (typeof expected === 'number' || typeof expected === 'boolean')) {
    return String(expected);
  }
  return structuredClone(expected);
}

function valueAt(bag: unknown, segments: readonly (string | number)[]): unknown {
  let node = bag;
  for (const seg of segments) {
    if (node === null || typeof node !== 'object') return undefined;
    if (!Object.hasOwn(node, seg)) return undefined;
    node = (node as Record<string | number, unknown>)[seg];
  }
  return node;
}

/** Write `value` at `segments` in `bag`, creating missing containers; false on a shape clash. */
function setLeaf(
  bag: Record<string, unknown>,
  segments: readonly (string | number)[],
  value: unknown
): boolean {
  if (segments.length === 0) return false;
  let node: unknown = bag;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    if (!isContainerFor(node, seg)) return false;
    const container = node as Record<string | number, unknown>;
    let child = Object.hasOwn(container, seg) ? container[seg] : undefined;
    if (child === undefined) {
      child = typeof segments[i + 1] === 'number' ? [] : {};
      setOwn(container, seg, child);
    }
    node = child;
  }
  const last = segments[segments.length - 1]!;
  if (!isContainerFor(node, last)) return false;
  setOwn(node as Record<string | number, unknown>, last, value);
  return true;
}

/** Remove the leaf at `segments` (an object member); false where it cannot. */
function deleteLeaf(bag: Record<string, unknown>, segments: readonly (string | number)[]): boolean {
  const parent = valueAt(bag, segments.slice(0, -1));
  const last = segments[segments.length - 1];
  if (typeof last !== 'string' || parent === null || typeof parent !== 'object') return false;
  if (Array.isArray(parent)) return false;
  delete (parent as Record<string, unknown>)[last];
  return true;
}

function isContainerFor(node: unknown, seg: string | number): boolean {
  if (node === null || typeof node !== 'object') return false;
  return Array.isArray(node) === (typeof seg === 'number');
}

/** An own data property, safe for `__proto__`. */
function setOwn(
  target: Record<string | number, unknown>,
  key: string | number,
  value: unknown
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * The tag map of a CloudFormation tag list or tag map, `undefined` for any
 * other shape; an absent value holds no tags.
 */
export function tagMap(value: unknown): Map<string, unknown> | undefined {
  if (value === undefined || value === null) return new Map();
  if (Array.isArray(value)) {
    const map = new Map<string, unknown>();
    for (const entry of value) {
      if (entry === null || typeof entry !== 'object') return undefined;
      const { Key, Value } = entry as { Key?: unknown; Value?: unknown };
      if (typeof Key !== 'string') return undefined;
      map.set(Key, Value);
    }
    return map;
  }
  if (typeof value === 'object') return new Map(Object.entries(value as Record<string, unknown>));
  return undefined;
}

/**
 * AWS's tags with each tag the record declares at its value (one AWS lacks
 * added), in AWS's shape, or the record's when AWS reports none: a tag only
 * AWS holds stays, so drift never reports another tool's tag. `undefined`
 * for a shape cdkd cannot merge.
 */
function expectedTagsOverLive(declared: unknown, live: unknown): unknown {
  const want = tagMap(declared);
  const have = tagMap(live);
  if (want === undefined || have === undefined) return undefined;
  const merged = new Map(have);
  for (const [k, v] of want) merged.set(k, v);
  const asMap =
    live === undefined || live === null ? !Array.isArray(declared) : !Array.isArray(live);
  if (asMap) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of merged) setOwn(out, k, v);
    return out;
  }
  return [...merged].map(([Key, Value]) => ({ Key, Value }));
}
