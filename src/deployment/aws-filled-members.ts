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
