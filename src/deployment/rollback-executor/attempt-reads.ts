import type { CompletedOperation, FailedOperation } from './types.js';
import type { ResourceState } from '../../types/state.js';
import { unsettledItemsOf, unsettledPropertiesOf } from '../../state/unsettled-properties.js';
import { attemptReader, depsOf, stringLeaves, type AttemptSource } from './moved-id-readers.js';
import type { LeftLiveReader } from './replay-moved-id-cleanup.js';

const isReadList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((id) => typeof id === 'string' && id !== '');

/**
 * What a failed UPDATE AWS may hold reads until its revert lands in this rollback: its journaled
 * `reads` (unknown without them), and any id its sent leaves spell. Only that landed revert removes it.
 */
export function attemptReadsReader(
  op: AttemptSource & Pick<FailedOperation, 'reads' | 'orderingOnly'>,
  heldByRun = false,
  journaled: readonly JournaledCopy[] = []
): LeftLiveReader | undefined {
  if (op.changeType !== 'UPDATE') return undefined;
  const mayHold =
    heldByRun ||
    op.acceptedWrite === true ||
    op.ownUpdateMarked === true ||
    op.pendingCloudControlRequest !== undefined;
  if (!mayHold) return undefined;
  // Its sent leaves that differ from the old record; none still reads what `reads` journaled.
  const sent = attemptReader(op, true)?.record.properties ?? {};
  const known = isReadList(op.reads);
  const ordering = isReadList(op.orderingOnly) ? op.orderingOnly : [];
  const leaves = stringLeaves(sent);
  // A copy only the journal names, spelled: a re-run must hold it once the journal has gone.
  const spells = [
    ...new Set(
      journaled
        .filter((c) => c.logicalId !== op.logicalId && leaves.some((l) => l.includes(c.physicalId)))
        .map((c) => c.logicalId)
    ),
  ];
  return {
    logicalId: op.logicalId,
    attempt: true,
    revertOf: op,
    record: {
      physicalId: typeof op.physicalId === 'string' ? op.physicalId : '',
      resourceType: op.resourceType,
      properties: sent,
      dependencies: known ? op.reads!.filter((id) => !ordering.includes(id)) : [],
    },
    ...(!known && { readsUnknown: true as const }),
    ...(spells.length > 0 && { spells }),
  };
}

export type JournaledCopy = { logicalId: string; physicalId: string };

/** Every copy the journal's ops name: the ids they made, and those their old records held. */
export const journaledCopiesOf = (
  segments: readonly {
    operations: readonly CompletedOperation[];
    failedOperations?: readonly FailedOperation[] | undefined;
  }[]
): JournaledCopy[] =>
  segments
    .flatMap((s) => [...s.operations, ...(s.failedOperations ?? [])])
    .flatMap((op) =>
      [op.physicalId, op.previousState?.physicalId]
        .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
        .map((physicalId) => ({ logicalId: op.logicalId, physicalId }))
    );

/** Whether an attempt's sent leaves spell `physicalId`. */
export const attemptSpells = (reader: LeftLiveReader, physicalId: string): boolean =>
  physicalId.trim() !== '' &&
  stringLeaves(reader.record.properties).some((leaf) => leaf.includes(physicalId));

/** Whether an entry is an attempt's reads: it holds until that attempt's revert lands, never sooner. */
export const attemptHolds = (r: LeftLiveReader): boolean => r.revertOf !== undefined;

/** Whether a reverted record carries no name or item its revert left unproven. */
export const noneUnsettled = (record: ResourceState | undefined): boolean =>
  unsettledPropertiesOf(record).size === 0 && unsettledItemsOf(record).size === 0;

/**
 * An attempt-reads entry as the copy it names: the failed op's resource, reading what it sent,
 * including each logical id one of whose known copies (`copies`) a sent value spells.
 */
export const attemptCopy = (
  reader: LeftLiveReader,
  copies: ReadonlyMap<string, ReadonlySet<string>>
): LeftLiveReader => {
  const spelled = [...copies]
    .filter(
      ([id, ids]) => id !== reader.logicalId && [...ids].some((p) => attemptSpells(reader, p))
    )
    .map(([id]) => id);
  return {
    logicalId: reader.logicalId,
    record: {
      ...reader.record,
      properties: reader.revertOf?.attemptedProperties ?? reader.record.properties,
      dependencies: [...new Set([...depsOf(reader.record), ...spelled, ...(reader.spells ?? [])])],
      ...(reader.revertOf?.provisionedBy !== undefined && {
        provisionedBy: reader.revertOf.provisionedBy,
      }),
    },
    ...(reader.readsUnknown === true && { readsUnknown: true as const }),
  };
};
