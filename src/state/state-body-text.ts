/**
 * How `saveState` serializes a `state.json` body. The deploy's no-change path
 * serializes the in-memory record the same way to compare it with the body it
 * loaded (go-to-k/cdkd#7687), so the two must not drift apart.
 */
export function stateBodyText(value: unknown): string {
  return JSON.stringify(value, null, 2);
}
