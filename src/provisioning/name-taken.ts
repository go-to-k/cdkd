/**
 * Marks a refused delete as proof that the recorded name now holds a resource cdkd did not create:
 * every retry is refused while it does.
 */

const NAME_TAKEN = Symbol.for('cdkd.nameTaken');

const MAX_DEPTH = 10;

export function markNameTaken<E extends Error>(error: E): E {
  Object.defineProperty(error, NAME_TAKEN, { value: true, enumerable: false, configurable: true });
  return error;
}

export function isMarkedNameTaken(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_DEPTH && current instanceof Error; depth++) {
    if (Object.prototype.hasOwnProperty.call(current, NAME_TAKEN)) return true;
    current = current.cause;
  }
  return false;
}
