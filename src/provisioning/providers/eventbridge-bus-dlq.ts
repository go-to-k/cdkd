/**
 * `{ Arn: '' }` is a readback placeholder and means "remove the DLQ" on the API, so never pass it
 * through here.
 */
export function sanitizeDeadLetterConfig(value: unknown): { Arn: string } | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object') return undefined;
  const arn = (value as Record<string, unknown>)['Arn'];
  if (typeof arn !== 'string' || arn.length === 0) return undefined;
  return { Arn: arn };
}

/** Only a plain object with no Arn asks for no DLQ; malformed shapes stay a no-op. */
export function declaresNoDeadLetterQueue(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const arn = (value as Record<string, unknown>)['Arn'];
  return arn === undefined || arn === null || arn === '';
}

/** What the read spells for a bus with no DLQ. */
export const UNSET_DEAD_LETTER_CONFIG: Readonly<{ Arn: string }> = Object.freeze({ Arn: '' });
