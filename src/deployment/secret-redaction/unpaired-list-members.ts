import { identityKeyFor } from './identity-keys.js';
import { maskWholeValue } from './mask-whole-value.js';
import { SECRET_MASK } from './pairs.js';
import { isPlainObject } from './rules.js';
import { hasPlainPrototype } from './redact-path/json-equality.js';

/** How the elements a template or record declares are read, for a list AWS may have reordered. */
export interface DeclaredElements<T> {
  nodeOf: (declared: T) => unknown;
  childOf: (declared: T, key: string | number) => T;
  /** What AWS holds here is, or may be, a secret's value. */
  isSecret: (declared: T, live: unknown) => boolean;
  /** A secret's value is here or anywhere below. */
  holdsSecret: (declared: T) => boolean;
  /** An unresolved value whose shape says nothing about AWS's. */
  isOpaque: (declared: T) => boolean;
}

/**
 * Masks what a secret may fill in elements that cannot be paired with their declaration: a member
 * any declared element fills from a secret, and one none of them spells (AWS may return the value
 * under another name). Every other member is as public as its declaration.
 */
export function maskSecretMembers<T>(
  live: readonly unknown[],
  declared: readonly T[],
  reader: DeclaredElements<T>
): unknown[] {
  const { nodeOf, childOf, isSecret, holdsSecret, isOpaque } = reader;
  const elementsOf = (list: T): T[] => (nodeOf(list) as unknown[]).map((_, i) => childOf(list, i));
  const walkList = (items: readonly unknown[], lists: readonly T[]): unknown[] => {
    const only = lists.length === 1 ? elementsOf(lists[0]!) : undefined;
    const key = only && identityKeyFor(items, only.map(nodeOf));
    if (only === undefined || key === undefined) {
      const all = lists.flatMap(elementsOf);
      return items.map((item) => walk(item, all));
    }
    const identityOf = (item: unknown): unknown => (item as Record<string, unknown>)[key];
    return items.map((item) =>
      walk(
        item,
        only.filter((d) => identityOf(nodeOf(d)) === identityOf(item))
      )
    );
  };
  const walk = (value: unknown, among: readonly T[]): unknown => {
    if (among.length === 0 || among.some((d) => isSecret(d, value))) return maskWholeValue(value);
    if (!among.some(holdsSecret)) return value;
    const containers = among.filter((d) => !isOpaque(d));
    if (Array.isArray(value)) {
      const lists = containers.filter((d) => Array.isArray(nodeOf(d)));
      return lists.length === 0 ? maskWholeValue(value) : walkList(value, lists);
    }
    if (!isPlainObject(value)) return maskWholeValue(value);
    if (!hasPlainPrototype(value)) return SECRET_MASK;
    // Null prototype: an own `__proto__` key would otherwise be dropped.
    const out = Object.create(null) as Record<string, unknown>;
    for (const [key, child] of Object.entries(value)) {
      const spelled = containers.filter((d) => {
        const node = nodeOf(d);
        return isPlainObject(node) && Object.hasOwn(node, key);
      });
      out[key] = walk(
        child,
        spelled.map((d) => childOf(d, key))
      );
    }
    return out;
  };
  return live.map((item) => walk(item, declared));
}
