import { revertFailedHasNothingToDo } from '../deployment/deploy-engine/rollback/applied-nothing.js';
import { isNameIntentBase } from '../provisioning/providers/create-token-ledger.js';
import type { RollbackJournalSegment } from '../types/rollback-journal.js';
import type { StackState } from '../types/state.js';
import { isEmptyList, recordHoldsNothing } from './record-holds-nothing.js';
import type { S3StateBackend } from './s3-state-backend.js';

export type EmptyConsumerReader = Pick<
  S3StateBackend,
  | 'listStacks'
  | 'getState'
  | 'listNestedStackNames'
  | 'loadRollbackJournal'
  | 'loadCreateTokenLedger'
  | 'lockUnderPrefix'
  | 'prefix'
>;

type SegmentTest = (segment: RollbackJournalSegment) => boolean;

const segmentLeftNothing: SegmentTest = (segment) =>
  segment.operations.length === 0 &&
  (segment.failedOperations ?? []).every(revertFailedHasNothingToDo);

/** CloudFormation keeps the import of a stack whose failed create was not rolled back. */
const segmentRolledBack: SegmentTest = (segment) =>
  segment.reason === 'auto-rollback-clean' && segmentLeftNothing(segment);

/** No rollback or lookup is left to do for what the stack's journal and token ledger name. */
async function sidecarsSettled(
  backend: EmptyConsumerReader,
  stackName: string,
  region: string,
  settled: SegmentTest
): Promise<boolean> {
  const segments = (await backend.loadRollbackJournal(stackName, region))?.segments ?? [];
  if (!segments.every(settled)) return false;
  const ledger = await backend.loadCreateTokenLedger(stackName, region);
  return Object.keys(ledger?.sent ?? {}).length === 0;
}

/** What an earlier deploy of a stack left although its record holds nothing. */
export type EmptyRecordLeftover =
  /**
   * The command that settles it: `rollback --revert-failed`; `destroy -e`, which deletes by create
   * token; or `deploy`, the only one that works without a record.
   */
  | { settle: 'rollback' | 'destroy' | 'deploy' }
  /** Creates by name with no recorded result. The holder of a name may be CloudFormation's own. */
  | { names: string[] }
  | { nested: string };

export async function emptyRecordLeftover(
  backend: EmptyConsumerReader,
  stackName: string,
  region: string,
  hasRecord: boolean
): Promise<EmptyRecordLeftover | undefined> {
  const [journal, ledger, nested] = await Promise.all([
    backend.loadRollbackJournal(stackName, region),
    backend.loadCreateTokenLedger(stackName, region),
    nestedStackHolding(backend, stackName, region),
  ]);
  const segments = journal?.segments ?? [];
  const sent = Object.values(ledger?.sent ?? {});
  const names = sent.filter((entry) => isNameIntentBase(entry.base)).map((entry) => entry.token);
  if (!segments.every(segmentLeftNothing)) {
    // Without a record, the rollback refuses a create whose id nothing recorded.
    const refused =
      !hasRecord &&
      segments.some((segment) =>
        (segment.failedOperations ?? []).some((op) => op.changeType === 'CREATE' && !op.physicalId)
      );
    if (!refused) return { settle: 'rollback' };
    return names.length > 0 ? { names } : { settle: 'deploy' };
  }
  if (sent.length > names.length && hasRecord) return { settle: 'destroy' };
  if (names.length > 0) return { names };
  if (sent.length > 0) return { settle: 'deploy' };
  return nested === undefined ? undefined : { nested };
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
 * parent's record names the import.
 */
export async function nestedStackHolding(
  backend: EmptyConsumerReader,
  stackName: string,
  region: string,
  settled: SegmentTest = segmentLeftNothing
): Promise<string | undefined> {
  for (const nested of await backend.listNestedStackNames(stackName, region)) {
    const got = await backend.getState(nested, region, { readOnly: true });
    if (got !== null && !recordHoldsNothing(got.state)) return nested;
    if (!(await sidecarsSettled(backend, nested, region, settled))) return nested;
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
    if (!(await sidecarsSettled(backend, stackName, region, segmentRolledBack))) return false;
    const holding = await nestedStackHolding(backend, stackName, region, segmentRolledBack);
    if (holding !== undefined) return false;
    const latest = await backend.getState(stackName, region, { readOnly: true });
    if (latest !== null && latest.etag !== record.etag) return false;
    return !(await locked());
  } catch {
    return false;
  }
}
