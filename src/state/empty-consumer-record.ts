import { revertFailedHasNothingToDo } from '../deployment/deploy-engine/rollback/applied-nothing.js';
import type { RollbackJournalSegment } from '../types/rollback-journal.js';
import { isReadableBag, type StackState } from '../types/state.js';
import type { S3StateBackend } from './s3-state-backend.js';

export type EmptyConsumerReader = Pick<
  S3StateBackend,
  'getState' | 'loadRollbackJournal' | 'lockUnderPrefix' | 'prefix'
>;

const isEmptyBag = (value: object): boolean =>
  isReadableBag(value) && Object.keys(value).length === 0;

const isEmptyList = (value: unknown): boolean =>
  value === undefined || (Array.isArray(value) && value.length === 0);

/** A resource-free stack still imports when an output reads the import, so outputs count too. */
function recordHoldsNothing(state: StackState): boolean {
  return (
    isEmptyBag(state.resources) &&
    isEmptyBag(state.outputs) &&
    (state.skippedOutputs === undefined || isEmptyBag(state.skippedOutputs)) &&
    isEmptyList(state.orphans) &&
    isEmptyList(state.supersededResources) &&
    isEmptyList(state.pendingMovesOut)
  );
}

/** CloudFormation keeps the import of a stack whose failed create was not rolled back. */
function segmentHoldsNothing(segment: RollbackJournalSegment): boolean {
  return (
    segment.reason === 'auto-rollback-clean' &&
    segment.operations.length === 0 &&
    (segment.failedOperations ?? []).every(revertFailedHasNothingToDo)
  );
}

/**
 * True when a consumer's record lists cross-stack reads but the stack holds nothing that uses
 * them: its first deploy failed and was rolled back. Anything unread or in progress answers false.
 */
export async function consumerHoldsNothing(
  backend: EmptyConsumerReader,
  stackName: string,
  region: string,
  state: StackState
): Promise<boolean> {
  if (!recordHoldsNothing(state)) return false;
  try {
    // Lock first, record last: a deploy that ends between the two reads has saved its resources.
    if (await backend.lockUnderPrefix(backend.prefix, stackName, region)) return false;
    const journal = await backend.loadRollbackJournal(stackName, region);
    if (journal !== null && !journal.segments.every(segmentHoldsNothing)) return false;
    const latest = await backend.getState(stackName, region, { readOnly: true });
    return latest === null || recordHoldsNothing(latest.state);
  } catch {
    return false;
  }
}
