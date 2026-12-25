import type { SecretResend } from '../types/state/resource-state.js';
import type { ResourceState } from '../types/state.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** What `key` is marked with: AWS may not hold the secret the template gives it. */
export function secretResendOf(record: unknown, key: string): SecretResend | undefined {
  const field = isRecord(record) ? record['secretResends'] : undefined;
  if (!isRecord(field) || !Object.hasOwn(field, key)) return undefined;
  const mark = field[key];
  if (!isRecord(mark)) return { move: 'unknown' };
  const { producers } = mark;
  return {
    move: mark['move'] === 'moved' ? 'moved' : 'unknown',
    ...(Array.isArray(producers) &&
      producers.length > 0 &&
      producers.every((id) => typeof id === 'string') && { producers }),
  };
}

/**
 * `record` with `marks`, so that the next deploy sends those keys or names them. One an earlier run
 * left is not undone with what this run did.
 */
export function withSecretResends(
  record: ResourceState,
  marks: Iterable<readonly [string, SecretResend]>
): ResourceState {
  const next: Record<string, SecretResend> = {};
  for (const [key, mark] of marks) {
    const earlier = secretResendOf(record, key);
    next[key] =
      earlier === undefined
        ? mark
        : { move: earlier.move === 'moved' || mark.move === 'moved' ? 'moved' : 'unknown' };
  }
  return Object.keys(next).length === 0
    ? record
    : { ...record, secretResends: { ...record.secretResends, ...next } };
}

/** `record` without the marks `drop` names. */
export function withoutSecretResends<R extends { secretResends?: unknown }>(
  record: R,
  drop: (key: string) => boolean = () => true
): R {
  const field = record.secretResends;
  if (field === undefined) return record;
  const entries = isRecord(field) ? Object.entries(field) : [];
  const left = entries.filter(([key]) => !drop(key));
  if (entries.length > 0 && left.length === entries.length) return record;
  const { secretResends: _marks, ...rest } = record;
  return (left.length > 0 ? { ...rest, secretResends: Object.fromEntries(left) } : rest) as R;
}

/** `record` without the marks whose producers are all in `restored`, except those `kept` names. */
export function withoutRestoredResends<R extends { secretResends?: unknown }>(
  record: R,
  restored: ReadonlySet<string>,
  kept: (key: string) => boolean = () => false
): R {
  return withoutSecretResends(record, (key) => {
    if (kept(key)) return false;
    const producers = secretResendOf(record, key)?.producers;
    return producers !== undefined && producers.every((id) => restored.has(id));
  });
}
