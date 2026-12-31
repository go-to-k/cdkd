import type { FailedOperation } from './types.js';
import {
  mergeLeftAttempts,
  setLeftAttempts,
  type KeysOrAll,
  type LeftAttempt,
} from '../../types/rollback-journal-left-attempts.js';
import { mentionsMask } from '../secret-redaction/recorded-secrecy.js';
import { appliedNothing, recreatesDeletedOld, replacementNeverSwapped } from './plan/failed-ops.js';
import { isTypeChangeOp } from './plan/classify.js';

/**
 * Whether AWS may hold what a failed op attempted under its record's own copy until a revert lands:
 * an update that applied something in place, not one whose attempt went to a replacement copy.
 * `siblings`: the failed ops of the op's own segment.
 */
export function mayHoldAttemptOnRecord(
  op: FailedOperation,
  siblings: readonly FailedOperation[]
): boolean {
  return (
    op.changeType === 'UPDATE' &&
    !appliedNothing(op) &&
    op.replacementAttempt === undefined &&
    op.replacementOrphaned === undefined &&
    op.oldDeletedBeforeCreate !== true &&
    !recreatesDeletedOld(op) &&
    !replacementNeverSwapped(op, siblings) &&
    !isTypeChangeOp(op)
  );
}

const differs = (a: unknown, b: unknown): boolean => JSON.stringify(a) !== JSON.stringify(b);

/** The keys the attempt may have sent: those it sent as changed, differ in, or masks on either side. */
function attemptKeys(op: FailedOperation): KeysOrAll {
  const tried = op.attemptedProperties;
  const was = op.previousState?.properties;
  if (tried === undefined || was === undefined) return '*';
  const keys = new Set(op.sentAsChanged ?? []);
  for (const key of new Set([...Object.keys(tried), ...Object.keys(was)])) {
    if (differs(tried[key], was[key]) || mentionsMask(tried[key]) || mentionsMask(was[key])) {
      keys.add(key);
    }
  }
  // An attempt naming no key may still have reset one: compare every key either side names.
  if (keys.size === 0)
    for (const key of [...Object.keys(tried), ...Object.keys(was)]) keys.add(key);
  return keys.size === 0 ? '*' : [...keys].sort();
}

export function leftAttemptOf(
  op: FailedOperation,
  siblings: readonly FailedOperation[]
): LeftAttempt | undefined {
  if (!mayHoldAttemptOnRecord(op, siblings)) return undefined;
  const physicalId = op.physicalId ?? op.previousState?.physicalId;
  if (typeof physicalId !== 'string' || physicalId === '') return undefined;
  const reads =
    Array.isArray(op.reads) && op.reads.every((id) => typeof id === 'string' && id !== '')
      ? [...new Set(op.reads)].sort()
      : '*';
  return {
    logicalId: op.logicalId,
    physicalId,
    resourceType: op.resourceType,
    ...(op.provisionedBy !== undefined && { provisionedBy: op.provisionedBy }),
    keys: attemptKeys(op),
    reads,
  };
}

/** The entries a run's left failed ops add for the older segments; `siblings`: their segment's. */
export const leftAttemptsOf = (
  ops: readonly FailedOperation[],
  siblings: readonly FailedOperation[] = ops
): LeftAttempt[] => ops.flatMap((op) => leftAttemptOf(op, siblings) ?? []);

/** Onto `older`, what removing `removed` leaves it: its entries, and those its left ops add. */
export function carryLeftAttempts(
  removed: { leftAttempts?: LeftAttempt[]; failedOperations?: FailedOperation[] },
  older: { leftAttempts?: LeftAttempt[] } | undefined,
  leftOps: readonly FailedOperation[] = removed.failedOperations ?? []
): void {
  if (older === undefined) return;
  setLeftAttempts(
    older,
    mergeLeftAttempts(
      older.leftAttempts,
      removed.leftAttempts,
      leftAttemptsOf(leftOps, removed.failedOperations ?? leftOps)
    )
  );
}
