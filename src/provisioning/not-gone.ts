/**
 * Marks a delete failure as not proving the resource gone; retryability is unaffected. No imports,
 * to avoid an edge into src/deployment.
 */

const NOT_GONE = Symbol.for('cdkd.notGone');

const MAX_DEPTH = 10;

export function markNotGone<E>(error: E): E {
  try {
    if (typeof error !== 'object' || error === null || !Object.isExtensible(error)) return error;
    Object.defineProperty(error, NOT_GONE, {
      value: true,
      enumerable: false,
      writable: false,
      configurable: true,
    });
  } catch {
    // Unmarkable: left as it is.
  }
  return error;
}

export function isMarkedNotGone(error: unknown): boolean {
  try {
    let current: unknown = error;
    for (
      let depth = 0;
      depth < MAX_DEPTH && typeof current === 'object' && current !== null;
      depth++
    ) {
      if (Object.prototype.hasOwnProperty.call(current, NOT_GONE)) return true;
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    // Unreadable chain: no mark.
  }
  return false;
}
