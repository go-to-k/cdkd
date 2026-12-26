import { SECRET_MASK } from './pairs.js';
import { isPlainObject, isSingleDynamicReferenceToken } from './rules.js';

function maskScalar(value: unknown, hidesReferences: boolean): unknown {
  if (value === null || value === undefined) return value;
  if (!hidesReferences && typeof value === 'string' && isSingleDynamicReferenceToken(value))
    return value;
  return SECRET_MASK;
}

/** Keeps a `{{resolve:...}}` reference. */
export function maskWholeValue(value: unknown): unknown {
  return maskWhole(value, false);
}

/** Must not recurse: import uses this as the fallback after the position walk overflows the stack. */
export function maskWhole(value: unknown, hidesReferences: boolean): unknown {
  if (!Array.isArray(value) && !isPlainObject(value)) return maskScalar(value, hidesReferences);

  type Container = unknown[] | Record<string, unknown>;
  const active = new Set<Container>();
  const root: Container = Array.isArray(value) ? new Array<unknown>(value.length) : {};
  const pending: { source: Container; target?: Container }[] = [{ source: value, target: root }];
  while (pending.length > 0) {
    const { source, target } = pending.pop()!;
    if (!target) {
      active.delete(source);
      continue;
    }
    active.add(source);
    pending.push({ source });
    const add = (child: unknown, key: string | number): void => {
      let masked: unknown;
      if (Array.isArray(child) || isPlainObject(child)) {
        if (active.has(child)) masked = SECRET_MASK;
        else {
          const copy: Container = Array.isArray(child) ? new Array<unknown>(child.length) : {};
          pending.push({ source: child, target: copy });
          masked = copy;
        }
      } else masked = maskScalar(child, hidesReferences);
      Object.defineProperty(target, key, {
        value: masked,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    };
    if (Array.isArray(source)) source.forEach(add);
    else for (const [key, child] of Object.entries(source)) add(child, key);
  }
  return root;
}
