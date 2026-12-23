/**
 * AWS may read one value back under two properties: a global table's table-level read limit is also
 * its replica's. The write that moves one moves the other, so at a property the write did not send
 * such a member is cdkd's own change (go-to-k/cdkd#9060).
 */
import { defineOwnKey, hasOwnKey } from '../utils/own-keys.js';
import { keyOrderFreeJson } from './deploy-value-equality.js';

type Bag = Record<string, unknown>;

const ABSENT = Symbol('absent');

/** What names an entry of a list, so entries AWS returns in another order still pair. */
const ENTRY_NAMES = ['Region', 'IndexName', 'Name', 'Id', 'Key'] as const;

/** Who can reach a resource: a grant moved outside cdkd must never be taken for cdkd's. */
const isAccess = (name: string): boolean =>
  !/scaling/i.test(name) && /polic|principal|statement|grant|permission|public|access/i.test(name);

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function entryName(entry: unknown): string | undefined {
  if (!isBag(entry)) return undefined;
  for (const field of ENTRY_NAMES) {
    if (typeof entry[field] === 'string') return `${field}=${entry[field]}`;
  }
  return undefined;
}

/** The members by name, a list's by its entries' names. Undefined for a leaf or an unnamed list. */
function membersOf(value: unknown): Map<string, unknown> | undefined {
  if (isBag(value)) return new Map(Object.entries(value));
  if (!Array.isArray(value)) return undefined;
  const members = new Map<string, unknown>();
  for (const entry of value) {
    const name = entryName(entry);
    if (name === undefined || members.has(name)) return undefined;
    members.set(name, entry);
  }
  return members;
}

const spell = (value: unknown): string =>
  value === ABSENT || value === undefined
    ? 'absent'
    : isBag(value) || Array.isArray(value)
      ? `json:${keyOrderFreeJson(value)}`
      : `value:${String(value)}`;

const moveOf = (parent: string, name: string, from: unknown, to: unknown): string =>
  JSON.stringify([parent, name, spell(from), spell(to)]);

/** Each leaf that differs, named by its own and its parent's property name. */
function leafMoves(from: unknown, to: unknown, parent: string, name: string): string[] {
  if (from !== ABSENT && to !== ABSENT && keyOrderFreeJson(from) === keyOrderFreeJson(to)) {
    return [];
  }
  const [was, now] = [membersOf(from), membersOf(to)];
  const names = new Set([...(was?.keys() ?? []), ...(now?.keys() ?? [])]);
  const nested =
    (was !== undefined || from === ABSENT) &&
    (now !== undefined || to === ABSENT) &&
    names.size > 0;
  if (!nested) return [moveOf(parent, name, from, to)];
  const inList = Array.isArray(from) || Array.isArray(to);
  return [...names].flatMap((member) =>
    leafMoves(
      was?.has(member) ? was.get(member) : ABSENT,
      now?.has(member) ? now.get(member) : ABSENT,
      name,
      inList ? name : member
    )
  );
}

const at = (bag: Bag, key: string): unknown => (hasOwnKey(bag, key) ? bag[key] : ABSENT);

function movesSent(before: readonly Bag[], after: Bag): Set<string> {
  return new Set(
    before.flatMap((bag) =>
      [...new Set([...Object.keys(bag), ...Object.keys(after)])].flatMap((key) =>
        leafMoves(at(bag, key), at(after, key), '', key)
      )
    )
  );
}

/** `earlier` with the members the write moved, at whatever depth. A declared one stays. */
function follow(
  earlier: unknown,
  live: unknown,
  declared: unknown,
  parent: string,
  name: string,
  sent: ReadonlySet<string>
): unknown {
  if (isAccess(name)) return earlier;
  if (earlier === ABSENT || live === ABSENT) {
    if (declared !== ABSENT || holdsAccess(earlier) || holdsAccess(live)) return earlier;
    return leafMoves(earlier, live, parent, name).every((move) => sent.has(move)) ? live : earlier;
  }
  const [was, now] = [membersOf(earlier), membersOf(live)];
  if (was === undefined || now === undefined || Array.isArray(earlier) !== Array.isArray(live)) {
    return declared === ABSENT && sent.has(moveOf(parent, name, earlier, live)) ? live : earlier;
  }
  const own = declared === ABSENT ? undefined : membersOf(declared);
  // What the template says of an unpaired member is unknown.
  if (declared !== ABSENT && own === undefined) return earlier;
  const inList = Array.isArray(earlier);
  const members = [...new Set([...was.keys(), ...now.keys()])].flatMap((member) => {
    const value = follow(
      was.has(member) ? was.get(member) : ABSENT,
      now.has(member) ? now.get(member) : ABSENT,
      own?.has(member) ? own.get(member) : ABSENT,
      name,
      inList ? name : member,
      sent
    );
    return value === ABSENT ? [] : [[member, value] as const];
  });
  if (inList) return members.map(([, value]) => value);
  const out: Bag = {};
  for (const [member, value] of members) defineOwnKey(out, member, value);
  return out;
}

function holdsAccess(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsAccess);
  if (!isBag(value)) return false;
  return Object.entries(value).some(([name, member]) => isAccess(name) || holdsAccess(member));
}

/**
 * The earlier baseline with, at `keys`, the members the write from `before` to `declared` moved
 * under another property: the same member, from the same value to the same value.
 */
export function withOwnMoves(
  earlier: Bag,
  read: Bag,
  before: readonly Bag[],
  declared: Bag,
  keys: Iterable<string>
): Bag {
  const candidates = [...keys].filter(
    (key) => hasOwnKey(declared, key) && hasOwnKey(earlier, key) && hasOwnKey(read, key)
  );
  if (candidates.length === 0) return earlier;
  const sent = movesSent(before, declared);
  if (sent.size === 0) return earlier;
  const out = { ...earlier };
  for (const key of candidates) {
    defineOwnKey(out, key, follow(earlier[key], read[key], declared[key], '', key, sent));
  }
  return out;
}
