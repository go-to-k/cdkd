import { isDeepStrictEqual } from 'node:util';
import { comparedWithoutServiceAdded } from '../cc-service-added-entries.js';
import {
  mentionsMaskedIdSegment,
  valueMentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import { sentAsRead } from './kms-key-spelling.js';
import { withoutNeverApplied } from './never-applied-updates.js';
import { accountKey } from '../policy-document-content.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';
import type { JsonPatchGenerator, JsonPatchOp } from '../json-patch-generator.js';
import type { UpdateContext } from '../../types/resource/contexts.js';
export const CC_SILENT_NOOP_TAG = '[cc-silent-noop]';

/**
 * Add a pair only after a live probe: a handler that applies after reporting SUCCESS would
 * otherwise break deploys.
 */
const FAILS_ON_UNAPPLIED: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['AWS::EC2::NetworkInterface', new Set(['PrivateIpAddresses'])],
  ['AWS::EKS::Cluster', new Set(['KubernetesNetworkConfig'])],
  ['AWS::EC2::TrafficMirrorSession', new Set(['NetworkInterfaceId'])],
]);

export function failsOnUnappliedUpdate(resourceType: string, key: string): boolean {
  return FAILS_ON_UNAPPLIED.get(resourceType)?.has(key) ?? false;
}

export type UnappliedPath = readonly string[];

export function formatUnappliedPath(path: UnappliedPath): string {
  return path.join('.');
}

// Keep normalization loose: a false positive re-sends the change every deploy, and fails it for
// allow-listed pairs.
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
  const p = normalized(cut(before, after, now));
  const a = normalized(cut(after, after, now));
  if (p === a) return;
  const n = normalized(cut(now, after, now));
  if (n === p) {
    out.push(path);
    return;
  }
  // Lists are not descended into: elements have no stable address once AWS reorders them.
  if (!isObject(before) || !isObject(after) || !isObject(now)) return;
  for (const member of Object.keys(after)) {
    collectUnapplied([...path, member], before[member], after[member], now[member], out);
  }
}

/** Paths come from cleaned bags: cleaning must never alter an object the detector descends into. */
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
 * Restore unsettled names to the record's values, or the next re-send removes AWS-filled members
 * as template drops.
 */
export function recordedPreviousOf(
  previous: Readonly<Record<string, unknown>>,
  context: Pick<UpdateContext, 'unsettledRecordedValues'> | undefined
): Readonly<Record<string, unknown>> {
  const recorded = context?.unsettledRecordedValues;
  if (recorded === undefined || Object.keys(recorded).length === 0) return previous;
  return { ...previous, ...recorded };
}

/** Never mark these unsettled: the read model lacks them, so a read-back could never confirm them. */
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

export function unappliedTopLevelNames(paths: readonly UnappliedPath[]): string[] {
  return [...new Set(paths.map((path) => path[0]!))].sort();
}

/**
 * Send unsettled names even if the previous side matches: the record and the live read can both
 * lag what AWS will hold.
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
  whole?: Pick<ReadonlySet<string>, 'has'>,
  onRespelled?: (name: string) => void
): (previous: Record<string, unknown>) => JsonPatchOp[] {
  const names = unsettled?.unsettledProperties;
  const recorded = unsettled?.unsettledRecordedValues;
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
        if (mayHoldRespelledMember(value, previous[name])) onRespelled?.(name);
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
 * A whole-object `add` drops AWS-filled members (handlers see a change); an `add` under a missing
 * object fails `noSuchPath`.
 */
export function declaredLeafOps(path: UnappliedPath, value: unknown, base: unknown): JsonPatchOp[] {
  if (!isObject(value) || !isObject(base)) {
    return [{ op: 'add', path: path.map(pointerSegment).join(''), value }];
  }
  return Object.keys(value)
    .filter((member) => value[member] !== undefined)
    .flatMap((member) => declaredLeafOps([...path, member], value[member], base[member]));
}

/** Whether an object lacks a declared member and holds an undeclared one, as a respelled one does. */
export function mayHoldRespelledMember(value: unknown, base: unknown): boolean {
  if (!isObject(value) || !isObject(base)) return false;
  const lacks = Object.keys(value).some((m) => value[m] !== undefined && base[m] === undefined);
  const adds = Object.keys(base).some((m) => base[m] !== undefined && value[m] === undefined);
  return (
    (lacks && adds) || Object.keys(value).some((m) => mayHoldRespelledMember(value[m], base[m]))
  );
}

/** Exact, unlike `sameUncutValue`: a value under another name has no other evidence. */
function sameExactValue(a: unknown, b: unknown): boolean {
  if (holdsStandIn(a) || holdsStandIn(b)) return false;
  const text = (v: unknown): unknown => (typeof v === 'object' ? v : String(v));
  return isDeepStrictEqual(text(a), text(b));
}

/**
 * Whether AWS shows each declared member it lacks under another name. Every undeclared member named
 * after it must hold its value (one can be stale); without such a name, every undeclared member.
 */
export function holdsRespelledMembers(value: unknown, base: unknown): boolean {
  if (!isObject(value) || !isObject(base)) return true;
  const others = Object.keys(base).filter((m) => base[m] !== undefined && value[m] === undefined);
  return Object.keys(value).every((m) => {
    if (value[m] === undefined) return true;
    if (base[m] !== undefined) return holdsRespelledMembers(value[m], base[m]);
    const related = others.filter((other) => other.toLowerCase().includes(m.toLowerCase()));
    const under = related.length > 0 ? related : others;
    return under.length > 0 && under.every((other) => sameExactValue(value[m], base[other]));
  });
}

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

function pointerSegment(name: string): string {
  return `/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

export function showsDesired(desired: unknown, live: unknown): boolean {
  if (desired === undefined || live === undefined) return true;
  if (holdsStandIn(desired) || holdsStandIn(live)) return true;
  return normalized(cut(desired, desired, live)) === normalized(cut(live, desired, live));
}

export function sameUncutValue(a: unknown, b: unknown): boolean {
  if (holdsStandIn(a) || holdsStandIn(b)) return false;
  return normalized(a) === normalized(b);
}

/**
 * On a rollback, whether AWS shows what it showed for the restored value before the failed deploy.
 * Exact: another value can differ from it in letter case alone.
 */
export function showsRestored(
  name: string,
  live: Readonly<Record<string, unknown>> | undefined,
  context:
    | Pick<UpdateContext, 'replayingState' | 'restoredShownNames' | 'restoredObservedProperties'>
    | undefined
): boolean {
  if (context?.replayingState !== true || context.restoredShownNames?.has(name) !== true) {
    return false;
  }
  const restored = context.restoredObservedProperties?.[name];
  return (
    restored !== undefined &&
    !holdsStandIn(restored) &&
    !isRedactedRecordedValue(restored) &&
    isDeepStrictEqual(restored, live?.[name])
  );
}

export function holdsStandIn(value: unknown): boolean {
  return valueMentionsDynamicReference(value) || mentionsMaskedIdSegment(value);
}

type Plain = Record<string, unknown>;
const isObject = (v: unknown): v is Plain =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function cut(value: unknown, a: unknown, b: unknown): unknown {
  const sa = elementShape(a);
  const sb = elementShape(b);
  if (Array.isArray(value)) return value.map((item) => cut(item, sa, sb));
  if (!isObject(value) || !isObject(sa) || !isObject(sb)) return value;
  const out: Plain = {};
  for (const key of Object.keys(value)) {
    if (sa[key] === undefined || sb[key] === undefined) continue;
    out[key] = cut(value[key], sa[key], sb[key]);
  }
  return out;
}

/** Intersection, not union: a read model may omit a defaulted member on some elements. */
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
    // Services may return a bare template value as a one-element list, and the reverse.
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
    // Secrets Manager returns a bare account-id principal as `arn:aws:iam::<id>:root`.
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

/**
 * The same, comparing nothing the service added to a declared list by itself, and a KMS key as AWS
 * spells it.
 */
export function unappliedDeclaredPaths(
  resourceType: string,
  {
    update,
    ...args
  }: Parameters<typeof unappliedUpdatePaths>[0] & {
    physicalId?: string | undefined;
    update?: Omit<Parameters<typeof withoutNeverApplied>[3], 'context'> & {
      context: UpdateContext | undefined;
    };
  }
): ReturnType<typeof unappliedUpdatePaths> {
  const { physicalId, live } = args;
  const paths = unappliedUpdatePaths(
    comparedWithoutServiceAdded(resourceType, {
      ...args,
      previous: sentAsRead(resourceType, physicalId, args.previous, live),
      desired: sentAsRead(resourceType, physicalId, args.desired, live),
    })
  );
  if (update === undefined) return paths;
  const unshown = paths.filter((path) => !showsRestored(path[0]!, live, update.context));
  return withoutNeverApplied(resourceType, unshown, args, update);
}
