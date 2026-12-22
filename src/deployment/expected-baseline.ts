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
 * NOT SEEDED: an unresolved intrinsic, whose leaf stays as read; a key holding a secret on either side (a dynamic reference, a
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
import { collectUnresolvedIntrinsicObjectPaths } from '../cli/commands/drift/revert-merge.js';
import { withoutDriftLookups } from '../provisioning/drift-lookup-scope.js';
import { readbackKeysOf } from '../provisioning/cc-unset-at-capture.js';
import {
  isOmittedVersionDefault,
  verbatimEchoDriftKeys,
} from '../analyzer/drift-verbatim-paths.js';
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
  /** False when no comparison could be made (no route, or it failed): the read is AWS's. */
  compared: boolean;
  /** Differing keys left at AWS's read, which drift therefore does not report. */
  unseeded: { key: string; reason: UnseededReason }[];
}

interface ExpectedBaselineArgs {
  logicalId: string;
  /** The record the read becomes the baseline of, as drift would compare it. */
  record: ResourceState;
  /** The fresh read about to be installed (already redacted where the caller redacts first). */
  read: Record<string, unknown>;
  /** The record's route; none seeds nothing. */
  provider: ResourceProvider | undefined;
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
  const none = (compared: boolean): ExpectedBaseline => ({
    baseline: args.read,
    seeded: [],
    unseeded: [],
    compared,
  });
  if (args.keys !== undefined && args.keys.size === 0) return none(true);
  if (args.provider === undefined) return none(false);
  try {
    return await seedExpected({ ...args, provider: args.provider });
  } catch {
    // No evidence either way: AWS's read, as before go-to-k/cdkd#8661.
    return none(false);
  }
}

async function seedExpected(
  args: ExpectedBaselineArgs & { provider: ResourceProvider }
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
        seedKey(structuredClone(proof), proof, declared, key, against, record.resourceType) !==
          'same'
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
      // whenever it is set (an SDK route's `getDriftReadbackKeys`).
      if (!hasOwnKey(read, key) && !readsKeyWhenSet(args.provider, record, key, read)) continue;
      const outcome = seedKey(baseline, read, declared, key, keyChanges, record.resourceType);
      if (outcome === 'tags-shape') unseeded.push({ key, reason: 'tags-shape' });
      if (outcome !== 'wrote') continue;
      if (!keepReadAtIntrinsics(baseline, read, declared, key)) continue;
    }
    seeded.add(key);
  }
  return {
    baseline: seeded.size > 0 ? baseline : read,
    seeded: [...seeded].sort(),
    unseeded,
    compared: true,
  };
}

/**
 * Put `read` back wherever `declared[key]` holds an unresolved intrinsic: the
 * record knows no value there, and a snapshot holding the object would be
 * reported, and sent by a revert, as if it were one. A list holding one takes
 * the read's whole. False when `key` then holds nothing but the read.
 */
function keepReadAtIntrinsics(
  baseline: Record<string, unknown>,
  read: Record<string, unknown>,
  declared: Record<string, unknown>,
  key: string
): boolean {
  const paths = collectUnresolvedIntrinsicObjectPaths(declared, new Set([key]));
  if (paths.length === 0 || key === TAGS) return true; // `resolvedTagsOf`
  for (const path of paths) {
    const segments = objectPathIn(path, declared) ?? [key];
    const held = valueAt(read, segments);
    if (held !== undefined) {
      setLeaf(baseline, segments, structuredClone(held));
      continue;
    }
    // With it goes each container seeded only to hold it.
    deleteLeaf(baseline, segments);
    for (let at = segments.slice(0, -1); at.length > 0; at = at.slice(0, -1)) {
      const parent = valueAt(baseline, at);
      if (!isPlainRecord(parent) || Object.keys(parent).length > 0) break;
      if (valueAt(read, at) !== undefined) break;
      deleteLeaf(baseline, at);
    }
  }
  return !isDeepStrictEqual(baseline[key], read[key]);
}

/** Whether `record`'s route reads `key` back whenever AWS holds it (go-to-k/cdkd#8234). */
function readsKeyWhenSet(
  provider: ResourceProvider,
  record: ResourceState,
  key: string,
  read: Record<string, unknown>
): boolean {
  // A Cloud Control model may never hold a key it was sent (#8171); without
  // an own write's proof that is no evidence either.
  if (record.provisionedBy === 'cc-api') return false;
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
  changes: readonly PropertyDrift[],
  resourceType: string
): 'wrote' | 'same' | 'tags-shape' {
  if (key === TAGS) {
    const held = hasOwnKey(live, TAGS) ? live[TAGS] : undefined;
    const tags = expectedTagsOverLive(resolvedTagsOf(declared[TAGS]), held);
    if (tags === undefined) return 'tags-shape';
    if (isDeepStrictEqual(tags, held)) return 'same';
    setOwn(baseline, TAGS, tags);
    return 'wrote';
  }
  let wrote = false;
  const verbatim = verbatimEchoDriftKeys(resourceType).includes(key);
  for (const change of changes) {
    wrote = seedAt(baseline, live, declared, change.path, key, verbatim) || wrote;
  }
  return wrote ? 'wrote' : 'same';
}

/** Drift's comparison of `baseline` against `aws` (the read unless given), with no AWS call. */
function compare(
  args: ExpectedBaselineArgs & { provider: ResourceProvider },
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
 * Write the record's value at one difference (`path`, a comparator path) into
 * `baseline` (a copy of `live`), merged over AWS's ({@link expectedOverLive}),
 * and answer whether anything changed: a difference made only of members the
 * record never sets is no difference. The path is resolved against the
 * record's own bag (a key holding a `.` included) down to its first list,
 * which is written whole: the comparator's list indexes are of its sorted
 * copy, not of the read.
 */
function seedAt(
  baseline: Record<string, unknown>,
  live: Record<string, unknown>,
  declared: Record<string, unknown>,
  path: string,
  key: string,
  verbatim: boolean
): boolean {
  // A document the read echoes verbatim (`drift-verbatim-paths.ts`): a member
  // only AWS holds there is an out-of-band addition, never a default, so the
  // record's document is written whole.
  if (verbatim) {
    const document = structuredClone(declared[key]);
    // The `Version` a service writes into a document submitted without one
    // (#6624) is no drift: it stays as read.
    const held = isPlainRecord(live[key]) ? live[key] : undefined;
    if (
      isPlainRecord(document) &&
      !hasOwnKey(document, 'Version') &&
      held !== undefined &&
      isOmittedVersionDefault(`${key}.Version`, held['Version'], [key])
    ) {
      setOwn(document, 'Version', held['Version']);
    }
    if (isDeepStrictEqual(document, live[key])) return false;
    setOwn(baseline, key, document);
    return true;
  }
  const segments = objectPathIn(path, declared) ?? [key];
  if (segments[0] !== key) return writeMerged(baseline, live, declared, [key]);
  return writeMerged(baseline, live, declared, segments);
}

function writeMerged(
  baseline: Record<string, unknown>,
  live: Record<string, unknown>,
  declared: Record<string, unknown>,
  segments: readonly string[]
): boolean {
  const expected = valueAt(declared, segments);
  const held = valueAt(live, segments);
  if (expected === undefined) {
    if (held === undefined) return false;
    return deleteLeaf(baseline, segments);
  }
  const merged = expectedOverLive(expected, held);
  if (isDeepStrictEqual(merged, held)) return false;
  if (setLeaf(baseline, segments, merged)) return true;
  // A shape the read does not share (a scalar where the record holds a
  // struct): the record's whole value at the key, merged over AWS's.
  setOwn(baseline, segments[0]!, expectedOverLive(declared[segments[0]!], live[segments[0]!]));
  return true;
}

/**
 * The object keys of `bag` a comparator path walks before its first list
 * index, each the LONGEST own key the path continues with (a key may hold a
 * `.`); `undefined` when the path leaves `bag`.
 */
function objectPathIn(path: string, bag: Record<string, unknown>): string[] | undefined {
  const out: string[] = [];
  let node: unknown = bag;
  let pos = 0;
  while (pos < path.length && path[pos] !== '[') {
    if (!isPlainRecord(node)) return out.length > 0 ? out : undefined;
    const here = node;
    const key = Object.keys(here)
      .filter((k) => {
        if (!path.startsWith(k, pos)) return false;
        const next = path[pos + k.length];
        return next === undefined || next === '.' || next === '[';
      })
      .sort((a, b) => b.length - a.length)[0];
    if (key === undefined) return out.length > 0 ? out : undefined;
    out.push(key);
    node = here[key];
    pos += key.length;
    if (path[pos] === '.') pos++;
  }
  return out;
}

/**
 * `expected` over `live`: an object keeps each member only `live` holds; a
 * list takes, for each expected element, the live element holding it (in any
 * order), else the next unclaimed live element merged under it, else the
 * element as expected; a scalar takes AWS's type ({@link inAwsType}).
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
  if (Array.isArray(expected) && Array.isArray(live)) {
    const claimed = new Set<number>();
    const out: unknown[] = expected.map((item) => {
      const at = live.findIndex(
        (candidate, i) =>
          !claimed.has(i) && isDeepStrictEqual(expectedOverLive(item, candidate), candidate)
      );
      if (at < 0) return undefined;
      claimed.add(at);
      return structuredClone(live[at]);
    });
    return expected.map((item, i) => {
      if (out[i] !== undefined) return out[i];
      const at = live.findIndex((_, j) => !claimed.has(j));
      if (at < 0) return structuredClone(item);
      claimed.add(at);
      return expectedOverLive(item, live[at]);
    });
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

/** The tags whose key and value the record knows: an unresolved one stays as read. */
function resolvedTagsOf(declared: unknown): unknown {
  const unresolved = (value: unknown): boolean =>
    collectUnresolvedIntrinsicObjectPaths({ value }, new Set(['value'])).length > 0;
  if (Array.isArray(declared)) return declared.filter((tag) => !unresolved(tag));
  if (!isPlainRecord(declared) || unresolved(declared) === false) return declared;
  return Object.fromEntries(Object.entries(declared).filter(([, value]) => !unresolved(value)));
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
