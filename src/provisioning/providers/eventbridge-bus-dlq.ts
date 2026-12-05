/**
 * `AWS::Events::EventBus` `DeadLetterConfig` helpers, split out of
 * `eventbridge-bus-provider.ts` to keep it under the src file-size cap.
 */

/**
 * Sanitise a CFn-shape `DeadLetterConfig` (object with optional `Arn`) for
 * the EventBridge `CreateEventBus` / `UpdateEventBus` API.
 *
 * `readCurrentState` always-emits `DeadLetterConfig: { Arn: '' }` on buses
 * without a DLQ — the comparator's top-level walk is state-keys-only, so
 * the placeholder is required to detect a console-side DLQ attach (state
 * `{Arn:''}` vs AWS `{Arn:'real-arn'}`).
 *
 * `cdkd drift --revert` later round-trips that placeholder back through
 * `update()`. `UpdateEventBus` reads `DeadLetterConfig: { Arn: '' }` as
 * "remove the DLQ", so this Class 2 sanitiser never passes the placeholder
 * through as a value: empty-string / null / undefined `Arn` returns
 * `undefined` (caller treats this as "do not send the DeadLetterConfig
 * field"); a real ARN passes through unchanged. `applyUpdate` sends the clear
 * on purpose, only when the previous side holds a real ARN: a template REMOVAL
 * (issue #1160), a template `DeadLetterConfig: {}` (issue #7773), or a
 * `drift --revert` to a baseline with no DLQ (issue #7779).
 */
export function sanitizeDeadLetterConfig(value: unknown): { Arn: string } | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object') return undefined;
  const arn = (value as Record<string, unknown>)['Arn'];
  if (typeof arn !== 'string' || arn.length === 0) return undefined;
  return { Arn: arn };
}

/**
 * `true` for a `DeadLetterConfig` declared with its `Arn` left out or empty
 * (`{}`, `{ Arn: '' }`): the template asks for no DLQ (issue #7773). Any other
 * shape the sanitiser drops (a string, an array, a non-string `Arn`) is
 * malformed, not a request to clear, so it stays a no-op.
 */
export function declaresNoDeadLetterQueue(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const arn = (value as Record<string, unknown>)['Arn'];
  return arn === undefined || arn === null || arn === '';
}
