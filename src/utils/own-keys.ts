/**
 * Must stay a leaf module: test suites mock other modules wholesale, which breaks value imports
 * from them.
 */

export function hasOwnKey(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

export function ownValue(target: Record<string, unknown>, key: string): unknown {
  return hasOwnKey(target, key) ? target[key] : undefined;
}

export function defineOwnKey(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

export function hasPlainPrototype(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

export function nullPrototypeRecord<T = unknown>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}
