/**
 * Also used to detect unchanged state by comparing with the loaded body, so the two must not
 * drift.
 */
export function stateBodyText(value: unknown): string {
  return JSON.stringify(value, null, 2);
}
