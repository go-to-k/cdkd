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

type SegmentTest = (segment: RollbackJournalSegment) => boolean;

const segmentLeftNothing: SegmentTest = (segment) =>
  segment.operations.length === 0 &&
  (segment.failedOperations ?? []).every(revertFailedHasNothingToDo);

/** CloudFormation keeps the import of a stack whose failed create was not rolled back. */
const segmentRolledBack: SegmentTest = (segment) =>
  segment.reason === 'auto-rollback-clean' && segmentLeftNothing(segment);

/** What a rollback kept beside the record; `undefined` when it kept something. */
async function settledSidecars(
  backend: EmptyConsumerReader,
  stackName: string,
  region: string,
  settled: SegmentTest
): Promise<{ failedNested: string[] } | undefined> {
  const segments = (await backend.loadRollbackJournal(stackName, region))?.segments ?? [];
  if (!segments.every(settled)) return undefined;
  const ledger = await backend.loadCreateTokenLedger(stackName, region);
  if (Object.keys(ledger?.sent ?? {}).length > 0) return undefined;
  return { failedNested: failedNestedStacks(stackName, segments) };
}

export function failedNestedStacks(
  stackName: string,
  segments: readonly RollbackJournalSegment[]
): string[] {
  return segments
    .flatMap((segment) => segment.failedOperations ?? [])
    .filter((op) => op.resourceType === 'AWS::CloudFormation::Stack')
    .map((op) => `${stackName}~${op.logicalId}`);
}

/**
 * A success deletes the journal, so a first segment of an initial deploy proves none succeeded.
 * `cdkd refactor` can also empty a record, and the resources it moved still use the import.
 */
async function neverDeployed(
  backend: EmptyConsumerReader,
  topLevelStack: string,
  region: string,
  record: { state: StackState } | null
): Promise<boolean> {
  // A success stamps the journal it supersedes, for the case where deleting it then fails.
  if (record === null || !isEmptyList(record.state.supersededJournalSegments)) return false;
  const segments = (await backend.loadRollbackJournal(topLevelStack, region))?.segments ?? [];
  return segments[0]?.initialDeploy === true && segments.every(segmentRolledBack);
}

/**
 * The first nested stack that holds something. It is handed the imported value, and only the
 * parent's record names the import. One whose record was never saved is named by its parent's
 * journal only.
 */
export async function nestedStackHolding(
  backend: EmptyConsumerReader,
  stackName: string,
  region: string,
  failedNested: readonly string[],
  settled: SegmentTest = segmentLeftNothing
): Promise<string | undefined> {
  const listed = (await backend.listStacks(`${stackName}~`))
    .filter((ref) => ref.stackName.startsWith(`${stackName}~`) && (ref.region ?? region) === region)
    .map((ref) => ref.stackName);
  const seen = new Set([...listed, ...failedNested]);
  // Iterating a Set also visits the names added on the way.
  for (const nested of seen) {
    const got = await backend.getState(nested, region, { readOnly: true });
    if (got !== null && !recordHoldsNothing(got.state)) return nested;
    const sidecars = await settledSidecars(backend, nested, region, settled);
    if (sidecars === undefined) return nested;
    for (const name of sidecars.failedNested) seen.add(name);
  }
  return undefined;
}

/**
 * True when a consumer's record lists cross-stack reads but the stack holds nothing that uses
 * them: its first deploy failed and was rolled back. Anything unread or in progress answers false.
 */
export async function consumerHoldsNothing(
  backend: EmptyConsumerReader,
  stackName: string,
  region: string,
  record: { state: StackState; etag: string }
): Promise<boolean> {
  if (!recordHoldsNothing(record.state)) return false;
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
    // The lock on both sides and the unchanged record: no deploy ran while these reads were made.
    if (await locked()) return false;
    const topLevel =
      topLevelStack === stackName
        ? record
        : await backend.getState(topLevelStack, region, { readOnly: true });
    if (!(await neverDeployed(backend, topLevelStack, region, topLevel))) return false;
    const sidecars = await settledSidecars(backend, stackName, region, segmentRolledBack);
    if (sidecars === undefined) return false;
    const holding = await nestedStackHolding(
      backend,
      stackName,
      region,
      sidecars.failedNested,
      segmentRolledBack
    );
    if (holding !== undefined) return false;
    const latest = await backend.getState(stackName, region, { readOnly: true });
    if (latest !== null && latest.etag !== record.etag) return false;
    return !(await locked());
  } catch {
    return false;
  }
}
