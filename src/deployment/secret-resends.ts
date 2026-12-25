import { unsettledPropertiesOf, withUnsettledProperties } from '../state/unsettled-properties.js';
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

/** The marks this process wrote where the record had none. */
const ownMarks = new WeakSet<object>();

/**
 * `record` with `marks`, so that the next deploy sends those keys or names them. One an earlier run
 * left is not undone with what this run did; two of this run are undone with the producers of both.
 */
export function withSecretResends(
  record: ResourceState,
  marks: Iterable<readonly [string, SecretResend]>
): ResourceState {
  const next: Record<string, SecretResend> = {};
  for (const [key, mark] of marks) {
    const earlier = secretResendOf(record, key);
    const own = earlier === undefined || ownMarks.has(record.secretResends?.[key] ?? {});
    const producers = own && mark.producers && (earlier ? earlier.producers : []);
    next[key] = {
      move: earlier?.move === 'moved' || mark.move === 'moved' ? 'moved' : 'unknown',
      ...(producers && { producers: [...new Set([...producers, ...mark.producers!])].sort() }),
    };
    if (own) ownMarks.add(next[key]);
  }
  return Object.keys(next).length === 0
    ? record
    : { ...record, secretResends: { ...record.secretResends, ...next } };
}

/** Every nested stack has it, and one left unsettled is sent again. */
const RUN_AGAIN_KEY = 'TemplateURL';

/** Whether one of `resources`, or one of a nested stack among them, is still owed a secret. */
export function owesSecret(resources: Readonly<Record<string, ResourceState>>): boolean {
  return Object.values(resources).some(
    (record) =>
      record?.secretResends !== undefined ||
      (record?.resourceType === 'AWS::CloudFormation::Stack' &&
        unsettledPropertiesOf(record).has(RUN_AGAIN_KEY))
  );
}

/** The row of a nested stack that owes a secret: the next deploy runs it, for this or its own mark. */
export function runAgainForOwed(record: ResourceState): ResourceState {
  return withUnsettledProperties(record, [RUN_AGAIN_KEY]);
}

/** Whether `key` is unsettled only to make the next deploy run a nested stack: no provider marks it. */
export const isRunAgainKey = (resourceType: string, key: string): boolean =>
  resourceType === 'AWS::CloudFormation::Stack' && key === RUN_AGAIN_KEY;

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
