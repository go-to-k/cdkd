import { SECRET_MASK } from './pairs.js';
import { isPlainObject, isSingleDynamicReferenceToken } from './rules.js';

function maskScalar(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' && isSingleDynamicReferenceToken(value)) return value;
  return SECRET_MASK;
}

/**
 * Keep the shape of a NoEcho value, including nulls and whole dynamic
 * references. Deploy, scrub, drift and import share this mask. Import also
 * uses it after the position walk exhausts the call stack, so this fallback
 * must not recurse.
 */
export function maskWholeValue(value: unknown): unknown {
  if (!Array.isArray(value) && !isPlainObject(value)) return maskScalar(value);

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
      } else masked = maskScalar(child);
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
