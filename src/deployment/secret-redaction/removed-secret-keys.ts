import { isPlainObject } from './rules.js';
import { identityKeyFor } from './identity-keys.js';
import type { NoEchoCoordinate } from './noecho-leaves.js';

export interface PriorSecretRecord {
  readonly properties?: unknown;
  readonly noEchoLeaves?: unknown;
  readonly observedProperties?: unknown;
  readonly observedMaskedLeaves?: unknown;
}

export interface RemovedSecretKey {
  readonly removed: NoEchoCoordinate;
  readonly rest: NoEchoCoordinate;
}

/** A member both hold differs, so by position alone they may be two items. */
function conflicts(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.some((item, i) => conflicts(item, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    return Object.keys(a).some((key) => Object.hasOwn(b, key) && conflicts(a[key], b[key]));
  }
  return a !== b;
}

export function removedKeyOf(
  coordinate: NoEchoCoordinate,
  prior: unknown,
  next: unknown,
  /** AWS may hold the item the template replaced, so a position alone does not name it. */
  unsent = false
): RemovedSecretKey | 'dropped-item' | undefined {
  const out: (string | number)[] = [];
  let before = prior;
  let after = next;
  for (let i = 0; i < coordinate.length; i++) {
    const segment = coordinate[i]!;
    if (typeof segment === 'number') {
      if (!Array.isArray(before)) return undefined;
      if (!Array.isArray(after)) return isPlainObject(after) ? 'dropped-item' : undefined;
      const key = identityKeyFor(after, before);
      const element: unknown = before[segment];
      let index: number;
      if (key !== undefined) {
        index = isPlainObject(element)
          ? after.findIndex((item) => isPlainObject(item) && item[key] === element[key])
          : -1;
      } else {
        index =
          after.length === before.length && !(unsent && conflicts(element, after[segment]))
            ? segment
            : -1;
      }
      if (index < 0) return 'dropped-item';
      out.push(index);
      before = element;
      after = after[index];
      continue;
    }
    if (!isPlainObject(after)) return undefined;
    if (!Object.hasOwn(after, segment)) {
      return { removed: [...out, segment], rest: coordinate.slice(i + 1) };
    }
    out.push(segment);
    before = isPlainObject(before) ? before[segment] : undefined;
    after = after[segment];
  }
  return undefined;
}

export function maskedStringLeaves(
  bag: unknown,
  holdsMask: (text: string) => boolean
): NoEchoCoordinate[] {
  const out: NoEchoCoordinate[] = [];
  const walk = (node: unknown, path: (string | number)[]): void => {
    if (typeof node === 'string') {
      if (holdsMask(node)) out.push(path);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, [...path, i]));
      return;
    }
    if (isPlainObject(node)) {
      for (const [key, value] of Object.entries(node)) walk(value, [...path, key]);
    }
  };
  walk(bag, []);
  return out;
}

export function isOffTemplateByProperties(
  properties: unknown,
  coordinate: NoEchoCoordinate
): boolean {
  let source = properties;
  for (const segment of coordinate) {
    if (typeof segment === 'number' || !isPlainObject(source)) return true;
    if (!Object.hasOwn(source, segment)) return true;
    source = source[segment];
  }
  return false;
}
