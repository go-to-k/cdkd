import { SECRET_MASK } from '../deployment/secret-redaction/pairs.js';
import { hasPlainPrototype, nullPrototypeRecord } from '../utils/own-keys.js';
import {
  isSortedIdArray,
  matchesUnordered,
  NESTED_ARRAY_SEGMENT,
  unorderedMatcher,
} from './drift-normalize.js';

type Equal = (state: unknown, aws: unknown, mask: string) => boolean;

/**
 * Reorders AWS's unordered lists onto the baseline's where the baseline holds a mask: the two sides
 * sort on different text there, so an unchanged list would compare in two orders.
 */
export function alignMaskedElements(
  state: Record<string, unknown>,
  aws: Record<string, unknown>,
  options: { unordered: readonly string[]; orderedIds: readonly string[]; equal: Equal }
): Record<string, unknown> {
  if (!holdsMask(state)) return aws;
  const matcher = unorderedMatcher(options.unordered);
  const isUnordered = (
    list: readonly unknown[],
    path: string,
    segments: readonly string[],
    nested: boolean
  ): boolean =>
    matchesUnordered(path, segments, nested, matcher) ||
    isSortedIdArray(list, path, options.orderedIds) ||
    list.every((item) => isRecord(item) && typeof item['Key'] === 'string');
  const align = (
    a: unknown,
    b: unknown,
    path: string,
    segments: readonly string[],
    nested: boolean
  ): unknown => {
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length || !holdsMask(a)) return b;
      const alignItem = (item: unknown, live: unknown): unknown =>
        Array.isArray(live)
          ? align(item, live, path, [...segments, NESTED_ARRAY_SEGMENT], true)
          : align(item, live, path, segments, nested);
      const positional = a.map((item, i) => alignItem(item, b[i]));
      if (
        !isUnordered(b, path, segments, nested) ||
        a.every((item, i) => options.equal(item, positional[i], SECRET_MASK))
      ) {
        return positional;
      }
      const order = perfectMatching(a.length, (i, j) =>
        options.equal(a[i], alignItem(a[i], b[j]), SECRET_MASK)
      );
      return order === undefined ? b : order.map((j, i) => alignItem(a[i], b[j]));
    }
    if (!isRecord(a) || !isRecord(b)) return b;
    const out = nullPrototypeRecord();
    for (const [key, value] of Object.entries(b)) {
      out[key] = Object.hasOwn(a, key)
        ? align(a[key], value, path === '' ? key : `${path}.${key}`, [...segments, key], nested)
        : value;
    }
    return out;
  };
  return align(state, aws, '', [], false) as Record<string, unknown>;
}

/** For each `i`, the `j` it is paired with; undefined unless all can be paired one to one. */
function perfectMatching(
  size: number,
  matches: (i: number, j: number) => boolean
): number[] | undefined {
  const candidates = Array.from({ length: size }, (_, i) =>
    Array.from({ length: size }, (_unused, j) => j).filter((j) => matches(i, j))
  );
  const takenBy = new Map<number, number>();
  const place = (i: number, tried: Set<number>): boolean => {
    for (const j of candidates[i]!) {
      if (tried.has(j)) continue;
      tried.add(j);
      const holder = takenBy.get(j);
      if (holder === undefined || place(holder, tried)) {
        takenBy.set(j, i);
        return true;
      }
    }
    return false;
  };
  for (let i = 0; i < size; i++) if (!place(i, new Set())) return undefined;
  const order: number[] = [];
  for (const [j, i] of takenBy) order[i] = j;
  return order;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null && typeof value === 'object' && !Array.isArray(value) && hasPlainPrototype(value)
  );
}

function holdsMask(value: unknown): boolean {
  if (value === SECRET_MASK) return true;
  if (Array.isArray(value)) return value.some(holdsMask);
  return isRecord(value) && Object.values(value).some(holdsMask);
}
