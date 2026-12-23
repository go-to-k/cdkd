/**
 * Keep import-free. Mark only once a change may have landed: after a strip whose failure
 * propagates, before one whose failure is swallowed.
 */

const DELETE_STARTED = Symbol.for('cdkd.deleteStarted');

const MAX_DEPTH = 10;

export interface DeleteProgress {
  stripped: boolean;
  registered?: boolean;
}

export function markDeleteStarted<E>(error: E): E {
  try {
    if (typeof error !== 'object' || error === null || !Object.isExtensible(error)) return error;
    Object.defineProperty(error, DELETE_STARTED, {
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

export function isDeleteStarted(error: unknown): boolean {
  try {
    let current: unknown = error;
    for (
      let depth = 0;
      depth < MAX_DEPTH && typeof current === 'object' && current !== null;
      depth++
    ) {
      if ((current as Record<symbol, unknown>)[DELETE_STARTED] === true) return true;
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    // Unreadable chain: no mark.
  }
  return false;
}

/**
 * Keep narrow: Conflict, ResourceInUse or an invalid state can mean the resource is already being
 * deleted.
 */
const REFUSAL_NAMES: ReadonlySet<string> = new Set([
  'AccessDenied',
  'AccessDeniedException',
  'UnauthorizedOperation',
  'AuthorizationError',
  'DependencyViolation',
  'DeleteConflict',
  'DeleteConflictException',
]);

export function isRefusedByName(error: unknown): boolean {
  try {
    let current: unknown = error;
    for (let depth = 0; depth < MAX_DEPTH && current != null; depth++) {
      if (typeof current !== 'object') break;
      const link = current as { name?: unknown; Code?: unknown; code?: unknown; cause?: unknown };
      for (const name of [link.name, link.Code, link.code]) {
        if (typeof name === 'string' && REFUSAL_NAMES.has(name)) return true;
      }
      current = link.cause;
    }
  } catch {
    // Unreadable chain: no refusal.
  }
  return false;
}
