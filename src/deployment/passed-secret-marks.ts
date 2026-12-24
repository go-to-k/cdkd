/** Must be an object under a name no parameter can spell, so older cdkd never reads it as a MAC. */
export const PASSED_SECRET_MACS = 'cdkd:passed';

/**
 * Replaces the MACs of a key a failed update sent: AWS may hold the old value or the new one, so
 * the key counts as changed until a deploy sends it again.
 */
export const DROPPED_PASSED_SECRET_MACS: Readonly<{ fingerprint: string }> = Object.freeze({
  fingerprint: 'cdkd:dropped',
});

/**
 * Replaces MACs that prove nothing, where no send failed. Reads as malformed, so the key never looks
 * like one that had none (which gets backfilled), nor as changed.
 */
export const UNPROVEN_PASSED_SECRET_MACS: Readonly<{ fingerprint: string }> = Object.freeze({
  fingerprint: 'cdkd:unproven',
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function rawPassedSecretMember(record: unknown, key: string): unknown {
  if (!isRecord(record)) return undefined;
  const field = record['noEchoValueMacs'];
  if (!isRecord(field) || !Object.hasOwn(field, key)) return undefined;
  const entry = field[key];
  if (!isRecord(entry)) return UNPROVEN_PASSED_SECRET_MACS;
  return Object.hasOwn(entry, PASSED_SECRET_MACS) ? entry[PASSED_SECRET_MACS] : undefined;
}

export function passedSecretSendFailed(record: unknown, key: string): boolean {
  const member = rawPassedSecretMember(record, key);
  return isRecord(member) && member['fingerprint'] === DROPPED_PASSED_SECRET_MACS.fingerprint;
}
