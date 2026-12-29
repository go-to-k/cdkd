import type { FailedOperation } from './types.js';
import { attemptReader, depsOf, stringLeaves, type AttemptSource } from './moved-id-readers.js';
import type { LeftLiveReader, LeftLiveReaders } from './replay-moved-id-cleanup.js';

const isReadList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((id) => typeof id === 'string' && id !== '');

/**
 * What a failed UPDATE AWS may hold reads until its revert lands in this rollback: its journaled
 * `reads` (unknown without them), and any id its sent leaves spell. Only that landed revert removes it.
 */
export function attemptReadsReader(
  op: AttemptSource & Pick<FailedOperation, 'reads'>,
  heldByRun = false
): LeftLiveReader | undefined {
  if (op.changeType !== 'UPDATE') return undefined;
  const attempt = attemptReader(op, heldByRun);
  if (attempt === undefined) return undefined;
  const known = isReadList(op.reads);
  return {
    ...attempt,
    revertOf: op,
    record: { ...attempt.record, dependencies: known ? [...op.reads!] : [] },
    ...(!known && { readsUnknown: true as const }),
  };
}

/** Whether an attempt's sent leaves spell `physicalId`. */
export const attemptSpells = (reader: LeftLiveReader, physicalId: string): boolean =>
  physicalId.trim() !== '' &&
  stringLeaves(reader.record.properties).some((leaf) => leaf.includes(physicalId));

/**
 * Whether an attempt-reads entry holds a delete of `logicalId`'s copy. A revert this run sends only
 * after that resource's step (`scheduleLateReverts`) restores a record reading it: holding the
 * step for the revert would hold both for good.
 */
export const attemptHolds = (r: LeftLiveReader, logicalId: string): boolean =>
  r.revertOf !== undefined &&
  !(r.scheduled === true && depsOf(r.revertOf.previousState).includes(logicalId));

/**
 * Failed ops whose revert this run sends after the completed replay's steps it waits on. Their
 * entries keep holding everything else, and all of it again once a pass leaves them unreverted.
 */
export function scheduleLateReverts(
  leftLive: LeftLiveReaders,
  ops: readonly Pick<FailedOperation, 'logicalId'>[]
): void {
  const ids = new Set(ops.map((op) => op.logicalId));
  for (const r of leftLive)
    if (r.revertOf !== undefined && ids.has(r.logicalId)) r.scheduled = true;
}

/** A pass that reached `op` and left it unreverted: its entries hold every read again. */
export function unscheduleRevert(
  leftLive: LeftLiveReaders,
  op: Pick<FailedOperation, 'logicalId'>
): void {
  for (const r of leftLive)
    if (r.revertOf !== undefined && r.logicalId === op.logicalId) delete r.scheduled;
}

/** An attempt-reads entry as the copy it names: the failed op's resource, reading what it sent. */
export const attemptCopy = (reader: LeftLiveReader): LeftLiveReader => ({
  logicalId: reader.logicalId,
  record: {
    ...reader.record,
    properties: reader.revertOf?.attemptedProperties ?? reader.record.properties,
    ...(reader.revertOf?.provisionedBy !== undefined && {
      provisionedBy: reader.revertOf.provisionedBy,
    }),
  },
  ...(reader.readsUnknown === true && { readsUnknown: true as const }),
});
