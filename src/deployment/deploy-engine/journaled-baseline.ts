import type { RollbackJournalSegment } from '../../types/rollback-journal.js';
import { splitImportedOps } from '../../types/rollback-journal.js';
import type { ResourceState, StackState } from '../../types/state.js';
import {
  isSegmentSupersededBySuccess,
  supersededJournalSegmentsOf,
} from '../../types/state/superseded-journal-segments.js';

export interface JournaledBaseline {
  record: ResourceState;
  /** What the resource was sent or held after it: a key one of them changed is no longer its own. */
  later: readonly Record<string, unknown>[];
}

/**
 * A deploy that did not finish saved the records it updated without a baseline: the earlier one is
 * only in its journal. A fresh read cannot stand in for it, as it holds what changed outside cdkd.
 */
export function journaledBaselines(
  state: Pick<StackState, 'resources' | 'supersededJournalSegments'>,
  segments: readonly RollbackJournalSegment[] | null | undefined
): Map<string, JournaledBaseline> {
  const found = new Map<string, JournaledBaseline>();
  if (!Array.isArray(segments)) return found;
  const stamp = supersededJournalSegmentsOf(state);
  const settled = new Set<string>();
  const laterOf = new Map<string, Record<string, unknown>[]>();
  const noteLater = (logicalId: string, bag: Record<string, unknown> | undefined): void => {
    if (bag !== undefined) laterOf.set(logicalId, [...(laterOf.get(logicalId) ?? []), bag]);
  };
  for (const segment of [...(segments as readonly RollbackJournalSegment[])].reverse()) {
    if (isSegmentSupersededBySuccess(stamp, segment) || !Array.isArray(segment.operations)) {
      continue;
    }
    const failedOps = Array.isArray(segment.failedOperations) ? segment.failedOperations : [];
    // A failed replacement journals both; settling its create can drop the marks below.
    const failedAs = (changeType: 'CREATE' | 'UPDATE'): Set<string> =>
      new Set(failedOps.filter((op) => op.changeType === changeType).map((op) => op.logicalId));
    const [created, updated] = [failedAs('CREATE'), failedAs('UPDATE')];
    for (const op of failedOps) {
      const oldDeleted =
        op.oldDeletedBeforeCreate === true ||
        op.replacedResourceDeleted === true ||
        op.pendingReplacementOf?.deleted === true ||
        op.replacementOrphaned === 'delete-first';
      // The old resource is still there and unchanged: the bag went to the copy beside it.
      const besideOld =
        (created.has(op.logicalId) && updated.has(op.logicalId)) ||
        op.replacedPhysicalId !== undefined ||
        op.pendingReplacementOf !== undefined ||
        op.replacementOrphaned === 'create-first';
      if (oldDeleted || (op.changeType !== 'UPDATE' && !besideOld)) {
        settled.add(op.logicalId);
      } else if (!besideOld && !settled.has(op.logicalId)) {
        noteLater(op.logicalId, op.attemptedProperties);
      }
    }
    const { replay, imported, displaced } = splitImportedOps(segment.operations, segment);
    for (const op of [...imported, ...displaced]) settled.add(op.logicalId);
    for (const op of replay.reverse()) {
      const { logicalId, previousState: before } = op;
      if (settled.has(logicalId) || !Object.hasOwn(state.resources, logicalId)) continue;
      const record = state.resources[logicalId]!;
      if (
        op.changeType !== 'UPDATE' ||
        op.wasReplaced === true ||
        op.oldDeletedBeforeCreate === true ||
        before === undefined ||
        record.observedProperties !== undefined ||
        record.observedBaselineRefused === true ||
        before.observedBaselineRefused === true ||
        before.physicalId !== record.physicalId ||
        before.resourceType !== record.resourceType
      ) {
        settled.add(logicalId);
      } else if (before.observedProperties !== undefined) {
        settled.add(logicalId);
        found.set(logicalId, {
          record: before,
          later: [record.properties ?? {}, ...(laterOf.get(logicalId) ?? [])],
        });
      } else {
        noteLater(logicalId, before.properties ?? {});
      }
    }
  }
  return found;
}
