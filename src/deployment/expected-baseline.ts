/**
 * A baseline taken from a fresh read must keep every difference drift would report, else drift
 * compares AWS with itself.
 */
import { isServiceManagedTagKey } from '../cli/commands/drift/revert-merge.js';
import { declaredKeysHeldByTemplate } from '../provisioning/uncaptured-keys.js';
import { withoutEfsAddedResource } from '../provisioning/settle-after-own-write.js';
import { computeDriftChanges } from '../cli/commands/drift/compare-changes.js';
import { settledWriteOnlyDriftPaths } from '../cli/commands/drift/baseline-keys.js';
import { revertPathSegments } from '../cli/commands/drift/redaction.js';
import { collectUnresolvedIntrinsicObjectPaths } from '../cli/commands/drift/revert-merge.js';
import { withoutDriftLookups } from '../provisioning/drift-lookup-scope.js';
import { readbackKeysOf } from '../provisioning/cc-unset-at-capture.js';
import {
  canonicalPolicyFoldForm,
  isOmittedVersionDefault,
  NOT_A_POLICY_PATH,
  policyFoldLeafEqual,
  OMITTED_POLICY_VERSION,
  verbatimEchoDriftKeys,
} from '../analyzer/drift-verbatim-paths.js';
import { getReadOnlyPropertyPathsWithoutLookup } from '../provisioning/read-only-properties.js';
import { recordedSecrecyOf } from './secret-redaction/recorded-secrecy.js';
import { isMemberLacking, seedPlainMembers } from './expected-baseline-members.js';
import { unsettledPropertiesOf } from '../state/unsettled-properties.js';
import { acceptedCreateOnlyDropsOf } from '../types/state/helpers.js';
import type { PropertyDrift } from '../analyzer/drift-calculator.js';
import type { ResourceProvider, ReadCurrentStateContext } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { keyOrderFreeJson } from './deploy-value-equality.js';
import { isWithinVersion, keepUnsent } from './unsent-baseline.js';
import { withoutSiblingBusStatements } from '../provisioning/event-bus-statements.js';
import { withoutAddedIdMembers, withoutOutsideMembers } from './outside-members.js';
import { sentAsReadLater } from '../provisioning/cloud-control/kms-key-spelling.js';
import { alignMapKeys } from '../analyzer/drift-map-keys.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { tagMap } from './tag-map.js';
import { isDeepStrictEqual } from 'node:util';

export { tagMap };

const TAGS = 'Tags';

type UnseededReason = 'secret' | 'secret-beside' | 'tags-shape' | 'unresolved';

export interface ExpectedBaseline {
  baseline: Record<string, unknown>;
  seeded: string[];
  /** Of `seeded`, keys only plain members beside a secret were seeded in. */
  memberSeeded?: string[];
  compared: boolean;
  unseeded: { key: string; reason: UnseededReason }[];
}

export interface ExpectedBaselineArgs {
  logicalId: string;
  record: ResourceState;
  read: Record<string, unknown>;
  provider: ResourceProvider | undefined;
  readContext?: ReadCurrentStateContext;
  claimed?: Record<string, unknown>;
  against?: 'drift-baseline' | 'template';
  keys?: ReadonlySet<string>;
  proof?: Record<string, unknown>;
  /** The earlier baseline, for `keys` nothing was sent at (`unsent-baseline.ts`). */
  unsent?: Record<string, unknown> | undefined;
  /** The properties the write started from, one bag per write (`mirrored-members.ts`). */
  sentFrom?: readonly Record<string, unknown>[] | undefined;
  /** Later ones, some maybe refused: only for a member AWS chooses at each write. */
  sentSince?: readonly Record<string, unknown>[] | undefined;
  /** The record has a baseline without its tags: only the template can explain a tag AWS holds. */
  ownTagsOnly?: boolean | undefined;
  /** Of `keys`, the ones to compare with the template only. */
  byTemplate?: ((key: string) => boolean) | undefined;
  /** Asked last, about what is really stored: a seeded key no longer holds what AWS added. */
  settle?: SettleBaseline | undefined;
}

export type SettleBaseline = (
  baseline: Record<string, unknown>
) => Promise<Record<string, unknown>>;

export async function baselineHoldingExpected(
  args: ExpectedBaselineArgs
): Promise<ExpectedBaseline> {
  const expected = await expectedBaselineOf(args);
  const { record, unsent, readContext } = args;
  const prior = args.against === 'template' ? undefined : record.observedProperties;
  if (unsent !== undefined) {
    expected.baseline = withoutOutsideMembers(
      record,
      expected.baseline,
      unsent,
      readContext,
      args.sentFrom
    );
  } else if (prior !== undefined) {
    expected.baseline = withoutAddedIdMembers(record, expected.baseline, prior, readContext);
  } else {
    expected.baseline = withoutSiblingBusStatements(record, expected.baseline, readContext);
  }
  if (args.settle === undefined) return expected;
  return { ...expected, baseline: await args.settle(expected.baseline) };
}

async function expectedBaselineOf(args: ExpectedBaselineArgs): Promise<ExpectedBaseline> {
  if (args.keys !== undefined && args.keys.size === 0) {
    return { baseline: args.read, seeded: [], unseeded: [], compared: true };
  }
  if (args.provider === undefined) return uncompared(args);
  try {
    const { provider, unsent } = args;
    return unsent === undefined
      ? await seedByRecord({ ...args, provider })
      : await keepUnsent({ ...args, provider, unsent });
  } catch {
    return uncompared(args);
  }
}

/** The template decides at a declared key the record's own baseline does not know. */
async function seedByRecord(
  args: ExpectedBaselineArgs & { provider: ResourceProvider }
): Promise<ExpectedBaseline> {
  const byTemplate =
    args.against === 'template'
      ? []
      : declaredKeysHeldByTemplate(args.record, args.read).filter(
          (key) => args.keys?.has(key) !== false
        );
  if (byTemplate.length === 0) return seedExpected(args);
  const first = await seedExpected({
    ...args,
    against: 'template',
    keys: new Set(byTemplate),
    ownTagsOnly: true,
  });
  const rest = await seedExpected({ ...args, read: first.baseline }, new Set(byTemplate));
  const memberSeeded = [...(first.memberSeeded ?? []), ...(rest.memberSeeded ?? [])].sort();
  return {
    baseline: rest.baseline,
    seeded: [...first.seeded, ...rest.seeded].sort(),
    ...(memberSeeded.length > 0 && { memberSeeded }),
    unseeded: [...first.unseeded, ...rest.unseeded],
    compared: true,
  };
}

function uncompared({ read, unsent, keys }: ExpectedBaselineArgs): ExpectedBaseline {
  const baseline = { ...read };
  const seeded: string[] = [];
  for (const key of (unsent && keys) ?? []) {
    const [was, now] = [unsent!, read].map((bag) => (hasOwnKey(bag, key) ? bag[key] : undefined));
    if (keyOrderFreeJson(was) === keyOrderFreeJson(now)) continue;
    if (was === undefined) delete baseline[key];
    else setOwn(baseline, key, structuredClone(was));
    seeded.push(key);
  }
  return {
    baseline: seeded.length > 0 ? baseline : read,
    seeded: seeded.sort(),
    unseeded: [],
    compared: false,
  };
}

export async function seedExpected(
  args: ExpectedBaselineArgs & { provider: ResourceProvider },
  except: ReadonlySet<string> = new Set()
): Promise<ExpectedBaseline> {
  const { record } = args;
  const prior = args.against === 'template' ? undefined : record.observedProperties;
  const claimed = args.claimed ?? record.properties ?? {};
  // A change is addressed by the compared side's keys, so it is seeded into a read holding them.
  const aligned = (answer: Record<string, unknown>): Record<string, unknown> =>
    alignMapKeys(record.resourceType, prior ?? claimed, answer);
  const read = aligned(args.read);
  const declaredFor = (answer: Record<string, unknown>): Record<string, unknown> =>
    sentAsReadLater(record.resourceType, record.physicalId, claimed, answer);
  const declared = declaredFor(read);
  const expected = prior ?? declared;
  const changes = await compare(args, expected, prior === undefined);
  const byKey = groupByKey(changes, args.keys, expected, read);
  for (const key of except) byKey.delete(key);
  if (byKey.size > 0 && args.proof !== undefined && prior === undefined) {
    const proof = aligned(args.proof);
    const claim = declaredFor(proof);
    const proofChanges = groupByKey(
      await compare(args, claim, true, proof),
      args.keys,
      claim,
      proof
    );
    for (const key of [...byKey.keys()]) {
      const against = proofChanges.get(key);
      if (
        against !== undefined &&
        seedKey(structuredClone(proof), proof, claim, key, against, record.resourceType) !== 'same'
      ) {
        byKey.delete(key);
      }
    }
  }
  const skipped = keysNeverSeeded(record, read);
  const baseline = structuredClone(read);
  const seeded = new Set<string>();
  const memberSeeded = new Set<string>();
  const unseeded: ExpectedBaseline['unseeded'] = [];
  for (const [key, keyChanges] of [...byKey].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (skipped.has(key)) continue;
    if (
      secretBearingKey(record, read, key) ||
      (prior !== undefined && secretBearingKey(record, prior, key))
    ) {
      const members = seedPlainMembers(baseline, record, read, prior ?? declared, key, keyChanges);
      if (members.wrote) [seeded, memberSeeded].forEach((set) => set.add(key));
      if (members.skipped > 0) {
        unseeded.push({ key, reason: members.wrote ? 'secret-beside' : 'secret' });
      }
      continue;
    }
    if (prior !== undefined) {
      if (hasOwnKey(prior, key)) setOwn(baseline, key, structuredClone(prior[key]));
      else delete baseline[key];
    } else {
      if (key === 'EngineVersion' && isWithinVersion(read[key], declared[key])) continue;
      if (!hasOwnKey(read, key) && !readsKeyWhenSet(args.provider, record, key, read)) continue;
      const held =
        args.ownTagsOnly === true && key === TAGS ? withOwnTagsOnly(read, declared) : read;
      const outcome = seedKey(baseline, held, declared, key, keyChanges, record.resourceType);
      if (outcome === 'tags-shape') unseeded.push({ key, reason: 'tags-shape' });
      if (outcome !== 'wrote') continue;
      const { differs, standsIn } = keepReadAtIntrinsics(baseline, read, declared, key, record);
      if (standsIn) unseeded.push({ key, reason: 'unresolved' });
      if (!differs) continue;
    }
    seeded.add(key);
  }
  return {
    baseline: seeded.size > 0 ? baseline : read,
    seeded: [...seeded].sort(),
    ...(memberSeeded.size > 0 && { memberSeeded: [...memberSeeded].sort() }),
    unseeded,
    compared: true,
  };
}

/**
 * The record knows no value at an unresolved intrinsic, so AWS's stands there. A list AWS's items
 * do not pair with keeps the intrinsic: taking AWS's list would hide an item added outside cdkd.
 */
function keepReadAtIntrinsics(
  baseline: Record<string, unknown>,
  answer: Record<string, unknown>,
  declared: Record<string, unknown>,
  key: string,
  { resourceType, physicalId }: Pick<ResourceState, 'resourceType' | 'physicalId'>
): { differs: boolean; standsIn: boolean } {
  const paths = key === TAGS ? [] : collectUnresolvedIntrinsicObjectPaths(declared, new Set([key]));
  let standsIn = false;
  const read = withoutEfsAddedResource(resourceType, declared, answer, physicalId);
  const policyKeys = verbatimEchoDriftKeys(resourceType);
  const isPolicyKey = policyKeys.includes(key);
  if (
    paths.length > 0 &&
    (isPolicyKey || holdsPolicyDocument(declared[key]) || holdsPolicyDocument(read[key]))
  ) {
    const filled = filledFromRead(
      declared[key],
      read[key],
      isPolicyKey ? { path: key, keys: policyKeys } : undefined
    );
    standsIn = filled !== UNPAIRED && fillsAlike(declared[key], filled);
    setOwn(baseline, key, structuredClone(standsIn ? filled : declared[key]));
    return { differs: !isDeepStrictEqual(baseline[key], read[key]), standsIn };
  }
  const filledLists = new Set<string>();
  for (const path of paths) {
    const segments = objectPathIn(path, declared) ?? [key];
    const held = valueAt(read, segments);
    const expected = valueAt(declared, segments);
    if (Array.isArray(expected)) {
      const id = JSON.stringify(segments);
      if (filledLists.has(id)) continue;
      filledLists.add(id);
      const filled = filledFromRead(expected, held);
      // Unpaired, the declared list replaces the merge, which may have fused an intrinsic item with
      // a live one.
      if (filled !== UNPAIRED) standsIn = true;
      setLeaf(baseline, segments, structuredClone(filled === UNPAIRED ? expected : filled));
      continue;
    }
    if (shapeDiffersAbove(read, segments)) {
      setLeaf(baseline, segments.slice(0, 1), structuredClone(declared[key]));
      continue;
    }
    // A member AWS lacks stays as declared, so drift reports its removal.
    if (held === undefined || !standsForOne(held, undefined, expected)) {
      setLeaf(baseline, segments, structuredClone(expected));
      continue;
    }
    standsIn = true;
    setLeaf(baseline, segments, structuredClone(held));
  }
  if (standsIn && !fillsAlike(declared[key], baseline[key])) {
    setOwn(baseline, key, structuredClone(declared[key]));
    standsIn = false;
  }
  return { differs: !isDeepStrictEqual(baseline[key], read[key]), standsIn };
}

const UNPAIRED = Symbol('unpaired');

type Bag = Record<string, unknown>;

/** A read that holds another shape there does not lack the value. */
function shapeDiffersAbove(read: Bag, segments: readonly string[]): boolean {
  let at: unknown = read;
  for (const segment of segments) {
    if (at === undefined) return false;
    if (!isPlainRecord(at)) return true;
    at = hasOwnKey(at, segment) ? at[segment] : undefined;
  }
  return false;
}

const intrinsicPaths = new WeakMap<object, readonly string[]>();

function intrinsicPathsOf(value: unknown): readonly string[] {
  if (typeof value !== 'object' || value === null) return [];
  let paths = intrinsicPaths.get(value);
  if (paths === undefined) {
    paths = collectUnresolvedIntrinsicObjectPaths({ value }, new Set(['value']));
    intrinsicPaths.set(value, paths);
  }
  return paths;
}

const holdsIntrinsic = (value: unknown): boolean => intrinsicPathsOf(value).length > 0;

export const isIntrinsic = (value: unknown): boolean => intrinsicPathsOf(value)[0] === 'value';

/** A WAF rule has a `Statement` too, without an `Effect`. */
function isPolicyDocument(value: unknown): boolean {
  if (!isPlainRecord(value) || !hasOwnKey(value, 'Statement')) return false;
  return [value['Statement']].flat().some((item) => isPlainRecord(item) && 'Effect' in item);
}

/** By shape, as an unmeasured or nested policy key is no less a grant. */
function holdsPolicyDocument(value: unknown): boolean {
  if (typeof value === 'string') {
    return /^\s*[[{]/.test(value) && value.includes('"Statement"') && value.includes('"Effect"');
  }
  if (Array.isArray(value)) return value.some(holdsPolicyDocument);
  if (!isPlainRecord(value)) return false;
  return isPolicyDocument(value) || Object.values(value).some(holdsPolicyDocument);
}

const unwrapped = (value: unknown): unknown =>
  Array.isArray(value) && value.length === 1 ? value[0] : value;

const jsonOf = (value: unknown): string => JSON.stringify(value) ?? '';

const spellsWildcard = (value: unknown): boolean => jsonOf(value).includes('*');

function formWithoutIntrinsics(value: unknown): unknown {
  if (isIntrinsic(value)) return { intrinsic: spellsWildcard(value) };
  if (Array.isArray(value)) return value.map(formWithoutIntrinsics);
  if (!isPlainRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, member]) => [key, formWithoutIntrinsics(member)])
  );
}

/** Items alike apart from their references were paired in an arbitrary order, so they share a slot. */
interface Slot {
  readonly references: string[];
  readonly values: string[];
}

function collectSlots(
  expected: unknown,
  filled: unknown,
  path = '',
  slots = new Map<string, Slot>()
): Map<string, Slot> {
  if (!holdsIntrinsic(expected)) return slots;
  if (isIntrinsic(expected)) {
    const slot = slots.get(path) ?? { references: [], values: [] };
    slot.references.push(jsonOf(expected));
    slot.values.push(jsonOf(unwrapped(filled)));
    slots.set(path, slot);
  } else if (Array.isArray(expected)) {
    const items: readonly unknown[] = Array.isArray(filled) ? filled : [filled];
    expected.forEach((item, i) => {
      if (!holdsIntrinsic(item)) return;
      collectSlots(item, items[i], `${path}[${jsonOf(formWithoutIntrinsics(item))}]`, slots);
    });
  } else if (isPlainRecord(expected)) {
    const live: unknown = Array.isArray(filled) ? filled[0] : filled;
    for (const [key, value] of Object.entries(expected)) {
      collectSlots(value, isPlainRecord(live) ? live[key] : undefined, `${path}.${key}`, slots);
    }
  }
  return slots;
}

function countsOf(texts: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1);
  return counts;
}

/** One reference has one value, so where no value can be its own everywhere, AWS changed one. */
function fillsAlike(expected: unknown, filled: unknown): boolean {
  const possible = new Map<string, ReadonlySet<string>>();
  const valuesOf = new Map<string, string>();
  for (const { references, values } of collectSlots(expected, filled).values()) {
    const id = jsonOf(references.sort());
    const text = jsonOf(values.sort());
    if ((valuesOf.get(id) ?? text) !== text) return false;
    valuesOf.set(id, text);
    const held = countsOf(values);
    for (const [reference, uses] of countsOf(references)) {
      const before = possible.get(reference);
      const fits = [...(before ?? held.keys())].filter((value) => (held.get(value) ?? 0) >= uses);
      if (fits.length === 0) return false;
      possible.set(reference, new Set(fits));
    }
  }
  return true;
}

/** `path` of a policy key: there a member only AWS holds is a change made outside cdkd. */
interface PolicyPath {
  readonly path: string;
  readonly keys: readonly string[];
}

const isAdded = (expected: Bag, live: Bag, key: string, { path, keys }: PolicyPath): boolean =>
  !hasOwnKey(expected, key) && !isOmittedVersionDefault(`${path}.${key}`, live[key], keys);

const policyMember = (at: PolicyPath | undefined, key: string): PolicyPath | undefined =>
  at && { ...at, path: `${at.path}.${key}` };

/** The `Arn` attribute of a log group ends in a wildcard. */
const LOG_GROUP_ARN = /^arn:[^:*?]+:logs:[^:*?]+:\d+:log-group:[^:*?]+:\*$/;

const UNKNOWN_VALUE = new Set([
  'Ref',
  'Fn::GetAtt',
  'Fn::ImportValue',
  'Fn::GetStackOutput',
  'Fn::GetAZs',
]);

/**
 * Nothing in the intrinsic says what its value can be. One that spells values itself (`Fn::If`,
 * `Fn::FindInMap`) stays as declared, so drift reports it.
 */
function isUnknownValue(value: unknown): boolean {
  if (!isPlainRecord(value) || value['Ref'] === 'AWS::NoValue') return false;
  const [name = '', args] = Object.entries(value)[0] ?? [];
  if (name !== 'Fn::Select') return UNKNOWN_VALUE.has(name);
  const source: unknown = Array.isArray(args) ? args[1] : undefined;
  const split = isPlainRecord(source) ? source['Fn::Split'] : undefined;
  return isUnknownValue(Array.isArray(split) ? split[1] : source);
}

/** The literal text an intrinsic spells, split where its value is unknown. */
function textPiecesOf(value: unknown): readonly string[] | undefined {
  if (typeof value !== 'object' || value === null) return [String(value)];
  if (isUnknownValue(value)) return ['', ''];
  const [name, args] = Object.entries(value)[0] ?? [];
  if (name === 'Fn::Sub') {
    const [text, variables] = (Array.isArray(args) ? args : [args]) as unknown[];
    if (typeof text !== 'string') return undefined;
    const parts = text.split(/\$\{([^!}][^}]*)\}/).map((part, i) => {
      if (i % 2 === 0) return part.replaceAll('${!', '${');
      const known = isPlainRecord(variables) && hasOwnKey(variables, part);
      return known ? variables[part] : { Ref: part };
    });
    return joinedPieces('', parts);
  }
  if (name !== 'Fn::Join' || !Array.isArray(args)) return undefined;
  const [delimiter, parts] = args as unknown[];
  if (typeof delimiter !== 'string' || !Array.isArray(parts)) return undefined;
  return joinedPieces(delimiter, parts);
}

function joinedPieces(delimiter: string, parts: readonly unknown[]): readonly string[] | undefined {
  const out = [''];
  for (const [i, part] of parts.entries()) {
    const pieces = textPiecesOf(part);
    if (pieces === undefined) return undefined;
    const [first = '', ...rest] = pieces;
    out[out.length - 1] += (i === 0 ? '' : delimiter) + first;
    out.push(...rest);
  }
  return out;
}

function spells(
  pieces: readonly string[],
  live: string,
  fitsUnknown: (text: string) => boolean
): boolean {
  const first = pieces[0]!;
  if (pieces.length === 1) return live === first;
  const last = pieces.at(-1)!;
  if (live.length < first.length + last.length) return false;
  if (!live.startsWith(first) || !live.endsWith(last)) return false;
  let rest = live.slice(first.length, live.length - last.length);
  for (const piece of pieces.slice(1, -1)) {
    const at = rest.indexOf(piece);
    if (at < 0 || !fitsUnknown(rest.slice(0, at))) return false;
    rest = rest.slice(at + piece.length);
  }
  return fitsUnknown(rest);
}

/** In a policy, a wildcard the intrinsic does not spell is a widened grant, not its value. */
const holdsNoWildcard = (text: string): boolean => !/[*?]/.test(text) || LOG_GROUP_ARN.test(text);

function standsForOne(live: unknown, policy: PolicyPath | undefined, intrinsic: unknown): boolean {
  if (Array.isArray(live) || isPlainRecord(live)) {
    if (policy === undefined) return isUnknownValue(intrinsic) && !holdsPolicyDocument(live);
    const members: unknown[] = Object.values(live);
    return members.length === 1 && standsForOne(members[0], policy, intrinsic);
  }
  if (policy === undefined && holdsPolicyDocument(live)) return false;
  const pieces = textPiecesOf(intrinsic);
  if (pieces === undefined) return false;
  return spells(pieces, String(live), policy ? holdsNoWildcard : () => true);
}

function policyFits(expected: unknown, live: unknown, { path, keys }: PolicyPath): boolean {
  const form = (value: unknown): unknown => {
    const folded = canonicalPolicyFoldForm(path, value, keys);
    return folded === NOT_A_POLICY_PATH ? value : folded;
  };
  return foldedEqual(form(expected), form(live));
}

function foldedEqual(a: unknown, b: unknown): boolean {
  if (typeof a === 'string' && typeof b === 'string') return policyFoldLeafEqual(a, b);
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => foldedEqual(item, b[i]));
  }
  if (!isPlainRecord(a) || !isPlainRecord(b)) return isDeepStrictEqual(a, b);
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => hasOwnKey(b, key) && foldedEqual(a[key], b[key]))
  );
}

/**
 * AWS's value where `expected` fits it, any value fitting an intrinsic; else `UNPAIRED`. The result
 * shares members with `live`.
 */
function filledFromRead(expected: unknown, live: unknown, within?: PolicyPath): unknown {
  const policy =
    within ??
    (isPolicyDocument(expected) || (isPlainRecord(expected) && isPolicyDocument(live))
      ? { path: 'Policy', keys: ['Policy'] }
      : undefined);
  if (live === undefined) return UNPAIRED;
  if (expected === live) return live;
  if (isIntrinsic(expected)) return standsForOne(live, policy, expected) ? live : UNPAIRED;
  // The policy folds know the members of a document, not a whole one.
  const isDocumentHolder = policy
    ? isPlainRecord(expected) && policy.keys.includes(policy.path)
    : typeof expected !== 'string' && holdsPolicyDocument(expected);
  if (!holdsIntrinsic(expected) && !isDocumentHolder) {
    const fits =
      policy === undefined
        ? isDeepStrictEqual(expectedOverLive(expected, live), live)
        : policyFits(expected, live, policy);
    return fits ? live : UNPAIRED;
  }
  if (Array.isArray(expected)) {
    if (Array.isArray(live)) return filledList(expected, live as unknown[], policy);
    // A policy service returns a one-element list as its element.
    return policy !== undefined && expected.length === 1
      ? filledFromRead(expected[0], live, policy)
      : UNPAIRED;
  }
  if (policy && isPlainRecord(expected) && Array.isArray(live) && live.length === 1) {
    const filled = filledFromRead(expected, live[0], policy);
    return filled === UNPAIRED ? UNPAIRED : [filled];
  }
  if (!isPlainRecord(expected) || !isPlainRecord(live)) return UNPAIRED;
  if (policy && Object.keys(live).some((key) => isAdded(expected, live, key, policy))) {
    return UNPAIRED;
  }
  const out = { ...live };
  for (const [key, value] of Object.entries(expected)) {
    const filled = filledFromRead(
      value,
      hasOwnKey(live, key) ? live[key] : undefined,
      policyMember(policy, key)
    );
    if (filled === UNPAIRED) return UNPAIRED;
    setOwn(out, key, filled);
  }
  return out;
}

/** In declared order. A literal item AWS lacks stays as declared, so drift reports it. */
function filledList(
  expected: readonly unknown[],
  live: readonly unknown[],
  policy: PolicyPath | undefined
): unknown {
  const out = [...expected];
  const rest = new Set(live.keys());
  const partial: number[] = [];
  expected.forEach((item, index) => {
    if (holdsIntrinsic(item)) return void partial.push(index);
    const open = [...rest];
    const at =
      open.find((i) => isDeepStrictEqual(live[i], item)) ??
      open.find((i) => filledFromRead(item, live[i], policy) !== UNPAIRED);
    if (at === undefined) return;
    out[index] = live[at];
    rest.delete(at);
  });
  const fills = new Map(
    partial.map((index) => {
      const byItem = new Map<number, unknown>();
      for (const at of rest) {
        const filled = filledFromRead(expected[index], live[at], policy);
        if (filled !== UNPAIRED) byItem.set(at, filled);
      }
      return [index, byItem];
    })
  );
  while (fills.size > 0) {
    // As many items as AWS's they all fit: cdkd cannot tell these apart, so any order holds.
    const groups = new Map<string, number[]>();
    for (const [index, byItem] of fills) {
      const id = [...byItem.keys()].join();
      groups.set(id, [...(groups.get(id) ?? []), index]);
    }
    const settled = [...groups.values()].filter(
      (indexes) => fills.get(indexes[0]!)!.size === indexes.length
    );
    if (settled.length === 0) return UNPAIRED;
    for (const indexes of settled) {
      const items = [...fills.get(indexes[0]!)!.keys()];
      if (items.length !== indexes.length) return UNPAIRED;
      indexes.forEach((index, i) => (out[index] = fills.get(index)!.get(items[i]!)));
      indexes.forEach((index) => fills.delete(index));
      for (const at of items) {
        rest.delete(at);
        for (const byItem of fills.values()) byItem.delete(at);
      }
    }
  }
  return out;
}

function readsKeyWhenSet(
  provider: ResourceProvider,
  record: ResourceState,
  key: string,
  read: Record<string, unknown>
): boolean {
  // A Cloud Control model may never return a key it was sent, so it is no evidence here.
  if (record.provisionedBy === 'cc-api') return false;
  return readbackKeysOf(provider, record.resourceType, read)?.includes(key) === true;
}

export function groupByKey(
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

function withOwnTagsOnly(
  read: Record<string, unknown>,
  declared: Record<string, unknown>
): Record<string, unknown> {
  const [live, sent] = [read[TAGS], declared[TAGS]];
  const keys = Array.isArray(sent)
    ? (sent as unknown[]).map((tag) => (isPlainRecord(tag) ? tag['Key'] : undefined))
    : isPlainRecord(sent) && !isIntrinsic(sent)
      ? Object.keys(sent)
      : undefined;
  // A key only a deploy knows can be any of AWS's.
  if (!Array.isArray(live) || keys?.every((key) => typeof key === 'string') !== true) return read;
  const own = new Set<unknown>(keys);
  const isOwn = (tag: unknown): boolean => {
    const key = isPlainRecord(tag) ? tag['Key'] : undefined;
    return typeof key !== 'string' || own.has(key) || isServiceManagedTagKey(key);
  };
  return { ...read, [TAGS]: live.filter(isOwn) };
}

export function seedKey(
  baseline: Record<string, unknown>,
  live: Record<string, unknown>,
  declared: Record<string, unknown>,
  key: string,
  changes: readonly PropertyDrift[],
  resourceType: string
): 'wrote' | 'same' | 'tags-shape' {
  if (key === TAGS) {
    const held = hasOwnKey(live, TAGS) ? live[TAGS] : undefined;
    if (isIntrinsic(declared[TAGS])) {
      if (held !== undefined && tagMap(held) === undefined) return 'tags-shape';
      if (isUnknownValue(declared[TAGS])) return 'same';
      setOwn(baseline, TAGS, declared[TAGS]);
      return 'wrote';
    }
    const tags = expectedTagsOverLive(knownTagsOf(declared[TAGS], tagMap(held)), held);
    if (tags === undefined) return 'tags-shape';
    if (isDeepStrictEqual(tags, held) && isDeepStrictEqual(tags, baseline[TAGS])) return 'same';
    setOwn(baseline, TAGS, tags);
    return 'wrote';
  }
  let wrote = false;
  const verbatim = verbatimEchoDriftKeys(resourceType);
  for (const change of changes) {
    wrote = seedAt(baseline, live, declared, change.path, key, verbatim) || wrote;
  }
  return wrote ? 'wrote' : 'same';
}

export function compare(
  args: ExpectedBaselineArgs & { provider: ResourceProvider },
  baseline: Record<string, unknown>,
  againstTemplate: boolean,
  aws: Record<string, unknown> = args.read
): Promise<PropertyDrift[]> {
  const { record, logicalId, provider } = args;
  const cloudControl = record.provisionedBy === 'cc-api';
  return withoutDriftLookups(() =>
    computeDriftChanges({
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

export function keysNeverSeeded(record: ResourceState, read: Record<string, unknown>): Set<string> {
  const out = new Set<string>([
    ...unsettledPropertiesOf(record),
    ...acceptedCreateOnlyDropsOf(record),
  ]);
  const omitted = Array.isArray(record.ccReadModelOmittedKeys) ? record.ccReadModelOmittedKeys : [];
  for (const key of omitted) if (typeof key === 'string' && !hasOwnKey(read, key)) out.add(key);
  return out;
}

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
    ...(Array.isArray(resource.observedMaskedLeaves) ? resource.observedMaskedLeaves : []).filter(
      (leaf) => !isMemberLacking(observed, leaf)
    ),
  ];
  if (coordinates.some((c) => Array.isArray(c) && c[0] === key)) return true;
  const inputs = resource.maskedPropertyInputFingerprints;
  return inputs !== null && typeof inputs === 'object' && hasOwnKey(inputs, key);
}

/** The comparator's list indexes are of its sorted copy, not the read: write the first list whole. */
function seedAt(
  baseline: Record<string, unknown>,
  live: Record<string, unknown>,
  declared: Record<string, unknown>,
  path: string,
  key: string,
  verbatim: readonly string[]
): boolean {
  const whole = verbatim.includes(key)
    ? key
    : verbatim.find((at) => path === at || path.startsWith(`${at}.`));
  const at = whole?.split('.');
  if (whole !== undefined && at !== undefined && valueAt(declared, at) !== undefined) {
    const document = structuredClone(valueAt(declared, at));
    const held = valueAt(live, at);
    for (const name of verbatim) {
      if (name !== whole && !name.startsWith(`${whole}.`)) continue;
      const below = name.split('.').slice(at.length);
      withServiceVersion(valueAt(document, below), valueAt(held, below));
    }
    if (isDeepStrictEqual(document, held)) return false;
    if (setLeaf(baseline, at, document)) return true;
  }
  const segments = objectPathIn(path, declared) ?? [key];
  if (segments[0] !== key) return writeMerged(baseline, live, declared, [key]);
  return writeMerged(baseline, live, declared, segments);
}

/** A service adds `Version` to a document submitted without one; that is not drift. */
function withServiceVersion(document: unknown, held: unknown): void {
  if (!isPlainRecord(document) || !isPlainRecord(held) || hasOwnKey(document, 'Version')) return;
  if (held['Version'] === OMITTED_POLICY_VERSION) setOwn(document, 'Version', held['Version']);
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
  setOwn(baseline, segments[0]!, expectedOverLive(declared[segments[0]!], live[segments[0]!]));
  return true;
}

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

function inAwsType(expected: unknown, aws: unknown): unknown {
  if (typeof expected === 'string') {
    if (typeof aws === 'number' && expected.trim() !== '' && Number.isFinite(Number(expected))) {
      return Number(expected);
    }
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

export function setOwn(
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

/** Without the tags whose value only AWS knows. One AWS lacks was removed outside cdkd. */
function knownTagsOf(declared: unknown, held: ReadonlyMap<string, unknown> | undefined): unknown {
  const entries: [unknown, unknown][] = Array.isArray(declared)
    ? declared.flatMap((tag): [unknown, unknown][] =>
        isPlainRecord(tag) && !isIntrinsic(tag) ? [[tag['Key'], tag['Value']]] : []
      )
    : Object.entries(isPlainRecord(declared) ? declared : {});
  const read = entries.filter(
    (entry): entry is [string, unknown] =>
      typeof entry[0] === 'string' &&
      holdsIntrinsic(entry[1]) &&
      held?.has(entry[0]) === true &&
      standsForOne(held.get(entry[0]), undefined, entry[1])
  );
  const alike = fillsAlike(
    read.map(([Key, Value]) => ({ Key, Value })),
    read.map(([Key]) => ({ Key, Value: held?.get(Key) }))
  );
  const unknown = new Set(alike ? read.map(([key]) => key) : []);
  const isKnown = (key: unknown): boolean => typeof key === 'string' && !unknown.has(key);
  if (Array.isArray(declared)) {
    return declared.filter((tag) =>
      isPlainRecord(tag) && !isIntrinsic(tag) ? isKnown(tag['Key']) : !holdsIntrinsic(tag)
    );
  }
  if (!isPlainRecord(declared)) return declared;
  return Object.fromEntries(Object.entries(declared).filter(([key]) => isKnown(key)));
}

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
  const entryOf = (tags: unknown, key: string): unknown =>
    (Array.isArray(tags) ? (tags as unknown[]) : []).find(
      (tag) => isPlainRecord(tag) && tag['Key'] === key
    ) ?? {};
  const resolvedOf = (tag: unknown): object =>
    Object.fromEntries(Object.entries(tag as object).filter(([, value]) => !holdsIntrinsic(value)));
  return [...merged].map(([Key, Value]) => ({
    ...(expectedOverLive(resolvedOf(entryOf(declared, Key)), entryOf(live, Key)) as object),
    Key,
    Value,
  }));
}
