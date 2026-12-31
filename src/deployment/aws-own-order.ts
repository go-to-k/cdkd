/**
 * Whether AWS answered the elements a write sent in an order of its own. A list no table names is
 * compared in order, so without this the write reads as not applied.
 */
import { matchesPathPrefix, orderSignificantIdArrayPaths } from '../analyzer/drift-normalize.js';
import { orderedPathsOf } from '../provisioning/positional-list-classification.js';
import {
  mentionsMask,
  mentionsMaskedIdSegment,
  valueMentionsDynamicReference,
} from './secret-redaction/recorded-secrecy.js';
import { defineOwnKey, hasOwnKey } from '../utils/own-keys.js';

type Bag = Record<string, unknown>;
const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Equal for the same content whatever the order of its lists and keys, or a scalar's type. */
function contentKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(contentKey).sort().join()}]`;
  if (!isBag(value)) return JSON.stringify(String(value));
  return `{${Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${contentKey(value[key])}`)
    .join()}}`;
}

/** Whether `held` can be `entry` with members AWS added. */
function covers(held: unknown, entry: unknown): boolean {
  if (Array.isArray(entry)) return Array.isArray(held) && mayHoldAll(held, entry);
  if (isBag(entry)) {
    return (
      isBag(held) &&
      Object.keys(entry).every(
        (key) => entry[key] === undefined || (hasOwnKey(held, key) && covers(held[key], entry[key]))
      )
    );
  }
  return contentKey(held) === contentKey(entry);
}

function mayHoldAll(held: readonly unknown[], list: readonly unknown[]): boolean {
  if (held.length !== list.length) return false;
  // A list can hold thousands of scalars, which only an equal one covers.
  const keys = new Set(held.map(contentKey));
  return list.every(
    (entry) =>
      keys.has(contentKey(entry)) ||
      (typeof entry === 'object' && entry !== null && held.some((one) => covers(one, entry)))
  );
}

/** Every list `value` holds at `path`, whichever list entries are on the way, a list in a list too. */
function listsAt(value: unknown, path: readonly string[]): unknown[][] {
  if (Array.isArray(value)) {
    const inner = value.flatMap((entry) => listsAt(entry, path));
    return path.length === 0 ? [value, ...inner] : inner;
  }
  const [key, ...rest] = path;
  return key !== undefined && isBag(value) && hasOwnKey(value, key)
    ? listsAt(value[key], rest)
    : [];
}

/**
 * `shown` with each list in the order of `sent`, where the two hold the same elements and no
 * `earlier` value of the property held them. Where one did, the write changed only the order, and
 * AWS showing the other one can be a write it has not applied yet.
 */
export function inSentOrder(args: {
  resourceType: string;
  name: string;
  sent: unknown;
  shown: unknown;
  /** Every value AWS may have held before the write, `undefined` for none. */
  earlier: readonly unknown[];
}): unknown {
  const { resourceType, name, earlier } = args;
  const isUnknown = (value: unknown): boolean =>
    valueMentionsDynamicReference(value) || mentionsMask(value) || mentionsMaskedIdSegment(value);
  if (earlier.some(isUnknown)) return args.shown;
  const ordered = [...orderSignificantIdArrayPaths(resourceType), ...orderedPathsOf(resourceType)];
  // `<key>` stands for the key of a map entry.
  const keepsOrder = (path: readonly string[]): boolean =>
    ordered.some((entry) => {
      const named = entry.split('.');
      const at = [name, ...path].map((key, i) => (named[i] === '<key>' ? '<key>' : key));
      return matchesPathPrefix(at.join('.'), [entry]);
    });
  const isOwnOrder = (sent: readonly unknown[], path: readonly string[]): boolean =>
    !keepsOrder(path) &&
    !earlier.some((value) => listsAt(value, path).some((list) => mayHoldAll(list, sent)));
  const walk = (sent: unknown, shown: unknown, path: readonly string[]): unknown => {
    if (Array.isArray(sent) && Array.isArray(shown)) {
      if (sent.length !== shown.length) return shown;
      let list: unknown[] = shown;
      const wanted = sent.map(contentKey);
      const keys = shown.map(contentKey);
      if (wanted.some((key, i) => key !== keys[i])) {
        const left = new Map<string, unknown[]>();
        shown.forEach((entry: unknown, i) => {
          const same = left.get(keys[i]!);
          if (same === undefined) left.set(keys[i]!, [entry]);
          else same.push(entry);
        });
        const paired: unknown[] = [];
        for (const key of wanted) {
          const same = left.get(key);
          if (same === undefined || same.length === 0) break;
          paired.push(same.shift());
        }
        if (paired.length === sent.length && isOwnOrder(sent, path)) list = paired;
      }
      const out = list.map((entry, i) => walk(sent[i], entry, path));
      return out.every((entry, i) => entry === shown[i]) ? shown : out;
    }
    if (!isBag(sent) || !isBag(shown)) return shown;
    const out: Bag = {};
    let moved = false;
    for (const [key, value] of Object.entries(shown)) {
      const own = hasOwnKey(sent, key) ? walk(sent[key], value, [...path, key]) : value;
      if (own !== value) moved = true;
      defineOwnKey(out, key, own);
    }
    return moved ? out : shown;
  };
  return walk(args.sent, args.shown, []);
}
