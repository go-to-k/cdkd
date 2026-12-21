import {
  mentionsMaskedIdSegment,
  valueMentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import { accountKey } from '../policy-document-content.js';
import type { JsonPatchGenerator, JsonPatchOp } from '../json-patch-generator.js';
import type { UpdateContext } from '../../types/resource/contexts.js';
/**
 * Cloud Control can answer an update with SUCCESS while the live value stays
 * what it was (go-to-k/cdkd#7099). Measured in us-east-1 on 2026-11-27:
 * an `AWS::EC2::NetworkInterface` `PrivateIpAddresses` change adding a
 * secondary address, and an `AWS::EKS::Cluster`
 * `KubernetesNetworkConfig.ElasticLoadBalancing` toggle sent on its own. Both
 * reported SUCCESS, and the read model still held the old value. cdkd then
 * recorded the new value, so the deploy said success over a resource that
 * never changed.
 *
 * Each named path is a warning that keeps the previous value in the record, or,
 * for a whole top-level key in {@link FAILS_ON_UNAPPLIED}, a failed update. This names the
 * top-level keys whose update did not apply, or, when only some members of an
 * object applied, the members that did not (go-to-k/cdkd#7504), judged
 * conservatively so an update that did apply can never be named:
 *
 *  - the key changed (previous and desired differ after normalization),
 *    and both sides declare it: a removal is left out, since some removals
 *    are kept by design, as CloudFormation keeps them;
 *  - the read model returns the key;
 *  - the key is not write-only, and neither side holds a secret reference or
 *    a mask (the read model never shows the sent value for those);
 *  - the live value equals the PREVIOUS value, and differs from the desired
 *    one, after normalization.
 *
 * Normalization is deliberately loose, so a value AWS only re-spells is
 * never named (a missed no-op costs a warning nobody sees; a false one
 * re-sends the change on every deploy, and fails it for an allow-listed
 * pair). Object keys are sorted and null members dropped; every array is
 * compared as a multiset, so a reorder is no change (an interface's
 * secondary addresses compare as a set) and a one-element list as its element,
 * so `[[a, b]]` is `[a, b]` too (go-to-k/cdkd#7311); a string holding JSON
 * compares as the parsed value, an account's root ARN as its bare id
 * (go-to-k/cdkd#7311), a numeric string or number as its `Number` form
 * (`"1.0"` is `1`), and any other scalar case-insensitively. Each side is
 * also cut to the object members both the desired side and the read model
 * hold (for a list, the members every element holds), so a member the
 * template adds that AWS never returns (a default the read model omits) is no
 * change either.
 */
/** The stable, greppable prefix of every report this module drives. */
export const CC_SILENT_NOOP_TAG = '[cc-silent-noop]';

/**
 * The (type, top-level property) pairs a LIVE probe measured silently not
 * applying (go-to-k/cdkd#7099). Only these fail the resource; anything else
 * the detector names is a warning, since a handler that applies after
 * reporting success (eventual consistency) would otherwise break a deploy.
 * A pair joins only after its own live probe.
 */
const FAILS_ON_UNAPPLIED: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['AWS::EC2::NetworkInterface', new Set(['PrivateIpAddresses'])],
  ['AWS::EKS::Cluster', new Set(['KubernetesNetworkConfig'])],
  // Measured in us-east-1 (go-to-k/cdkd#7083): SUCCESS, and the live session
  // kept its old interface (EC2's ModifyTrafficMirrorSession has no member
  // for it), while CloudFormation updates it in place.
  ['AWS::EC2::TrafficMirrorSession', new Set(['NetworkInterfaceId'])],
]);

export function failsOnUnappliedUpdate(resourceType: string, key: string): boolean {
  return FAILS_ON_UNAPPLIED.get(resourceType)?.has(key) ?? false;
}

/**
 * A property path the detector names: the top-level key first, then the
 * object members under it. A member is named on its own only when its
 * top-level key as a whole was not (go-to-k/cdkd#7504: an applied sibling
 * member makes the whole object match neither side).
 */
export type UnappliedPath = readonly string[];

/** `SamplingRule.RuleName`, for a report line. */
export function formatUnappliedPath(path: UnappliedPath): string {
  return path.join('.');
}

export function unappliedUpdatePaths(input: {
  previous: Readonly<Record<string, unknown>>;
  desired: Readonly<Record<string, unknown>>;
  live: Readonly<Record<string, unknown>> | undefined;
  writeOnly: ReadonlySet<string>;
}): UnappliedPath[] {
  const { previous, desired, live, writeOnly } = input;
  if (live === undefined) return [];
  const out: UnappliedPath[] = [];
  for (const key of Object.keys(desired)) {
    if (writeOnly.has(key)) continue;
    collectUnapplied([key], previous[key], desired[key], live[key], out);
  }
  return out.sort((x, y) => (formatUnappliedPath(x) < formatUnappliedPath(y) ? -1 : 1));
}

function collectUnapplied(
  path: UnappliedPath,
  before: unknown,
  after: unknown,
  now: unknown,
  out: UnappliedPath[]
): void {
  if (before === undefined || after === undefined || now === undefined) return;
  if (holdsStandIn(before) || holdsStandIn(after)) return;
  if (normalized(before) === normalized(after)) return;
  // Compare in the space the desired side declares AND the read model
  // returns: a read model also returns members the template never declares
  // (an EKS cluster's defaulted `ServiceIpv4Cidr`), a nested member the
  // template REMOVED may be kept by AWS by design, as a top-level removal
  // is, and a member the read model omits cannot be judged at all.
  const p = normalized(cut(before, after, now));
  const a = normalized(cut(after, after, now));
  if (p === a) return;
  const n = normalized(cut(now, after, now));
  if (n === p) {
    out.push(path);
    return;
  }
  // The value as a whole matches neither side: some members applied. Judge
  // each object member by the same rules, so one left at its previous value
  // is still named (go-to-k/cdkd#7504). Lists are not descended into: their
  // elements have no stable address once AWS reorders them.
  if (!isObject(before) || !isObject(after) || !isObject(now)) return;
  for (const member of Object.keys(after)) {
    collectUnapplied([...path, member], before[member], after[member], now[member], out);
  }
}

/**
 * `properties` with the PREVIOUS value put back at each named path, copying
 * only the objects on the way, so the record holds what AWS holds and the
 * next diff plans the change again. An unsettled name the engine replaced by
 * AWS's read takes the record's own value instead ({@link recordedPreviousOf},
 * go-to-k/cdkd#8724). The paths come from the cleaned bags the
 * detector compared; the cleaning (null stripping, JSON stringifying, the
 * secret-name substitution) never changes an object the detector descended
 * into, so each path addresses the same member here.
 */
export function withPreviousAtPaths(
  properties: Readonly<Record<string, unknown>>,
  previousSide: Readonly<Record<string, unknown>>,
  paths: readonly UnappliedPath[],
  context?: Pick<UpdateContext, 'unsettledRecordedValues'>
): Record<string, unknown> {
  const previous = recordedPreviousOf(previousSide, context);
  const out: Record<string, unknown> = { ...properties };
  for (const path of paths) {
    let target: Plain = out;
    let source: unknown = previous;
    for (const [index, segment] of path.entries()) {
      source = isObject(source) ? source[segment] : undefined;
      if (index === path.length - 1) {
        target[segment] = source;
        break;
      }
      const next = target[segment];
      if (!isObject(next)) break;
      const copy: Plain = { ...next };
      target[segment] = copy;
      target = copy;
    }
  }
  return out;
}

/**
 * go-to-k/cdkd#8724: the previous bag a record writer puts back at a path the
 * update left unapplied ({@link withPreviousAtPaths}, {@link keepStepUnapplied}),
 * with each unsettled name the engine replaced by AWS's read
 * (`settleUnsettledPrevious`) restored to the record's own value
 * (`UpdateContext.unsettledRecordedValues`). Otherwise the record would keep
 * the read, members AWS filled in included, and the next re-send would remove
 * them as members the template dropped. `previous` itself when none applies.
 */
export function recordedPreviousOf(
  previous: Readonly<Record<string, unknown>>,
  context: Pick<UpdateContext, 'unsettledRecordedValues'> | undefined
): Readonly<Record<string, unknown>> {
  const recorded = context?.unsettledRecordedValues;
  if (recorded === undefined || Object.keys(recorded).length === 0) return previous;
  return { ...previous, ...recorded };
}

/**
 * go-to-k/cdkd#8180: the record keeps the PREVIOUS value at each path a
 * post-update step (`runUpdateSteps`) left as AWS holds it, so the next deploy
 * plans the change again. Never marked unsettled: these keys are absent from
 * the read model, so #8098's read-back confirmation could never see them held.
 */
export function keepStepUnapplied(
  result: { effectiveProperties?: Record<string, unknown> | undefined },
  properties: Readonly<Record<string, unknown>>,
  previous: Readonly<Record<string, unknown>>,
  paths: readonly UnappliedPath[],
  context?: Pick<UpdateContext, 'unsettledRecordedValues'>
): void {
  if (paths.length === 0) return;
  result.effectiveProperties = withPreviousAtPaths(
    result.effectiveProperties ?? properties,
    previous,
    paths,
    context
  );
}

/**
 * go-to-k/cdkd#8098: the top-level names of the detector's paths, for the
 * update result's `leftUnsettled`. A member path names its top-level key: the
 * record holds names only, and a later re-send of the key's declared leaves
 * carries the member.
 */
export function unappliedTopLevelNames(paths: readonly UnappliedPath[]): string[] {
  return [...new Set(paths.map((path) => path[0]!))].sort();
}

/**
 * go-to-k/cdkd#8098: the update's patch generator, with each unsettled name
 * the `desired` side declares sent whatever the previous side holds. The
 * previous side cannot tell what AWS will hold: the record kept the value
 * before a send whose read-back lagged (go-to-k/cdkd#7099), and the engine's
 * live read (`settleUnsettledPrevious`) can lag the same way, which made a
 * rollback revert of such a key send nothing while the forward value landed
 * after it. The previous bag itself is left as it is, so every later reader of
 * it (the #7099 detector, the nested carry, an interface's secondary
 * addresses) still compares against it. A name `desired` omits gets no op, so
 * a removal stays the generator's `remove`.
 *
 * go-to-k/cdkd#8716: a name the generator wrote as a whole `add` only
 * because the previous side (the engine's live read) holds members beside the
 * declared ones, every declared one showing, is sent as its declared leaves
 * ({@link declaredLeafOps}) in place of that `add`, a no-op write over the
 * value AWS holds. A name no op writes is appended whole: its previous side
 * shows no member beside the declared ones, and a read that lagged a forward
 * write may not hold the objects a leaf `add` needs (`noSuchPath`). Any other
 * change keeps the generator's op.
 *
 * go-to-k/cdkd#8724: the live read cannot tell a nested member the template
 * dropped from one AWS filled in, but the record can: it holds what the
 * template declared (`unsettledRecordedValues`). The leaves go with a
 * `remove` of each member the record declares, `desired` omits and the read
 * holds ({@link droppedMemberRemovals}). A name the record's value cannot
 * speak for (no value handed, or one copied from an AWS read) removes none.
 */
export function resender(
  generator: Pick<JsonPatchGenerator, 'generatePatch'>,
  desired: Readonly<Record<string, unknown>>,
  unsettled:
    | Pick<
        UpdateContext,
        'unsettledProperties' | 'unsettledRecordedValues' | 'unsettledForwardValues'
      >
    | undefined,
  /** Keys a service step re-sends whole (#8798: Omics tags, an empty map included). */
  whole?: ReadonlySet<string>
): (previous: Record<string, unknown>) => JsonPatchOp[] {
  const names = unsettled?.unsettledProperties;
  const recorded = unsettled?.unsettledRecordedValues;
  // go-to-k/cdkd#8726: a completed update's revert names the members by the
  // forward template's value, which the record may lack (keys only, below).
  const forward = unsettled?.unsettledForwardValues;
  return (previous) => {
    let patch = generator.generatePatch(previous, desired as Record<string, unknown>);
    for (const name of names ?? []) {
      const value = desired[name];
      if (value === undefined) continue;
      const path = pointerSegment(name);
      const own = patch.filter((op) => op.path === path || op.path.startsWith(`${path}/`));
      if (own.length === 0) {
        patch.push({ op: 'add', path, value });
      } else if (
        own.length === 1 &&
        own[0]!.op === 'add' &&
        own[0]!.path === path &&
        !whole?.has(name) &&
        isObject(value) &&
        isObject(previous[name]) &&
        !holdsStandIn(value) &&
        !holdsStandIn(previous[name]) &&
        showsDesired(value, previous[name])
      ) {
        const leaves = [
          ...droppedMemberRemovals(
            [name],
            forward !== undefined && Object.hasOwn(forward, name)
              ? forward[name]
              : recorded?.[name],
            value,
            previous[name]
          ),
          ...declaredLeafOps([name], value, previous[name]),
        ];
        patch = patch.flatMap((op) => (op === own[0] ? leaves : [op]));
      }
    }
    return patch;
  };
}

/**
 * go-to-k/cdkd#8716: an `add` for each leaf `value` declares under `path`,
 * never one carrying a whole object where `base` (what AWS holds there) is an
 * object too. Cloud Control applies a patch to the model it reads, so a
 * whole-object `add` drops every member AWS filled in beyond the declared
 * ones, and the handler reads that as a change: measured in us-east-1 on
 * 2026-12-20, an `AWS::OpenSearchService::Domain` refused
 * `add /EncryptionAtRestOptions {Enabled: true}` (its read model also holds
 * `KmsKeyId`) `NotUpdatable`, and a Cloud Control `AWS::DynamoDB::Table`'s
 * `RecoveryPeriodInDays` 10 went back to 35 under
 * `add /PointInTimeRecoverySpecification {PointInTimeRecoveryEnabled: true}`,
 * while `add /PointInTimeRecoverySpecification/PointInTimeRecoveryEnabled true`
 * kept it. CloudFormation's handler sees an unchanged block as no change.
 *
 * A leaf is a scalar or a list (a list's elements have no stable address once
 * AWS reorders them). An empty object declares no member, so it sends nothing.
 * Where `base` holds no object, the whole declared value is one `add`: an
 * `add` under an object the model lacks is refused `noSuchPath` (measured).
 */
export function declaredLeafOps(path: UnappliedPath, value: unknown, base: unknown): JsonPatchOp[] {
  if (!isObject(value) || !isObject(base)) {
    return [{ op: 'add', path: path.map(pointerSegment).join(''), value }];
  }
  return Object.keys(value)
    .filter((member) => value[member] !== undefined)
    .flatMap((member) => declaredLeafOps([...path, member], value[member], base[member]));
}

/**
 * go-to-k/cdkd#8724: a `remove` of each member under `path` the record's
 * value (`recorded`, what the template declared) holds, `value` (the
 * template's now) omits and `live` (what AWS holds) still holds, at the
 * shallowest such member, descending only where all three hold an object.
 * A member only AWS filled in is never in the record, so it stays. A list is
 * a leaf, as in {@link declaredLeafOps}: the template's list replaces it.
 */
export function droppedMemberRemovals(
  path: UnappliedPath,
  recorded: unknown,
  value: unknown,
  live: unknown
): JsonPatchOp[] {
  if (!isObject(recorded) || !isObject(value) || !isObject(live)) return [];
  return Object.keys(recorded).flatMap((member) => {
    if (recorded[member] === undefined || live[member] === undefined) return [];
    if (value[member] === undefined) {
      return [{ op: 'remove' as const, path: [...path, member].map(pointerSegment).join('') }];
    }
    return droppedMemberRemovals([...path, member], recorded[member], value[member], live[member]);
  });
}

/** `/name` with JSON Pointer escaping (RFC 6901). */
function pointerSegment(name: string): string {
  return `/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

/**
 * go-to-k/cdkd#8098: does the read model's `live` value show `desired`, under
 * the detector's normalization and cut to the members both declare? A value
 * the read model omits, or a stand-in on either side, cannot be judged and
 * counts as shown.
 */
export function showsDesired(desired: unknown, live: unknown): boolean {
  if (desired === undefined || live === undefined) return true;
  if (holdsStandIn(desired) || holdsStandIn(live)) return true;
  return normalized(cut(desired, desired, live)) === normalized(cut(live, desired, live));
}

/**
 * go-to-k/cdkd#8175: do `a` and `b` hold the same value under the detector's
 * normalization, uncut (every member counts)? Never true across a stand-in:
 * a secret reference or a mask on either side cannot be judged.
 */
export function sameUncutValue(a: unknown, b: unknown): boolean {
  if (holdsStandIn(a) || holdsStandIn(b)) return false;
  return normalized(a) === normalized(b);
}

/** A secret reference or a mask: the read model never shows what was sent. */
function holdsStandIn(value: unknown): boolean {
  return valueMentionsDynamicReference(value) || mentionsMaskedIdSegment(value);
}

type Plain = Record<string, unknown>;
const isObject = (v: unknown): v is Plain =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * `value` cut down to the object members BOTH `a` and `b` hold, recursively.
 * An array's elements are cut by the union of the members the other side's
 * elements hold, so a reordered list is cut the same way.
 */
function cut(value: unknown, a: unknown, b: unknown): unknown {
  const sa = elementShape(a);
  const sb = elementShape(b);
  if (Array.isArray(value)) return value.map((item) => cut(item, sa, sb));
  // A side holding the object as a one-element list (a policy `Statement`
  // the template declares as an object and the service returns as a list,
  // go-to-k/cdkd#7311) cuts it by that list's elements.
  if (!isObject(value) || !isObject(sa) || !isObject(sb)) return value;
  const out: Plain = {};
  for (const key of Object.keys(value)) {
    if (sa[key] === undefined || sb[key] === undefined) continue;
    out[key] = cut(value[key], sa[key], sb[key]);
  }
  return out;
}

/**
 * The members EVERY object element of `list` holds, recursively; `list`
 * itself when it is no array. An intersection, not a union: a read model may
 * omit a defaulted member on one element and return it on another, and a
 * member any element lacks cannot be judged on that element.
 */
function elementShape(list: unknown): unknown {
  if (!Array.isArray(list)) return list;
  return commonShape(list);
}

function commonShape(values: readonly unknown[]): unknown {
  const objects = values.filter(isObject);
  if (objects.length === 0) {
    const arrays = values.filter(Array.isArray);
    return arrays.length > 0 && arrays.length === values.length ? arrays.flat() : values[0];
  }
  const out: Plain = {};
  for (const key of Object.keys(objects[0]!)) {
    const members = objects.map((item) => item[key]);
    if (members.some((member) => member === undefined || member === null)) continue;
    out[key] = commonShape(members);
  }
  return out;
}

function normalized(value: unknown): string {
  return JSON.stringify(canonical(value));
}

const ACCOUNT_KEY_PREFIX = 'account:';
const NUMERIC = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

function canonical(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    // A one-element list is its element: services return a single value
    // the template spells bare as a list of one (a policy `Statement`
    // object, go-to-k/cdkd#7311), and the reverse.
    if (value.length === 1) return canonical(value[0]);
    return value
      .map(canonical)
      .map((item) => JSON.stringify(item))
      .sort()
      .map((item) => JSON.parse(item) as unknown);
  }
  if (typeof value === 'object') {
    const out: Plain = {};
    for (const key of Object.keys(value as Plain).sort()) {
      const member = (value as Plain)[key];
      if (member === null || member === undefined) continue;
      out[key] = canonical(member);
    }
    return out;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        return canonical(JSON.parse(text) as unknown);
      } catch {
        // Not JSON: compared as text below.
      }
    }
    // An account's root ARN is its bare id: Secrets Manager stores a
    // `Principal.AWS` the template spells as `"<id>"` as
    // `arn:aws:iam::<id>:root` (measured us-east-1, go-to-k/cdkd#7311).
    const account = accountKey(text);
    if (typeof account === 'string' && account.startsWith(ACCOUNT_KEY_PREFIX)) {
      return account.slice(ACCOUNT_KEY_PREFIX.length);
    }
    if (NUMERIC.test(text)) return String(Number(text));
    return text.toLowerCase();
  }
  if (typeof value === 'number' || typeof value === 'bigint') return String(Number(value));
  if (typeof value === 'boolean') return String(value);
  return null;
}
