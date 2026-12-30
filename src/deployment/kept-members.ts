import type { ResourceState } from '../types/state.js';
import { unsettledPropertiesOf } from '../state/unsettled-properties.js';
import { sameEntryOf } from './aws-filled-members.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from './secret-redaction/recorded-secrecy.js';

/** A value an update left as AWS held it, on purpose, though the template does not say so. */
export interface KeptMember {
  /**
   * From the property name down, in the template's spelling; a number indexes the sent list. It
   * names a member the template does not declare, or a list the template declares empty.
   */
  readonly path: readonly (string | number)[];
  /**
   * What the update sent for it; absent when it sent nothing, so any value is as it should be. Only
   * compare with this; never log or record it.
   */
  readonly value?: unknown;
  /** `path` names a list, and what was left are its entries whose identity the template lacks. */
  readonly entries?: true;
  /** `value` is as it should be, and so is the template's own. */
  readonly ifShown?: true;
}

/**
 * The bag a settle check compares with `read`: what the update left there, not only what the
 * template declares. A value the template declares is never replaced, other than an empty list the
 * provider says it ignored, so a value AWS did not apply still differs.
 */
export function withKeptMembers(
  desired: Record<string, unknown>,
  kept: readonly KeptMember[] | undefined,
  read: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  let out = desired;
  for (const member of kept ?? []) {
    const next = withMember(out, read, member, 0);
    if (next !== undefined) out = next as Record<string, unknown>;
  }
  return out;
}

/** A position a failed update set, with the value AWS held before it, or none where unknown. */
export interface FailedPosition extends KeptMember {
  readonly ifShown: true;
}

/**
 * The `positions` of `desired` one of `failed` names another value at than `baseline` shows, or
 * that `known` says an earlier one did.
 */
export function failedPositions(
  positions: readonly KeptMember[],
  args: {
    desired: Bag;
    baseline: Bag | undefined;
    failed: ReadonlyArray<Bag | undefined>;
    known: (property: string) => boolean;
  }
): FailedPosition[] {
  return positions.flatMap((member) => {
    const known = args.known(String(member.path[0]));
    const position: FailedPosition = {
      ...member,
      value: known ? undefined : valueAt(args.baseline, args.desired, member.path),
      ifShown: true,
    };
    const isSet = args.failed.some(
      (bag) =>
        holdsOther(bag, args.desired, position) ||
        unmatchedAt(bag, args.desired, position.path).some(
          (held) => !isSameContent(held, position.value)
        )
    );
    return known || isSet ? [position] : [];
  });
}

/** Whether `bag` has at the position what neither `desired` nor the value before says. */
export function holdsOther(bag: Bag | undefined, desired: Bag, position: FailedPosition): boolean {
  const held = valueAt(bag, desired, position.path);
  if (!position.entries) {
    return held !== undefined && !isEmptyList(held) && !isSameContent(held, position.value);
  }
  const own = valueAt(desired, desired, position.path);
  return (
    Array.isArray(held) &&
    (held as unknown[]).some(
      (entry) =>
        sameEntryOf(entry, held, own) === undefined &&
        !isSameContent(entry, sameEntryOf(entry, held, position.value))
    )
  );
}

/** `kept`, but at a `failed` position only the value AWS held before is as it should be. */
export function withoutFailedValues(
  kept: readonly KeptMember[] | undefined,
  failed: readonly FailedPosition[]
): KeptMember[] {
  const paths = new Set(failed.map(({ path }) => JSON.stringify(path)));
  return [
    ...(kept ?? []).filter(({ path }) => !paths.has(JSON.stringify(path))),
    ...failed.filter(({ value }) => value !== undefined),
  ];
}

type Bag = Readonly<Record<string, unknown>>;

/** Lists in any order, as AWS returns most of them in its own. */
const contentKey = (value: unknown): string =>
  typeof value !== 'object' || value === null
    ? String(value)
    : JSON.stringify(
        Array.isArray(value)
          ? value.map(contentKey).sort()
          : Object.entries(value)
              .map(([key, held]) => [key, contentKey(held)])
              .sort(([a], [b]) => (a! < b! ? -1 : 1))
      );

/** A mask or a reference in both says nothing about the values behind it. */
const isSameContent = (a: unknown, b: unknown): boolean =>
  b !== undefined &&
  contentKey(a) === contentKey(b) &&
  !mentionsMask(b) &&
  !valueMentionsDynamicReference(b);

/** What `bag` holds at `path`, a path into `desired`. */
function valueAt(bag: unknown, desired: unknown, path: KeptMember['path']): unknown {
  let node = bag;
  let own = desired;
  for (const step of path) {
    const next = childOf(own, step);
    node = Array.isArray(own) ? sameEntryOf(next, own, node) : childOf(node, step);
    own = next;
  }
  return node;
}

/**
 * The same where `bag` is written in another way than `desired`: below a list entry `desired` has no
 * match for (it can hold a reference), under a key in another case, and a list in another form.
 */
function unmatchedAt(
  bag: unknown,
  desired: unknown,
  path: KeptMember['path'],
  isUnmatched = false
): unknown[] {
  const [step, ...rest] = path;
  if (step === undefined) {
    return isUnmatched && bag !== undefined && !isEmptyList(bag) ? [bag] : [];
  }
  const next = childOf(desired, step);
  if (!Array.isArray(desired)) {
    if (bag !== undefined && !isPlainObject(bag)) return [bag];
    const held = childOf(bag, step);
    if (held !== undefined) return unmatchedAt(held, next, rest, isUnmatched);
    return unmatchedAt(otherSpelling(bag, step), next, rest, true);
  }
  if (!Array.isArray(bag)) return bag === undefined ? [] : [bag];
  const same = sameEntryOf(next, desired, bag);
  if (same !== undefined) return unmatchedAt(same, next, rest, isUnmatched);
  return (bag as unknown[])
    .filter((other) => sameEntryOf(other, bag, desired) === undefined)
    .flatMap((other) => unmatchedAt(other, next, rest, true));
}

/**
 * `kept` for the revert to `before`. A property unsettled there already may hold what an even earlier
 * failed update set, so a report about it counts only while AWS shows the saved baseline's value.
 */
export function keptForRevert(
  kept: readonly KeptMember[] | undefined,
  desired: Bag,
  before: ResourceState | undefined
): KeptMember[] {
  const unsettled = unsettledPropertiesOf(before);
  return (kept ?? []).map((member) => {
    if (!unsettled.has(String(member.path[0]))) return member;
    const value = valueAt(before?.observedProperties, desired, member.path);
    return { ...member, value, ifShown: true as const };
  });
}

const childOf = (node: unknown, step: string | number): unknown =>
  typeof node === 'object' && node !== null && Object.hasOwn(node, step)
    ? (node as Record<string | number, unknown>)[step]
    : undefined;

const isPlainObject = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function otherSpelling(bag: unknown, key: string | number): unknown {
  if (typeof bag !== 'object' || bag === null) return undefined;
  const wanted = String(key).toLowerCase();
  return Object.entries(bag).find(([name]) => name.toLowerCase() === wanted)?.[1];
}

function withMember(node: unknown, read: unknown, member: KeptMember, at: number): unknown {
  const step = member.path[at];
  if (typeof node !== 'object' || node === null || step === undefined) return undefined;
  const held = childOf(node, step);
  if (at === member.path.length - 1) {
    if (Array.isArray(node)) return undefined;
    if (member.entries) {
      const all = withOtherEntries(held, childOf(read, step), member);
      return all === undefined ? undefined : { ...node, [step]: all };
    }
    // No check compares a top-level property the template leaves out.
    if (held === undefined ? at === 0 : !isEmptyList(held)) return undefined;
    const shown = childOf(read, step);
    if (member.ifShown && !isSameContent(shown, member.value)) return undefined;
    const value = member.ifShown || !Object.hasOwn(member, 'value') ? shown : member.value;
    return value === undefined ? undefined : { ...node, [step]: value };
  }
  const list = Array.isArray(node) ? (node as unknown[]) : undefined;
  const shown =
    list === undefined
      ? childOf(read, step)
      : (sameEntryOf(held, list, read) ?? childOf(read, step));
  const next = withMember(held, shown, member, at + 1);
  if (next === undefined) return undefined;
  return list === undefined
    ? { ...node, [step]: next }
    : list.map((entry, i) => (i === step ? next : entry));
}

const isEmptyList = (value: unknown): boolean => Array.isArray(value) && value.length === 0;

/**
 * `list` in the order of `shown`, with the entries of `shown` it does not have. Where the member has
 * a value, those are its entries instead.
 */
function withOtherEntries(
  list: unknown,
  shown: unknown,
  member: KeptMember
): unknown[] | undefined {
  if (!Array.isArray(list) || !Array.isArray(shown)) return undefined;
  const own = list as unknown[];
  const found = new Set<unknown>();
  const all = (shown as unknown[]).flatMap((entry) => {
    const same = sameEntryOf(entry, shown, own);
    if (same !== undefined) found.add(same);
    const other = Object.hasOwn(member, 'value') ? sameEntryOf(entry, shown, member.value) : entry;
    return defined([same ?? other]);
  });
  return [...all, ...own.filter((entry) => !found.has(entry))];
}

const defined = (values: readonly unknown[]): unknown[] => values.filter((v) => v !== undefined);
