import type { DeployEngine } from '../deploy-engine.js';
import type { StackState } from '../../types/state.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../secret-redaction/nested-stack/parameter-tables.js';
import { supersededJournalStampPending } from '../../types/state/superseded-journal-segments.js';
import type { CompletedOperation } from '../rollback-executor/types.js';
import { movedIdLeftForCleanup } from '../rollback-executor/plan/classify.js';

/**
 * Whether the cleanup may delete an id an unfinished deploy's journal goes back to by its record
 * alone. The success stamp is then saved before the first delete: a run killed between that delete
 * and the final save would let `cdkd rollback` take back a deleted id and delete the live one.
 */
export function stampsJournalBeforeCleanup(
  engine: Pick<DeployEngine, 'options' | 'journalSegmentsAtStart' | 'journalCheckpoint'>,
  state: Pick<StackState, 'supersededJournalSegments'>
): boolean {
  if (engine.options.parentStackInfo !== undefined) return false;
  // This deploy's own checkpoint, where its drop failed.
  if (engine.journalCheckpoint.timestamps.size > 0) return true;
  const segments = engine.journalSegmentsAtStart;
  return (
    supersededJournalStampPending(state, segments) &&
    segments!.some((segment) =>
      [...(segment.operations ?? []), ...(segment.failedOperations ?? [])].some(
        (op) =>
          op.resourceType === NESTED_STACK_RESOURCE_TYPE ||
          movedIdLeftForCleanup(op as CompletedOperation)
      )
    )
  );
}
