import { revertFailedHasNothingToDo } from '../deployment/deploy-engine/rollback/applied-nothing.js';
import type { RollbackJournalSegment } from '../types/rollback-journal.js';
import { isReadableBag, type StackState } from '../types/state.js';
import type { S3StateBackend } from './s3-state-backend.js';

export type EmptyConsumerReader = Pick<
  S3StateBackend,
  | 'listStacks'
  | 'getState'
  | 'loadRollbackJournal'
  | 'loadCreateTokenLedger'
  | 'lockUnderPrefix'
  | 'prefix'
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

/** The record alone cannot tell: a rollback also keeps what it could not undo beside it. */
async function sidecarsHoldNothing(
  backend: EmptyConsumerReader,
  stackName: string,
  region: string
): Promise<boolean> {
  const journal = await backend.loadRollbackJournal(stackName, region);
  if (!(journal?.segments ?? []).every(segmentHoldsNothing)) return false;
  const ledger = await backend.loadCreateTokenLedger(stackName, region);
  return Object.keys(ledger?.sent ?? {}).length === 0;
}

/**
 * A success deletes the journal, so a first segment of an initial deploy proves none succeeded.
 * `cdkd refactor` can also empty a record, and the resources it moved still use the import.
 */
async function neverDeployed(
  backend: EmptyConsumerReader,
  topLevelStack: string,
  region: string
): Promise<boolean> {
  const journal = await backend.loadRollbackJournal(topLevelStack, region);
  return journal?.segments[0]?.initialDeploy === true;
}

/** A nested stack is handed the imported value, and only the parent's record names the import. */
async function nestedStacksHoldNothing(
  backend: EmptyConsumerReader,
  stackName: string,
  region: string
): Promise<boolean> {
  const nested = (await backend.listStacks()).filter(
    (ref) => ref.stackName.startsWith(`${stackName}~`) && (ref.region ?? region) === region
  );
  const answers = await Promise.all(
    nested.map(async (ref) => {
      const got = await backend.getState(ref.stackName, region, { readOnly: true });
      if (got === null) return true;
      return (
        recordHoldsNothing(got.state) && (await sidecarsHoldNothing(backend, ref.stackName, region))
      );
    })
  );
  return answers.every(Boolean);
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
  // A parent's rollback drops its nested stacks' journals, so only the top-level one has the proof.
  const topLevelStack = stackName.split('~')[0]!;
  const locked = async (): Promise<boolean> =>
    (
      await Promise.all(
        [...new Set([stackName, topLevelStack])].map((name) =>
          backend.lockUnderPrefix(backend.prefix, name, region)
        )
      )
    ).some(Boolean);
  try {
    // Checked on both sides of the reads, so no deploy ran or started while they were made.
    if (await locked()) return false;
    if (!(await neverDeployed(backend, topLevelStack, region))) return false;
    if (!(await sidecarsHoldNothing(backend, stackName, region))) return false;
    if (!(await nestedStacksHoldNothing(backend, stackName, region))) return false;
    const latest = await backend.getState(stackName, region, { readOnly: true });
    if (latest !== null && !recordHoldsNothing(latest.state)) return false;
    return !(await locked());
  } catch {
    return false;
  }
}
