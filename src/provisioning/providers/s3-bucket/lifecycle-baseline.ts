/**
 * Lifecycle reads are eventually consistent and flap old/new for seconds after a write; a stale
 * baseline makes `drift --revert` restore old rules.
 */
import { takeOncePerCapture } from '../../taken-write-notes.js';
import { memberReadFailure, reReadUntilSettled } from '../../settle-after-own-write.js';
import {
  deepSameValue,
  effectiveLifecycleConfiguration,
  type LifecycleFoldMode,
  lifecycleRuleRefused,
} from './lifecycle-fold.js';
import { listMatchesWithGeneratedIds } from './generated-ids.js';
import { coerceCfnNumber, isPlainObject } from './shared.js';

export const LIFECYCLE_BASELINE_REREAD_DELAYS_MS: readonly number[] = [500, 1000, 2000, 4000];

/** What S3 reads back after a Put that sends no TransitionDefaultMinimumObjectSize. */
export const LIFECYCLE_DEFAULT_TRANSITION_MIN_SIZE = 'all_storage_classes_128K';

const TDMOS_KEY = 'TransitionDefaultMinimumObjectSize';

export type LifecycleWrite = 'put' | 'delete';

/** Keyed by S3 client so per-call provider views share it. */
const lifecycleWrites = new WeakMap<object, Map<string, { write: LifecycleWrite; op: object }>>();

export function recordLifecycleWrite(
  provider: { s3Client: object },
  bucket: string,
  write: LifecycleWrite
): void {
  let writes = lifecycleWrites.get(provider.s3Client);
  if (writes === undefined) {
    writes = new Map();
    lifecycleWrites.set(provider.s3Client, writes);
  }
  writes.set(bucket, { write, op: provider });
}

export function takeLifecycleWrite(client: object, bucket: string): LifecycleWrite | undefined {
  return takeOncePerCapture('lifecycle', 'AWS::S3::Bucket', bucket, () => {
    const writes = lifecycleWrites.get(client);
    const noted = writes?.get(bucket);
    writes?.delete(bucket);
    return noted?.write;
  });
}

export function clearLifecycleWritesOf(provider: { s3Client: object }): void {
  const writes = lifecycleWrites.get(provider.s3Client);
  if (writes === undefined) return;
  for (const [bucket, noted] of writes) {
    if (noted.op === provider) writes.delete(bucket);
  }
}

export type DeclaredLifecycle =
  | { kind: 'absent'; onUnsettled?: () => void }
  | { kind: 'present'; expected: Record<string, unknown>; onUnsettled?: () => void };

export function declaredLifecycle(
  properties: unknown,
  mode: LifecycleFoldMode = 'visible'
): DeclaredLifecycle | undefined {
  if (!isPlainObject(properties)) return undefined;
  const config = properties['LifecycleConfiguration'];
  if (config == null) return { kind: 'absent' };
  if (!isPlainObject(config)) return undefined;
  const rules = config['Rules'];
  if (rules == null || (Array.isArray(rules) && rules.length === 0)) return { kind: 'absent' };
  if (!Array.isArray(rules) || !rules.every(isPlainObject)) return undefined;
  if (rules.some(lifecycleRuleRefused)) return undefined;
  const folded = effectiveLifecycleConfiguration(config, mode) as Record<string, unknown>;
  const expected = readbackShape(folded);
  return expected === undefined ? undefined : { kind: 'present', expected };
}

export function lifecycleSettleTarget(
  write: LifecycleWrite | undefined,
  properties: Record<string, unknown> | undefined,
  onUnsettled: () => void
): DeclaredLifecycle | undefined {
  if (write === 'delete') return { kind: 'absent', onUnsettled };
  if (write !== 'put' || properties === undefined || Object.keys(properties).length === 0) {
    return undefined;
  }
  const declared = declaredLifecycle(properties, 'sent');
  return declared?.kind === 'present' ? { ...declared, onUnsettled } : undefined;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const RULE_KEYS = new Set([
  'Id',
  'Status',
  'Prefix',
  'ExpirationInDays',
  'ExpirationDate',
  'ExpiredObjectDeleteMarker',
  'Transitions',
  'NoncurrentVersionExpiration',
  'NoncurrentVersionTransitions',
  'AbortIncompleteMultipartUpload',
  'Filter',
]);

class NotReadable extends Error {}

function num(value: unknown): number {
  const n = coerceCfnNumber(value);
  if (n === undefined) throw new NotReadable();
  return n;
}

function numbers(block: unknown, numeric: string[], other: string[] = []): Record<string, unknown> {
  if (!isPlainObject(block)) throw new NotReadable();
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(block)) {
    if (numeric.includes(key)) out[key] = num(value);
    else if (other.includes(key)) out[key] = value;
    else throw new NotReadable();
  }
  return out;
}

function readbackShape(config: Record<string, unknown>): Record<string, unknown> | undefined {
  try {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(config)) {
      if (key === TDMOS_KEY) {
        if (typeof value !== 'string') throw new NotReadable();
        out[key] = value;
      } else if (key === 'Rules') {
        out[key] = (value as Array<Record<string, unknown>>).map(readbackRule);
      } else {
        throw new NotReadable();
      }
    }
    return out;
  } catch (err) {
    if (err instanceof NotReadable) return undefined;
    throw err;
  }
}

function readbackRule(rule: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rule)) {
    if (!RULE_KEYS.has(key)) throw new NotReadable();
    switch (key) {
      case 'ExpirationInDays':
        // The applier sends a string here as a date, not a day count.
        if (typeof value !== 'number') throw new NotReadable();
        out[key] = value;
        break;
      case 'ExpirationDate':
        if (typeof value !== 'string' || !ISO_DATE.test(value)) throw new NotReadable();
        out[key] = value;
        break;
      case 'ExpiredObjectDeleteMarker':
        if (typeof value !== 'boolean') throw new NotReadable();
        out[key] = value;
        break;
      case 'Transitions':
        if (!Array.isArray(value)) throw new NotReadable();
        out[key] = value.map((t: unknown) => {
          const item = numbers(t, ['TransitionInDays'], ['StorageClass', 'TransitionDate']);
          const date = item['TransitionDate'];
          if (date !== undefined && (typeof date !== 'string' || !ISO_DATE.test(date))) {
            throw new NotReadable();
          }
          return item;
        });
        break;
      case 'NoncurrentVersionExpiration':
        out[key] = numbers(value, ['NoncurrentDays', 'NewerNoncurrentVersions']);
        break;
      case 'NoncurrentVersionTransitions':
        if (!Array.isArray(value)) throw new NotReadable();
        out[key] = value.map((t: unknown) =>
          numbers(t, ['TransitionInDays', 'NewerNoncurrentVersions'], ['StorageClass'])
        );
        break;
      case 'AbortIncompleteMultipartUpload':
        out[key] = numbers(value, ['DaysAfterInitiation']);
        break;
      case 'Filter':
        out[key] = numbers(
          value,
          ['ObjectSizeGreaterThan', 'ObjectSizeLessThan'],
          ['Prefix', 'TagFilters']
        );
        break;
      default:
        out[key] = value;
    }
  }
  if (
    out['ExpiredObjectDeleteMarker'] !== undefined &&
    (out['ExpirationInDays'] !== undefined || out['ExpirationDate'] !== undefined)
  ) {
    throw new NotReadable();
  }
  return out;
}

export function lifecycleReadIsAbsent(read: Record<string, unknown>): boolean {
  const rules = read['Rules'];
  return !Array.isArray(rules) || rules.length === 0;
}

export function lifecycleMatchesDeclared(
  read: Record<string, unknown>,
  expected: Record<string, unknown>
): boolean {
  const declaredSize = expected[TDMOS_KEY];
  const readSize = read[TDMOS_KEY];
  if (declaredSize !== undefined) {
    if (readSize !== declaredSize) return false;
  } else if (readSize !== undefined && readSize !== LIFECYCLE_DEFAULT_TRANSITION_MIN_SIZE) {
    return false;
  }
  const readRules = read['Rules'];
  const declaredRules = expected['Rules'];
  const restRead = withoutKeys(read, [TDMOS_KEY, 'Rules']);
  const restDeclared = withoutKeys(expected, [TDMOS_KEY, 'Rules']);
  if (!deepSameValue(restRead, restDeclared)) return false;
  return listMatchesWithGeneratedIds(declaredRules, readRules);
}

export function declaredLifecycleBaseline(
  expected: Record<string, unknown>
): Record<string, unknown> {
  return {
    [TDMOS_KEY]: expected[TDMOS_KEY] ?? LIFECYCLE_DEFAULT_TRANSITION_MIN_SIZE,
    ...withoutKeys(expected, [TDMOS_KEY]),
  };
}

/** After a delete, never record the configuration S3 may still be serving. */
export async function settleLifecycleRead(
  read: () => Promise<Record<string, unknown>>,
  declared: DeclaredLifecycle,
  delaysMs: readonly number[]
): Promise<Record<string, unknown> | undefined> {
  const settled = (answer: Record<string, unknown>): boolean =>
    declared.kind === 'absent'
      ? lifecycleReadIsAbsent(answer)
      : lifecycleMatchesDeclared(answer, declared.expected);
  const unsettled = (): Record<string, unknown> | undefined => {
    declared.onUnsettled?.();
    return declared.kind === 'present' ? declaredLifecycleBaseline(declared.expected) : undefined;
  };
  let answered = false;
  try {
    const outcome = await reReadUntilSettled(
      async () => {
        const answer = await read();
        answered = true;
        return answer;
      },
      settled,
      delaysMs
    );
    return outcome.settled ? outcome.answer : unsettled();
  } catch (err) {
    if (answered) return unsettled();
    if (declared.kind === 'present' && memberReadFailure(err) === 'failed') return unsettled();
    throw err;
  }
}

function withoutKeys(bag: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(bag)) {
    if (!keys.includes(key)) out[key] = value;
  }
  return out;
}

export function lifecycleSettled(
  name: string,
  desired: Record<string, unknown>,
  live: unknown
): boolean | undefined {
  if (name !== 'LifecycleConfiguration' || !isPlainObject(live)) return undefined;
  const declared = declaredLifecycle(desired);
  if (declared === undefined) return undefined;
  if (declared.kind === 'absent') return lifecycleReadIsAbsent(live);
  return lifecycleMatchesDeclared(live, declared.expected);
}
