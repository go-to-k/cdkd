/**
 * A re-send of an unsettled property takes what AWS holds as its previous side, so a provider reads
 * each member only AWS filled in as one the template dropped, and resets it. This leaves out the
 * members nothing cdkd sent ever named.
 */
import {
  DROPPED_WHOLE,
  isUsableAttemptedName,
  UNSETTLED_ITEM_LENGTH_CAP,
  UNSETTLED_ITEMS_PER_PATH_CAP,
} from '../state/unsettled-properties.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from './secret-redaction/recorded-secrecy.js';
import { defineOwnKey } from '../utils/own-keys.js';
import { policyContentKey } from '../provisioning/policy-document-content.js';

type Bag = Readonly<Record<string, unknown>>;
const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const memberOf = (bag: unknown, key: string): unknown =>
  isBag(bag) && Object.hasOwn(bag, key) ? bag[key] : undefined;
const defined = (values: readonly unknown[]): unknown[] => values.filter((v) => v !== undefined);

/** The path of an unsettled key's items that names the members an update dropped from it. */
export const droppedMembersPath = (name: string): string => `${name}.dropped`;

/** Names only, a list entry as `-`: an entry's own identity may hold a secret. */
const memberPath = (at: string, key: string): string =>
  `${at}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;

const ENTRY_IDENTITIES = [
  'Id',
  'IndexName',
  'Region',
  'PathPattern',
  'EventType',
  'ErrorCode',
  'LifecycleHookName',
  'VolumeName',
  'SecretArn',
  'PortName',
  'Name',
  'Key',
] as const;

/** The entry of `list` that is `entry`, by a member that names one entry of each list. */
export function sameEntryOf(entry: unknown, siblings: readonly unknown[], list: unknown): unknown {
  if (!isBag(entry) || !Array.isArray(list)) return undefined;
  for (const key of ENTRY_IDENTITIES) {
    const id = entry[key];
    if (typeof id !== 'string' && typeof id !== 'number') continue;
    const isSame = (other: unknown): boolean => {
      const held = memberOf(other, key);
      return (typeof held === 'string' || typeof held === 'number') && String(held) === String(id);
    };
    const matches = (list as unknown[]).filter(isSame);
    if (matches.length === 1 && siblings.filter(isSame).length === 1) return matches[0];
  }
  return undefined;
}

/** What each member that names entries holds in `entry`. */
function idsOf(entry: unknown): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const key of ENTRY_IDENTITIES) {
    const id = memberOf(entry, key);
    if (typeof id === 'string' || typeof id === 'number') out.set(key, String(id));
  }
  return out;
}

type Ids = ReadonlyMap<string, string>;

/** Whether a member that names entries is the same in both, and none differs. */
function isOneEntry(a: Ids, b: Ids): boolean {
  const shared = [...a].filter(([key]) => b.has(key));
  return shared.length > 0 && shared.every(([key, id]) => b.get(key) === id);
}

/**
 * For the entry at an index of `siblings`, the entries of a list that can be it: each one a member of
 * it names, else every one that is not another sibling for certain, as it may have been renamed
 * since. With `asProof`, a rename is not assumed.
 */
function possibleEntries(
  siblings: readonly unknown[]
): (index: number, list: readonly unknown[], asProof?: boolean) => readonly unknown[] {
  const own = siblings.map(idsOf);
  const read = new Map<readonly unknown[], { ids: readonly Ids[]; ownerOf: readonly number[] }>();
  const readList = (list: readonly unknown[]) => {
    const known = read.get(list);
    if (known !== undefined) return known;
    const ids = list.map(idsOf);
    // The one sibling an entry is, or -1: entries that share a name leave it open which is which.
    const ownerOf = ids.map((other) => {
      if (other.size === 0) return -1;
      const owner = own.findIndex((sibling) => isOneEntry(sibling, other));
      return own.some((sibling, at) => at > owner && isOneEntry(sibling, other)) ? -1 : owner;
    });
    const out = { ids, ownerOf };
    read.set(list, out);
    return out;
  };
  return (index, list, asProof = false) => {
    const { ids, ownerOf } = readList(list);
    const mine = own[index]!;
    const naming = [...mine].filter(
      ([key, id]) => own.filter((other) => other.get(key) === id).length === 1
    );
    const found = list.filter((_, at) => naming.some(([key, id]) => ids[at]!.get(key) === id));
    if (found.length > 0) return found;
    if (asProof && mine.size > 0) return [];
    return list.filter((_, at) => ownerOf[at] === -1 || ownerOf[at] === index);
  };
}

/**
 * The members a side names and `desired` does not, below what `desired` holds; one entry for the
 * whole property where the record cannot hold them all.
 */
export function droppedMembers(sides: readonly unknown[], desired: unknown): string[] {
  if (desired === undefined) {
    const held = sides.some((side) => typeof side === 'object' && side !== null);
    return held ? [DROPPED_WHOLE] : [];
  }
  const out = new Set<string>();
  const walk = (side: unknown, wanted: unknown, at: string): void => {
    if (Array.isArray(side)) {
      for (const entry of side as unknown[]) {
        const want = sameEntryOf(entry, side, wanted);
        if (want !== undefined) walk(entry, want, `${at}/-`);
      }
      return;
    }
    if (!isBag(side) || !isBag(wanted)) return;
    for (const [key, value] of Object.entries(side)) {
      if (value === undefined) continue;
      const path = memberPath(at, key);
      const want = memberOf(wanted, key);
      if (want === undefined) out.add(path);
      else walk(value, want, path);
    }
  };
  for (const side of sides) walk(side, desired, '');
  const fits = (path: string): boolean =>
    isUsableAttemptedName(path) && path.length <= UNSETTLED_ITEM_LENGTH_CAP;
  if (out.size > UNSETTLED_ITEMS_PER_PATH_CAP || ![...out].every(fits)) return [DROPPED_WHOLE];
  return [...out].sort();
}

export interface AwsFilledArgs {
  /** What AWS holds for the property. */
  live: unknown;
  desired: unknown;
  /** The previous side as recorded. */
  previous: unknown;
  /** The other values cdkd recorded or sent. */
  known: readonly unknown[];
  /** The drift baseline of the property, read before the update that left it unsettled. */
  observed: unknown;
  /** The members of {@link droppedMembers}. */
  dropped: ReadonlySet<string>;
}

/**
 * `live` without the members only AWS filled in: none of the record, the template, an earlier
 * update or `dropped` names them, and the baseline shows them. Any other stays: a failed update may
 * have added it.
 */
export function withoutAwsFilledMembers(args: AwsFilledArgs): unknown {
  if ([...args.dropped].some((path) => path === DROPPED_WHOLE || !isUsableAttemptedName(path))) {
    return args.live;
  }
  // A dropped member may be declared again with fewer members of its own.
  const isDropped = (path: string): boolean => {
    for (let at = path; at !== ''; at = at.slice(0, at.lastIndexOf('/'))) {
      if (args.dropped.has(at)) return true;
    }
    return false;
  };
  const walk = (
    held: unknown,
    desired: unknown,
    previous: unknown,
    known: readonly unknown[],
    observed: unknown,
    at: string
  ): unknown => {
    const sides = defined([desired, previous, ...known]);
    if (Array.isArray(held)) {
      return (held as unknown[]).map((entry) => {
        const of = (list: unknown): unknown => sameEntryOf(entry, held, list);
        const own = defined([desired, previous, ...known].map(of));
        if (own.length === 0) return entry;
        return walk(entry, of(desired), of(previous), known.map(of), of(observed), `${at}/-`);
      });
    }
    // A side kept as a mask or a reference does not say which members it named.
    if (!isBag(held) || sides.length === 0 || !sides.every(isBag)) return held;
    // AWS may show such a member under another name.
    const lacks = (side: unknown): string[] =>
      Object.keys(isBag(side) ? side : {}).filter(
        (key) =>
          memberOf(side, key) !== undefined &&
          memberOf(desired, key) === undefined &&
          memberOf(held, key) === undefined
      );
    const out: Record<string, unknown> = {};
    let left = false;
    for (const [key, value] of Object.entries(held)) {
      const path = memberPath(at, key);
      const of = (side: unknown): unknown => memberOf(side, key);
      if (sides.some((side) => of(side) !== undefined)) {
        const own = walk(value, of(desired), of(previous), known.map(of), of(observed), path);
        defineOwnKey(out, key, own);
        continue;
      }
      const isBaseline =
        of(observed) !== undefined && policyContentKey(of(observed)) === policyContentKey(value);
      const isFilled = isBaseline && !isDropped(path);
      if (isFilled) left = true;
      else defineOwnKey(out, key, value);
    }
    // Without its other name, only the recorded one tells the provider that the member was dropped.
    if (left) for (const key of lacks(previous)) defineOwnKey(out, key, memberOf(previous, key));
    return out;
  };
  return walk(args.live, args.desired, args.previous, args.known, args.observed, '');
}

/** What says whether a member only AWS shows can be left over from before a write. */
export interface EarlierSides {
  /** Every earlier value cdkd recorded or sent for the property, `undefined` for none. */
  readonly named: readonly unknown[];
  /** What AWS showed before the write. */
  readonly before: unknown;
  /** Whether `before` was read: AWS may hold a value of a property no read showed. */
  readonly beforeRead: boolean;
  /**
   * An earlier update of the property failed or was not seen applied, so `named` may lack one: only
   * a member AWS already showed is its own then.
   */
  readonly unsettled: boolean;
  /** The members of {@link droppedMembers}. */
  readonly dropped?: ReadonlySet<string> | undefined;
  /** The template's value, where the provider sends less of it. */
  readonly declared?: unknown;
}

/**
 * `shown` without the members of list entries that only AWS filled in, for comparing with `sent`. A
 * list is compared whole, where a block is compared by the members `sent` names. A member an
 * earlier value named, or one that may be, stays: AWS showing it says the write is not applied.
 */
export function withoutFilledInEntries(
  shown: unknown,
  sent: unknown,
  sides: EarlierSides
): unknown {
  const dropped = [...(sides.dropped ?? [])];
  if (dropped.some((path) => path === DROPPED_WHOLE || !isUsableAttemptedName(path))) return shown;
  const isDropped = (path: string): boolean =>
    dropped.some((at) => path === at || path.startsWith(`${at}/`) || at.startsWith(`${path}/`));
  const membersOf = (bags: readonly unknown[], key: string): unknown[] =>
    defined(bags.map((bag) => (isBag(bag) ? memberOf(bag, key) : bag)));
  const isFilled = (
    value: unknown,
    key: string,
    named: readonly unknown[],
    before: readonly unknown[],
    declared: readonly unknown[],
    path: string,
    isPaired: boolean
  ): boolean => {
    if (membersOf(declared, key).length > 0) return false;
    // A side kept as a mask or a reference does not say which members it named.
    if (isDropped(path) || membersOf(named, key).length > 0) return false;
    // An entry that may only have been renamed does not say what an unread one held.
    if (!sides.unsettled && named.length > 0 && (isPaired || sides.beforeRead)) return true;
    if (sides.unsettled ? named.length === 0 : !sides.beforeRead) return false;
    const was = membersOf(before, key);
    // A value kept as a mask or a reference may be this one.
    if (was.some((one) => mentionsMask(one) || valueMentionsDynamicReference(one))) return false;
    const shownValue = policyContentKey(value);
    const isValue = (one: unknown): boolean => policyContentKey(one) === shownValue;
    // Unsettled, only a value every entry this may be showed is proof.
    return sides.unsettled
      ? was.length > 0 && was.length === before.length && was.every(isValue)
      : !was.some(isValue);
  };
  const walk = (
    held: unknown,
    want: unknown,
    named: readonly unknown[],
    before: readonly unknown[],
    declared: readonly unknown[],
    at: string,
    inEntry: boolean,
    isPaired: boolean
  ): unknown => {
    if (Array.isArray(held)) {
      if (!Array.isArray(want)) return held;
      const possible = possibleEntries(held);
      return (held as unknown[]).map((entry, i) => {
        const own = sameEntryOf(entry, held, want) ?? (want.length === held.length && want[i]);
        if (typeof entry !== 'object' || typeof own !== 'object') return entry;
        const of = (lists: readonly unknown[], asProof = false): unknown[] =>
          lists.flatMap((list) => (Array.isArray(list) ? possible(i, list, asProof) : [list]));
        return walk(
          entry,
          own,
          of(named),
          of(before, sides.unsettled),
          of(declared),
          `${at}/-`,
          true,
          isPaired && of(named, true).length > 0
        );
      });
    }
    if (!isBag(held) || !isBag(want)) return held;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(held)) {
      const path = memberPath(at, key);
      const wanted = memberOf(want, key);
      if (wanted !== undefined) {
        const next = walk(
          value,
          wanted,
          membersOf(named, key),
          membersOf(before, key),
          membersOf(declared, key),
          path,
          inEntry,
          isPaired
        );
        defineOwnKey(out, key, next);
      } else if (!inEntry || !isFilled(value, key, named, before, declared, path, isPaired)) {
        defineOwnKey(out, key, value);
      }
    }
    return out;
  };
  return walk(
    shown,
    sent,
    defined(sides.named),
    defined([sides.before]),
    defined([sides.declared]),
    '',
    false,
    true
  );
}
