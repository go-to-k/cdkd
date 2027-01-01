/**
 * Keep import-free. Mark only once a change may have landed: after a strip whose failure
 * propagates, before one whose failure is swallowed.
 */

const DELETE_STARTED = Symbol.for('cdkd.deleteStarted');
const DELETE_ACCEPTED = Symbol.for('cdkd.deleteAccepted');
const DELETE_CHANGED_NOTHING = Symbol.for('cdkd.deleteChangedNothing');

const MAX_DEPTH = 10;

export interface DeleteProgress {
  stripped: boolean;
  registered?: boolean;
}

export function markDeleteStarted<E>(error: E): E {
  return mark(error, DELETE_STARTED);
}

/** For the wait after a delete: a denied read there must not prove that the resource was kept. */
export function rethrowDeleteStarted(error: unknown): never {
  throw markDeleteStarted(error);
}

/** For a failure after AWS accepted the delete itself: that delete must not be sent again. */
export function markDeleteAccepted<E>(error: E): E {
  return mark(markDeleteStarted(error), DELETE_ACCEPTED);
}

function mark<E>(error: E, symbol: symbol): E {
  try {
    if (typeof error !== 'object' || error === null || !Object.isExtensible(error)) return error;
    Object.defineProperty(error, symbol, {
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
  return isMarked(error, DELETE_STARTED);
}

export function isDeleteAccepted(error: unknown): boolean {
  return isMarked(error, DELETE_ACCEPTED);
}

function isMarked(error: unknown, symbol: symbol): boolean {
  try {
    let current: unknown = error;
    for (
      let depth = 0;
      depth < MAX_DEPTH && typeof current === 'object' && current !== null;
      depth++
    ) {
      if ((current as Record<symbol, unknown>)[symbol] === true) return true;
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
  return hasLinkNamed(error, REFUSAL_NAMES);
}

/** No read answers these; AccessDenied and the like can come from one after AWS accepted the delete. */
const DELETE_ONLY_REFUSALS: ReadonlySet<string> = new Set([
  'DependencyViolation',
  'DeleteConflict',
  'DeleteConflictException',
]);

/**
 * For a provider that knows AWS refused its delete before anything changed. Unmarked failures are
 * read as unproven.
 */
export function markDeleteChangedNothing<E>(error: E): E {
  return mark(error, DELETE_CHANGED_NOTHING);
}

export function deleteChangedNothing(error: unknown): boolean {
  if (isDeleteStarted(error)) return false;
  return isMarked(error, DELETE_CHANGED_NOTHING) || hasLinkNamed(error, DELETE_ONLY_REFUSALS);
}

function hasLinkNamed(error: unknown, names: ReadonlySet<string>): boolean {
  try {
    let current: unknown = error;
    for (let depth = 0; depth < MAX_DEPTH && current != null; depth++) {
      if (typeof current !== 'object') break;
      const link = current as { name?: unknown; Code?: unknown; code?: unknown; cause?: unknown };
      for (const name of [link.name, link.Code, link.code]) {
        if (typeof name === 'string' && names.has(name)) return true;
      }
      current = link.cause;
    }
  } catch {
    // Unreadable chain: no refusal.
  }
  return false;
}
