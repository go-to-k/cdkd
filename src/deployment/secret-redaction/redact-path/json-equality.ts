import { isPlainObject } from '../rules.js';

/**
 * `isPlainObject` admits class instances: an SDK `Date` has no own keys and would compare equal to
 * `{}`.
 */
export function hasPlainPrototype(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * Identity return only if it persists as a timestamp; other class instances can hold plaintext in
 * fields and must be rebuilt.
 */
export function isOrdinaryDate(value: object): value is Date {
  if (Object.getPrototypeOf(value) !== Date.prototype) return false;
  try {
    Date.prototype.getTime.call(value);
  } catch {
    return false;
  }
  return Reflect.ownKeys(value).length === 0;
}

/** Not `JSON.stringify`: it is key-order sensitive and drops `undefined`. */
export function deepEqualJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => deepEqualJsonValue(item, b[i]));
  }
  if (isPlainObject(a)) {
    if (!isPlainObject(b)) return false;
    if (!hasPlainPrototype(a) || !hasPlainPrototype(b)) return false;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every((k) => Object.hasOwn(b, k) && deepEqualJsonValue(a[k], b[k]));
  }
  return false;
}
