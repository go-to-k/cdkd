import type { RollbackJournalSegment } from '../types/rollback-journal.js';
import { splitImportedOps } from '../types/rollback-journal.js';
import { NESTED_PENDING_PARENT_REASON } from './nested-child-journal.js';
import { appliedNothing } from './deploy-engine/rollback/applied-nothing.js';
import type { FailedOperation } from './rollback-executor/types.js';
import { mayHaveChangedARecord, NESTED_STACK_TYPE } from './unfinished-nested-children.js';

export interface NestedChildFailedOps {
  /** Nested stacks whose failed update the child's revert undoes, by the segment that names them. */
  rows: Map<RollbackJournalSegment, FailedOperation[]>;
  /** What the child's revert does not undo although AWS may hold the failed deploy's values. */
  left: FailedOperation[];
}

/**
 * The failed operations of one run in a nested stack's journal, newest attempt first. An attempt
 * that succeeded, or a later operation on the same resource, settled the older failure.
 */
export function nestedChildFailedOps(
  segments: readonly RollbackJournalSegment[]
): NestedChildFailedOps {
  const rows: NestedChildFailedOps['rows'] = new Map();
  const left: FailedOperation[] = [];
  const settled = new Set<string>();
  for (const segment of [...segments].reverse()) {
    if (segment.reason === NESTED_PENDING_PARENT_REASON) break;
    for (const op of segment.operations ?? []) settled.add(op.logicalId);
    for (const op of splitImportedOps(segment.failedOperations ?? [], segment).replay) {
      if (settled.has(op.logicalId)) continue;
      settled.add(op.logicalId);
      if (op.resourceType === NESTED_STACK_TYPE && op.changeType === 'UPDATE') {
        if (!appliedNothing(op)) rows.set(segment, [...(rows.get(segment) ?? []), op]);
      } else if (mayHaveChangedARecord(op)) {
        left.push(op);
      }
    }
  }
  return { rows, left };
}
