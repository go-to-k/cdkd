import {
  MalformedRollbackJournalError,
  type RollbackJournal,
} from '../../../types/rollback-journal.js';
import type { NestedStackProviderContext } from '../../nested-stack-context.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { StackState } from '../../../types/state.js';
import { recordHoldsNothing } from '../../../state/record-holds-nothing.js';
import {
  journalOwnsNestedChild,
  markRefusedBeforeApplying,
} from '../../../deployment/prior-attempt-scope.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { CdkdError } from '../../../utils/error-handler.js';
import {
  displayIdent,
  displaySafe,
  displayStackName,
  safeMsg,
} from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import { refuseDetachingSource } from '../../../deployment/retained-nested-child.js';
import { loadJournaledOrphans } from '../../../deployment/rollback-executor/journaled-orphans.js';
import { refuseUnreadableKeyJournal } from '../../../deployment/unsettled-key-holds.js';
import { leftoversTakenBy } from '../../../deployment/unfinished-nested-creates.js';
import { getLogger } from '../../../utils/logger.js';

/** The child's journal when its read failed: what it names is unknown, never nothing. */
type UnreadJournal = { unread: unknown };
const isUnread = (journal: RollbackJournal | UnreadJournal | null): journal is UnreadJournal =>
  journal !== null && 'unread' in journal;

type GuardedChildContext = NestedStackProviderContext & {
  /** Whether the child's record and journal named no resource at the start; false until read. */
  childHeldNothing: () => boolean;
};

/**
 * The child engine's own load is checked, so a nested CREATE pays no extra read. Every other
 * backend member stays bound to the real backend.
 */
export function withKeptChildGuard(
  ctx: NestedStackProviderContext,
  logicalId: string,
  childStackName: string,
  replayingState: boolean,
  op: 'create' | 'update' = 'create',
  onCreateStarted?: () => Promise<void>
): GuardedChildContext {
  if (replayingState) return { ...ctx, childHeldNothing: () => false };
  const backend = ctx.stateBackend;
  let checked = false;
  let emptyRecord = false;
  let emptyJournal = false;
  let started: Promise<void> | undefined;
  // One read for the guard and the child engine, which starts its own first in either order.
  let journalAtStart: Promise<RollbackJournal | null> | undefined;
  let journalTaken = op !== 'create';
  const readJournalAtStart = (): Promise<RollbackJournal | null> => {
    journalAtStart ??= backend.loadRollbackJournal(childStackName, ctx.parentRegion);
    journalAtStart.catch(() => undefined);
    return journalAtStart;
  };
  const getState: S3StateBackend['getState'] = async (stackName, region, options) => {
    const read = await backend.getState(stackName, region, options);
    if (!checked && stackName === childStackName && region === ctx.parentRegion) {
      checked = true;
      // A child deploy's save rebuilds the record without the move's mark: only the move writes it.
      refuseDetachingSource(childStackName, read?.state);
      if (op === 'create') {
        const journal = await readJournalAtStart().catch((error: unknown) => ({ unread: error }));
        await refuseKeptChildRecord(ctx, logicalId, childStackName, read?.state, journal);
        emptyRecord = read === null || recordHoldsNothing(read.state);
        emptyJournal = !isUnread(journal) && journalNamesNothing(journal);
      }
      // After the refusals: a refused create leaves no row.
      started = onCreateStarted?.();
      // Awaited before the child's first change; a child that fails sooner never awaits it.
      started?.catch(() => undefined);
    }
    return read;
  };
  const loadRollbackJournal: S3StateBackend['loadRollbackJournal'] = async (stackName, region) => {
    if (journalTaken || stackName !== childStackName || region !== ctx.parentRegion) {
      return backend.loadRollbackJournal(stackName, region);
    }
    journalTaken = true;
    return readJournalAtStart();
  };
  const stateBackend = new Proxy(backend, {
    get(target, key) {
      if (key === 'getState') return getState;
      if (key === 'loadRollbackJournal') return loadRollbackJournal;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
  return {
    ...ctx,
    stateBackend,
    beforeFirstChange: async () => started,
    childHeldNothing: () => emptyRecord && emptyJournal,
  };
}

function journalNamesNothing(journal: RollbackJournal | null): boolean {
  return (journal?.segments ?? []).every(
    (segment) =>
      segment.operations.length === 0 &&
      (segment.failedOperations ?? []).every(
        // One of a nested stack with no id: an earlier cdkd may have left a grandchild below it.
        (op) =>
          !op.physicalId &&
          op.pendingCloudControlRequest === undefined &&
          op.resourceType !== 'AWS::CloudFormation::Stack'
      )
  );
}

/**
 * Whether the journal of a child with an empty record still names a resource that a deploy of the
 * child would take over: a proven or pending create, or a grandchild an earlier cdkd left. A failed
 * create with only an id had a row, which a rollback or a command has since removed.
 */
async function childJournalHolds(
  backend: NestedStackProviderContext['stateBackend'],
  childStackName: string,
  region: string,
  journal: RollbackJournal | null
): Promise<boolean> {
  if (journal === null || journal.segments.length === 0) return false;
  const { segments, pendingRequests = 0 } = await loadJournaledOrphans(
    // A copy, as the pass marks what a later operation superseded.
    { loadRollbackJournal: () => Promise.resolve(structuredClone(journal)) },
    childStackName,
    region,
    undefined,
    getLogger()
  );
  const proven = segments.some(({ ops }) =>
    ops.some((o) => o.physicalIdRecoveredFromError === true)
  );
  if (proven || pendingRequests > 0) return true;
  return (await leftoversTakenBy(backend, childStackName, region, journal)).length > 0;
}

/**
 * A nested CREATE over a child record that holds resources takes them over, and a later rollback or
 * destroy deletes them: only the parent's journal can show that they are this row's.
 */
export async function refuseKeptChildRecord(
  ctx: Pick<NestedStackProviderContext, 'stateBackend' | 'parentStackName' | 'parentRegion'>,
  logicalId: string,
  childStackName: string,
  child: StackState | undefined,
  childJournal: RollbackJournal | UnreadJournal | null = null
): Promise<void> {
  if (!child) return;
  const region = ctx.parentRegion;
  const inRecord = !recordHoldsNothing(child);
  if (
    !inRecord &&
    !isUnread(childJournal) &&
    !(await childJournalHolds(ctx.stateBackend, childStackName, region, childJournal))
  ) {
    return;
  }
  let journal: RollbackJournal | null = null;
  let journalUnread = false;
  try {
    journal = await ctx.stateBackend.loadRollbackJournal(ctx.parentStackName, region);
  } catch {
    journalUnread = true;
  }
  if (journalOwnsNestedChild(journal, logicalId)) return;
  if (!inRecord && isUnread(childJournal)) {
    refuseUnreadableKeyJournal(childStackName, childJournal.unread, child, 'cdkd deploy');
  }
  const target = { value: childStackName, hole: 'stack', opts: { plainIdent: true } } as const;
  const regionArg = { flag: '--stack-region', value: region, hole: 'region' } as const;
  const orphan = pasteableCommand('cdkd state orphan', [target, regionArg]).command;
  const destroy = pasteableCommand('cdkd state destroy', [target, regionArg]).command;
  if (!inRecord && isUnread(childJournal)) {
    const { unread } = childJournal;
    // Not the parser's own remedy, which discards the journal.
    const cause =
      unread instanceof MalformedRollbackJournalError
        ? unread.reason
        : describeAwsFailure(unread).summary;
    throw markRefusedBeforeApplying(
      markNonRetryable(
        new CdkdError(
          safeMsg`Cannot create nested stack ${displayIdent(logicalId)}: the rollback journal of ` +
            safeMsg`${displayStackName(childStackName)} could not be read ` +
            safeMsg`(${displaySafe(cause)}), so cdkd ` +
            `cannot tell whether it still holds resources that are not this row's to change. ` +
            `Nothing was created. Re-run once it can be read. If it stays unreadable, choose one, ` +
            `then re-run:\n` +
            `  keep what it may hold in AWS and forget the record: ${orphan}\n` +
            `  delete what its record names: ${destroy}`,
          'NESTED_CREATE_OVER_KEPT_CHILD'
        )
      )
    );
  }
  throw markRefusedBeforeApplying(
    markNonRetryable(
      new CdkdError(
        safeMsg`Cannot create nested stack ${displayIdent(logicalId)}: the ` +
          `${inRecord ? 'state record' : 'rollback journal'} of ` +
          safeMsg`${displayStackName(childStackName)} already holds resources, and ` +
          `nothing ${journalUnread ? '(the rollback journal could not be read) ' : ''}shows that ` +
          `they are this row's to change. A DeletionPolicy: Retain row, a \`cdkd orphan\` of the ` +
          `row, or an earlier cdkd (one killed while it created this nested stack, for example), ` +
          `left them there; this ` +
          `create would take them over and a rollback would delete them. Nothing was created. ` +
          `Choose one, then re-run:\n` +
          `  keep them in AWS and forget the record: ${orphan}\n` +
          `  delete them: ${destroy}`,
        'NESTED_CREATE_OVER_KEPT_CHILD'
      )
    )
  );
}
