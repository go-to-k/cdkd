import type { ResourceState } from '../types/state.js';

/** Must be an object under a name no parameter can spell, so older cdkd never reads it as a MAC. */
export const PASSED_SECRET_MACS = 'cdkd:passed';

/**
 * Replaces the MACs of a key a failed update sent: AWS may hold the old value or the new one, so
 * the key counts as changed until a deploy sends it again.
 */
export const RESEND_PASSED_SECRET_MACS: Readonly<{ fingerprint: string }> = Object.freeze({
  fingerprint: 'cdkd:resend',
});

/**
 * For a key no update sent since one of `producers` may have returned another value. A rollback that
 * restores them all removes the mark; with an empty list only a send does.
 */
export function resendPassedSecretMacs(producers?: readonly string[]): {
  fingerprint: string;
  producers?: string[];
} {
  return {
    ...RESEND_PASSED_SECRET_MACS,
    ...(producers !== undefined && { producers: [...producers].sort() }),
  };
}

/** `record` with `keys` marked, so that the next deploy sends them or names them. */
export function withResendMarks(record: ResourceState, keys: Iterable<string>): ResourceState {
  const macs: Record<string, Record<string, unknown>> = { ...record.noEchoValueMacs };
  for (const key of keys) {
    const marked = passedSecretSendFailed(record, key) && !owedPassedSecret(record, key);
    macs[key] = {
      ...(Object.hasOwn(macs, key) && macs[key]),
      [PASSED_SECRET_MACS]: resendPassedSecretMacs(marked ? undefined : []),
    };
  }
  return { ...record, noEchoValueMacs: macs } as ResourceState;
}

/** `record` without the marks whose producers are all in `restored`. */
export function withoutRestoredResends<R extends { noEchoValueMacs?: unknown }>(
  record: R,
  restored: ReadonlySet<string>
): R {
  const macs = record.noEchoValueMacs;
  if (!isRecord(macs)) return record;
  const isRestored = (entry: unknown): boolean => {
    const member = isRecord(entry) ? entry[PASSED_SECRET_MACS] : undefined;
    const producers = isRecord(member) ? member['producers'] : undefined;
    return (
      Array.isArray(producers) &&
      producers.length > 0 &&
      producers.every((id) => typeof id === 'string' && restored.has(id))
    );
  };
  const entries = Object.entries(macs);
  if (!entries.some(([, entry]) => isRestored(entry))) return record;
  const left = entries.flatMap(([key, entry]) => {
    if (!isRestored(entry)) return [[key, entry] as const];
    const { [PASSED_SECRET_MACS]: _mark, ...rest } = entry as Record<string, unknown>;
    return Object.keys(rest).length > 0 ? [[key, rest] as const] : [];
  });
  const { noEchoValueMacs: _macs, ...without } = record;
  return (
    left.length > 0 ? { ...without, noEchoValueMacs: Object.fromEntries(left) } : without
  ) as R;
}

/**
 * Replaces MACs that prove nothing, where no send failed. Reads as malformed, so the key never looks
 * like one that had none (which gets backfilled), nor as changed.
 */
export const DROPPED_PASSED_SECRET_MACS: Readonly<{ fingerprint: string }> = Object.freeze({
  fingerprint: 'cdkd:dropped',
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Whether `key` is marked for a value that may have moved, which is no proof that it did. */
export function owedPassedSecret(record: unknown, key: string): boolean {
  const member = rawPassedSecretMember(record, key);
  return isRecord(member) && Array.isArray(member['producers']);
}

export function rawPassedSecretMember(record: unknown, key: string): unknown {
  if (!isRecord(record)) return undefined;
  const field = record['noEchoValueMacs'];
  if (!isRecord(field) || !Object.hasOwn(field, key)) return undefined;
  const entry = field[key];
  if (!isRecord(entry)) return DROPPED_PASSED_SECRET_MACS;
  return Object.hasOwn(entry, PASSED_SECRET_MACS) ? entry[PASSED_SECRET_MACS] : undefined;
}

export function passedSecretSendFailed(record: unknown, key: string): boolean {
  const member = rawPassedSecretMember(record, key);
  return isRecord(member) && member['fingerprint'] === RESEND_PASSED_SECRET_MACS.fingerprint;
}
