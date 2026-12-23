import type { RollbackJournalSegment } from '../../types/rollback-journal.js';
import { splitImportedOps } from '../../types/rollback-journal.js';
import type { ResourceState, StackState } from '../../types/state.js';
import {
  isSegmentSupersededBySuccess,
  supersededJournalSegmentsOf,
} from '../../types/state/superseded-journal-segments.js';

/**
 * A deploy that did not finish saved the records it updated without a baseline: the earlier one is
 * only in its journal. A fresh read cannot stand in for it, as it holds what changed outside cdkd.
 */
export function journaledBaselines(
  state: Pick<StackState, 'resources' | 'supersededJournalSegments'>,
  segments: readonly RollbackJournalSegment[] | null | undefined
): Map<string, ResourceState> {
  const found = new Map<string, ResourceState>();
  if (!Array.isArray(segments)) return found;
  const stamp = supersededJournalSegmentsOf(state);
  const settled = new Set<string>();
  for (const segment of [...(segments as readonly RollbackJournalSegment[])].reverse()) {
    if (isSegmentSupersededBySuccess(stamp, segment) || !Array.isArray(segment.operations)) {
      continue;
    }
    const { replay, imported, displaced } = splitImportedOps(segment.operations, segment);
    for (const op of [...imported, ...displaced]) settled.add(op.logicalId);
    for (const op of replay.reverse()) {
      const { logicalId, previousState: before } = op;
      if (settled.has(logicalId) || !Object.hasOwn(state.resources, logicalId)) continue;
      const record = state.resources[logicalId]!;
      if (
        op.changeType !== 'UPDATE' ||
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
        found.set(logicalId, before);
      }
    }
  }
  return found;
}
