// Kept off the result's own properties so no log, record or spread of the result carries it.
const SENT = new WeakMap<object, Record<string, unknown>>();

/** Attaches the values an update sent where they differ from its input (a generated secret). */
export function attachSentValues<T extends object>(result: T, values: Record<string, unknown>): T {
  SENT.set(result, values);
  return result;
}

/** The values `attachSentValues` attached to `result`, read only to check them, never kept. */
export function sentValuesOf(result: object): Record<string, unknown> | undefined {
  return SENT.get(result);
}
