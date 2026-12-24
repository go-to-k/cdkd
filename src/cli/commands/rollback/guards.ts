import { plainOrDescribed } from '../../../utils/pasteable-command.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { verboseAwareText } from '../../../utils/aws-failure-text.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { NESTED_PENDING_PARENT_REASON } from '../../../deployment/nested-child-journal.js';
import {
  describeRegionValueKind,
  isReadableBag,
  type StackState,
  type LockInfo,
} from '../../../types/state.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { isLockInfoExpired } from '../../../state/lock-manager.js';
import { STATE_REGION_DIVERGED } from '../../../state/malformed-resources-bag.js';
import { backendErrorText, safe, safeStack } from './render.js';
import {
  malformedJournalText,
  stateForJournalParseFailure,
} from '../../../deployment/unsettled-key-holds.js';

/**
 * Refuse all arms unless the record lists no resources and no proven orphan exists: NotFound in
 * the wrong region reads as gone and orphans live resources.
 */
export function refuseDivergentRecordRegionForRollback(
  state: StackState,
  stackName: string,
  keyRegion: string,
  divergentBodyRegion: unknown,
  provenOrphans: number
): void {
  if (divergentBodyRegion === undefined) return;
  const resourceCount = isReadableBag(state.resources)
    ? Object.keys(state.resources).length
    : undefined;
  if (resourceCount === 0 && provenOrphans === 0) return;
  const lists =
    resourceCount === undefined
      ? 'its resources map cannot be read'
      : resourceCount > 0
        ? `it still lists ${resourceCount} resource${resourceCount === 1 ? '' : 's'}`
        : `its journal holds ${provenOrphans} failed create${provenOrphans === 1 ? '' : 's'} ` +
          `whose resource the rollback would delete`;
  throw markNonRetryable(
    new CdkdError(
      `cdkd will not roll back ${plainOrDescribed(stackName, 'stack name')} ` +
        `(${plainOrDescribed(keyRegion, 'region')}): the state record ` +
        `read from that region's key carries a 'region' of its own ` +
        `(${describeRegionValueKind(divergentBodyRegion)}) that is not the key's, and ${lists} — ` +
        `so cdkd cannot tell which region they are in. cdkd stamps the key's region into every ` +
        `record it writes, so this record was not written by cdkd. The replay would issue every ` +
        `delete and revert against the key's region; if the record's own region is the honest ` +
        `half, each delete comes back not-found, which the replay reads as ALREADY DELETED — it ` +
        `would report the resource rolled back, drop it from the record, and leave it standing ` +
        `in the other region. Nothing was changed. ` +
        verboseAwareText(
          "Re-run with --verbose to see what the record's region field holds, ",
          "The debug output shows what the record's region field holds; "
        ) +
        `repair that field to match the key it is stored under, ` +
        `and run the rollback again.`,
      STATE_REGION_DIVERGED
    )
  );
}

export function divergedDuringRollbackMessage(divergentBodyRegion: unknown): string {
  return (
    `the state record was rewritten during this rollback, and the rewrite carries a 'region' ` +
    `of its own (${describeRegionValueKind(divergentBodyRegion)}) that is not the region of its ` +
    `key, so cdkd did not write over it`
  );
}

export async function declineRefusedRewrite(
  stateBackend: Pick<S3StateBackend, 'getState'>,
  stackName: string,
  region: string,
  refusal: unknown,
  logger: { warn: (message: string) => void },
  started = true
): Promise<{ reason: string; remedy: string }> {
  const reverted = started
    ? 'The resource was reverted in AWS.'
    : 'No step of the rollback has run.';
  const fresh = await stateBackend.getState(stackName, region).catch(() => undefined);
  if (fresh?.divergentBodyRegion !== undefined) {
    const reason = divergedDuringRollbackMessage(fresh.divergentBodyRegion);
    logger.warn(
      safeMsg`Did not persist state after a rollback operation: ${asIsMessage(reason)}. ` +
        safeMsg`${asIsMessage(reverted)} Repair the record's region field to match ` +
        `the key it is stored under, then run the rollback again to reconcile state.`
    );
    return { reason, remedy: "re-run the rollback once the record's region field matches its key" };
  }
  logger.warn(
    safeMsg`Did not persist state after a rollback operation: ${asIsMessage(backendErrorText(refusal, stackName, region))}. ` +
      safeMsg`${asIsMessage(reverted)}`
  );
  return {
    reason:
      "the state record could not be confirmed as this run's own write, so it was not overwritten",
    remedy: 'wait for any other cdkd process on this stack to finish, then re-run the rollback',
  };
}

/**
 * Never discard if the parent journal is unreadable or the top-level lock is live: an in-flight
 * deploy writes its journal only on failure.
 */
export async function judgeNestedPendingRecords(
  setup: {
    stateBackend: Pick<S3StateBackend, 'loadRollbackJournal' | 'getState'>;
    lockManager: { getLockInfo(stack: string, region: string): Promise<LockInfo | null> };
  },
  stackName: string,
  region: string,
  segments: ReadonlyArray<{ reason: string; runId?: string }>
): Promise<number> {
  const pending = segments.filter((s) => s.reason === NESTED_PENDING_PARENT_REASON);
  if (pending.length === 0) return 0;
  const lastCut = stackName.lastIndexOf('~');
  const parent = lastCut > 0 ? stackName.slice(0, lastCut) : undefined;
  const topLevel = stackName.split('~')[0]!;
  const refuse = (detail: string): never => {
    throw new Error(
      `The rollback journal of nested stack ${safeStack(stackName)} (${safe(region)}) holds the ` +
        `record of a nested deploy that ${detail} Roll back the top-level stack ` +
        `${safeStack(topLevel)} instead, or re-deploy it, which clears the record.`
    );
  };
  if (parent === undefined) return pending.length;

  let parentJournal: { segments: ReadonlyArray<{ runId?: string }> } | null;
  try {
    parentJournal = await setup.stateBackend.loadRollbackJournal(parent, region);
  } catch (error) {
    const parentState = await stateForJournalParseFailure(
      error,
      async () => (await setup.stateBackend.getState(parent, region))?.state
    );
    return refuse(
      `cannot be judged: the journal of its parent ${safeStack(parent)} could not be read ` +
        `(${malformedJournalText(error, parentState, backendErrorText(error, parent, region))}), so the record may still be needed.`
    );
  }
  const parentRuns = new Set(
    (parentJournal?.segments ?? []).flatMap((s) => (s.runId !== undefined ? [s.runId] : []))
  );
  if (pending.some((s) => s.runId !== undefined && parentRuns.has(s.runId))) {
    refuse(`its parent has not settled, which only a rollback of the top-level stack may replay.`);
  }

  let lock: LockInfo | null;
  try {
    lock = await setup.lockManager.getLockInfo(topLevel, region);
  } catch (error) {
    return refuse(
      `cannot be judged: the lock of the top-level stack could not be read ` +
        `(${backendErrorText(error, topLevel, region)}).`
    );
  }
  if (lock && !isLockInfoExpired(lock)) {
    refuse(
      `may belong to a deploy still running: the top-level stack is locked. Retry once it is ` +
        `free.`
    );
  }
  return pending.length;
}
