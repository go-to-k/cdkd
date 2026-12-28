import { adoptUnfinishedNestedCreates } from '../../../deployment/unfinished-nested-creates.js';
import { accountIdForReread } from '../../../deployment/intrinsic-resolver/account-drain.js';
import { getCurrentNestedStackContext } from '../../../provisioning/nested-stack-context.js';
import { removeStackRecord } from '../../../state/stack-record-removal.js';
import {
  refuseUnreadableKeyJournal,
  refuseUnsettledKeyHolds,
} from '../../../deployment/unsettled-key-holds.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { refusePendingMovesOut } from '../../../state/pending-moves.js';
import { readRefactorMarker, refuseRefactorMarker } from '../../../state/refactor-marker.js';
import * as readline from 'node:readline/promises';
import { displaySafe, displayStackName } from '../../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { green } from '../../../utils/colors.js';
import { recordRetainedForReadoption } from '../../../deployment/retained-readoption.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import { acquireStackLock } from '../stack-lock-guard.js';
import {
  namedAtStart,
  stackHistory,
  lazyProviderFor,
  ledgerOnlyCreatesKeepRecord,
} from './ledger-only-creates.js';
import { CloudControlProvider } from '../../../provisioning/cloud-control-provider.js';
import {
  pendingRequestCount,
  resolvePendingCloudControlRequests,
} from '../../../deployment/cc-pending-requests.js';
import type { RollbackJournal } from '../../../types/rollback-journal.js';
import { stackInstanceIdOf } from '../../../state/stack-instance-id.js';
import type { StackState } from '../../../types/state.js';
import {
  refuseDivergentRecordRegionForDestroy,
  refuseMalformedOrphanRecordsForDestroy,
  refuseMalformedOrphansForDestroy,
  refuseMalformedResourceEntriesForDestroy,
  refuseMalformedResourcePropertiesForDestroy,
  refuseMalformedResourcesForDestroy,
} from '../../../state/malformed-resources-bag.js';
import { isInterruptedWaitError } from '../../../provisioning/interrupt-watch.js';
import { CdkdError, PartialFailureError } from '../../../utils/error-handler.js';
import {
  dropFailedCommands,
  journaledOrphanLines,
  loadJournaledOrphans,
} from '../../../deployment/rollback-executor/journaled-orphans.js';
import {
  journaledOrphanPrintingBag,
  orphanRecordsPrintingBag,
} from '../../../deployment/secret-name-needles.js';
import { withPrintingSecrets } from '../../../deployment/resource-secrets-scope.js';
import { holdsSupersededResources } from '../../../deployment/superseded-resources.js';
import type { RecordedSecretValues } from '../../../deployment/secret-redaction.js';
import type {
  DestroyRunnerContext,
  DestroyRunnerResult,
  DestroyLogger,
  StackLockBase,
} from './types.js';
import {
  purgeStateHistoryIfOptedIn,
  refuseNewPendingRequests,
  releaseRegistryMarkerAfterDestroy,
  lostKeyRows,
  mayPublishImportedExports,
  refuseDestroyOfImportedProducer,
} from './helpers.js';

export interface EntryChecksFrame {
  state: StackState;
  stackName: string;
  regionForState: string;
  refusalRecovery: LockRecoveryContext;
  ctx: DestroyRunnerContext;
  logger: DestroyLogger;
  stackLockBase: StackLockBase;
}

export async function refuseMalformedRecordAndLoadJournaledOrphans({
  state,
  stackName,
  regionForState,
  refusalRecovery,
  ctx,
  logger,
  stackLockBase,
}: EntryChecksFrame): Promise<Awaited<ReturnType<typeof loadJournaledOrphans>>> {
  // Keep before the resource count: a non-map `resources` (`[]`, `5`) counts 0, and the empty path
  // then deletes state with no confirmation.
  refuseMalformedResourcesForDestroy(state, stackName, regionForState, refusalRecovery);
  refuseMalformedResourceEntriesForDestroy(state, stackName, regionForState, refusalRecovery);
  refuseMalformedResourcePropertiesForDestroy(state, stackName, regionForState, refusalRecovery);
  refuseMalformedOrphansForDestroy(state, stackName, regionForState, refusalRecovery);
  refuseMalformedOrphanRecordsForDestroy(state, stackName, regionForState, refusalRecovery);
  refusePendingMovesOut(state, stackName, regionForState, 'cdkd destroy');
  // Read journaled orphans after the orphans guards and before the region refusal that counts
  // them; build the CC provider in the stack's AWS scope.
  let journalAtEntry: { journal: RollbackJournal | null } | { error: unknown };
  try {
    journalAtEntry = {
      journal: await ctx.stateBackend.loadRollbackJournal(stackName, regionForState),
    };
  } catch (error) {
    journalAtEntry = { error };
  }
  const refuseKeyJournal = (at: typeof journalAtEntry, command: string): void => {
    if ('journal' in at) refuseUnsettledKeyHolds(stackName, at.journal, state, command);
    else refuseUnreadableKeyJournal(stackName, at.error, state, command);
  };
  if (ctx.stateDestroy === true) refuseKeyJournal(journalAtEntry, 'cdkd state destroy');
  else refuseKeyJournal(journalAtEntry, 'cdkd destroy');
  // Refuse, don't guess: a request token read in the wrong region answers "not found" and would be
  // dropped.
  if (
    ctx.divergentBodyRegion !== undefined &&
    'journal' in journalAtEntry &&
    pendingRequestCount(journalAtEntry.journal) > 0
  ) {
    const ids = (journalAtEntry.journal?.segments ?? [])
      .flatMap((segment) => segment.failedOperations ?? [])
      .filter((op) => op.pendingCloudControlRequest !== undefined)
      .map((op) => op.logicalId);
    const drop = dropFailedCommands(stackName, regionForState, ids);
    throw new CdkdError(
      `Stack ${displayStackName(stackName)}'s state record names another region than its key, and its ` +
        `rollback journal records a Cloud Control CREATE a failed deploy stopped waiting for. cdkd cannot ` +
        `tell which region to check it in. Nothing was deleted. Check the request in each region with ` +
        `aws cloudcontrol get-resource-request-status --request-token <token> --region <region> (the ` +
        `token is in the stack's rollback-journal.json), reconcile what it made by hand, then drop the ` +
        `entry and re-run:` +
        (drop === undefined ? '' : drop.commands.map((c) => `\n  ${c}`).join('')),
      'DESTROY_CC_PENDING_REQUEST_DIVERGENT_REGION'
    );
  }
  const journalRewritten = await resolvePendingCloudControlRequests({
    journal: ctx.stateBackend,
    loaded: 'journal' in journalAtEntry ? journalAtEntry.journal : null,
    reader: () => new CloudControlProvider(),
    stackName,
    region: regionForState,
    command: 'destroy',
    logger,
    stateResources: state.resources,
    otherCopies: state,
    stackInstanceId: stackInstanceIdOf(state, displayStackName(stackName)),
    underLock: async (settle) => {
      const held = await acquireStackLock({
        ...stackLockBase,
        onFirstSignal: () => {
          process.stderr.write(
            `\nInterrupt received - stopping the Cloud Control request check for ` +
              `${displayStackName(stackName)} (press Ctrl-C again to force-quit)\n`
          );
        },
      });
      try {
        return await settle();
      } catch (error) {
        // A deploy removing a nested stack also runs this: it must not be told to destroy.
        if (ctx.stackDestroy !== true || !isInterruptedWaitError(error)) throw error;
        const rerun =
          ctx.stateDestroy === true ? cdkdRemedy('cdkd state destroy') : cdkdRemedy('cdkd destroy');
        throw new PartialFailureError(
          `Destroy interrupted by Ctrl-C. State preserved — re-run ${proseQuoted(rerun)} to finish.`,
          error as Error
        );
      } finally {
        await held.release({
          failureMessage:
            'Failed to release lock after settling an abandoned Cloud Control request',
        });
      }
    },
  });
  const entryRead = journalAtEntry;
  await adoptForDestroy(
    state,
    stackName,
    regionForState,
    ctx,
    'journal' in entryRead ? entryRead.journal : null
  );
  const journaledOrphans = await loadJournaledOrphans(
    journalRewritten
      ? ctx.stateBackend
      : {
          loadRollbackJournal: () =>
            'journal' in entryRead
              ? Promise.resolve(entryRead.journal)
              : Promise.reject(entryRead.error as Error),
        },
    stackName,
    regionForState,
    state.orphans,
    logger
  );
  refuseDivergentRecordRegionForDestroy(
    state,
    stackName,
    regionForState,
    ctx.divergentBodyRegion,
    refusalRecovery,
    journaledOrphans.segments
      .flatMap((g) => g.ops)
      .filter((op) => op.physicalIdRecoveredFromError === true).length
  );
  const lostKeys = lostKeyRows('journal' in entryRead ? entryRead.journal : null, state);
  return lostKeys.length === 0 ? journaledOrphans : { ...journaledOrphans, lostKeys };
}

const adoptedRows = new WeakMap<StackState, readonly string[]>();

/** Before the resource count: a stack whose only leftover is such a child is not empty. */
async function adoptForDestroy(
  state: StackState,
  stackName: string,
  region: string,
  ctx: DestroyRunnerContext,
  journal: RollbackJournal | null
): Promise<void> {
  const adopted = await adoptUnfinishedNestedCreates({
    state,
    stackName,
    region,
    segments: journal?.segments,
    template: ctx.noEchoReresolver?.templateOf(stackName),
    backend: ctx.stateBackend,
    accountId: async () =>
      getCurrentNestedStackContext()?.accountId ?? (await accountIdForReread(region)),
    // The child-record pass at the end names every child it keeps.
    warn: () => undefined,
  });
  if (adopted.length > 0) adoptedRows.set(state, adopted);
}

/** The re-read under the lock must hold the rows this run adopted, judged on what S3 says now. */
export async function adoptAgainUnderLock(
  entry: StackState,
  current: StackState,
  stackName: string,
  region: string,
  ctx: DestroyRunnerContext
): Promise<void> {
  if (!adoptedRows.has(entry)) return;
  const journal = await ctx.stateBackend.loadRollbackJournal(stackName, region);
  await adoptForDestroy(current, stackName, region, ctx, journal);
}

export interface EmptyStackFrame {
  stackName: string;
  ctx: DestroyRunnerContext;
  logger: DestroyLogger;
  stackLockBase: StackLockBase;
  regionForState: string;
  refusalRecovery: LockRecoveryContext;
  journaledOrphans: Awaited<ReturnType<typeof loadJournaledOrphans>>;
  result: DestroyRunnerResult;
  afterStateDeleted?: () => Promise<void>;
}

export async function destroyEmptyStack({
  stackName,
  ctx,
  logger,
  stackLockBase,
  regionForState,
  refusalRecovery,
  journaledOrphans,
  result,
  afterStateDeleted,
}: EmptyStackFrame): Promise<DestroyRunnerResult> {
  // A record can read as empty while a concurrent deploy is starting: lock, then re-read.
  logger.info(`Stack ${displayStackName(stackName)} has no resources, cleaning up state...`);
  const emptyLock = await acquireStackLock({
    ...stackLockBase,
    // stderr, not the logger: under `cdkd deploy` the logger buffers until stack end.
    onFirstSignal: () => {
      process.stderr.write(
        `\nInterrupt received - finishing the state cleanup for ${displayStackName(stackName)} ` +
          `(press Ctrl-C again to force-quit)\n`
      );
    },
  });
  try {
    const recheck = await ctx.stateBackend.getState(stackName, regionForState);
    if (recheck) {
      refuseMalformedResourcesForDestroy(recheck.state, stackName, regionForState, refusalRecovery);
      refuseMalformedResourceEntriesForDestroy(
        recheck.state,
        stackName,
        regionForState,
        refusalRecovery
      );
      refuseMalformedOrphansForDestroy(recheck.state, stackName, regionForState, refusalRecovery);
      refuseMalformedOrphanRecordsForDestroy(
        recheck.state,
        stackName,
        regionForState,
        refusalRecovery
      );
      refusePendingMovesOut(recheck.state, stackName, regionForState, 'cdkd destroy');
    }
    refuseRefactorMarker(
      await readRefactorMarker(ctx.stateBackend),
      stackName,
      regionForState,
      'cdkd destroy'
    );
    const recheckResources = recheck ? Object.keys(recheck.state.resources).length : 0;
    const recheckOrphans = recheck ? (recheck.state.orphans ?? []).length : 0;
    const recheckRead = await loadJournaledOrphans(
      ctx.stateBackend,
      stackName,
      regionForState,
      recheck?.state.orphans,
      journaledOrphans.unreadable === true ? { warn: () => undefined } : logger
    );
    const recheckJournaled = recheckRead.count;
    refuseNewPendingRequests(recheckRead, stackName, regionForState);
    if (recheckJournaled > 0) {
      throw new Error(
        `Stack ${displayStackName(stackName)} (${displaySafe(regionForState, { asciiOnly: true })}) was empty when this run started but ` +
          `its rollback journal now records ${recheckJournaled} resource(s) a failed deploy created — ` +
          `another cdkd process wrote to it. Re-run the destroy to act on the current state.`
      );
    }
    const stillEmpty =
      !recheck ||
      (recheckResources === 0 && recheckOrphans === 0 && !holdsSupersededResources(recheck.state));
    if (!stillEmpty) {
      throw new Error(
        `Stack ${displayStackName(stackName)} (${displaySafe(regionForState, { asciiOnly: true })}) was empty when this run started but ` +
          `now has ${recheckResources} resource(s) and ${recheckOrphans} rollback-orphaned ` +
          `resource(s) — another cdkd process wrote to it. Re-run the destroy to act on ` +
          `the current state.`
      );
    }
    // A record with no resources can still publish an export a consumer imports.
    if (recheck && mayPublishImportedExports(recheck.state)) {
      await refuseDestroyOfImportedProducer(stackName, regionForState, ctx);
    }
    const keptForLedger = await ledgerOnlyCreatesKeepRecord({
      ctx,
      stackName,
      region: regionForState,
      named: namedAtStart(recheck?.state, recheckRead),
      providerFor: lazyProviderFor(),
      isInterrupted: () => emptyLock.interrupted,
      recordedBefore: stackHistory(ctx.stateBackend, stackName, regionForState),
      logger,
      result,
    });
    if (keptForLedger) return result;
    const { indexSettled } = await removeStackRecord(ctx.stateBackend, ctx.exportIndexStore, {
      stackName,
      region: regionForState,
      mayPublish: true,
    });
    result.stateDeleted = true;
    logger.info(`${green('✓')} State deleted`);
    await Promise.all([
      recordRetainedForReadoption(ctx.stateBackend, stackName, regionForState, [], logger).then(
        () => purgeStateHistoryIfOptedIn(ctx, stackName, regionForState)
      ),
      releaseRegistryMarkerAfterDestroy(ctx, stackName, regionForState, logger),
      indexSettled,
    ]);
    await afterStateDeleted?.();
  } finally {
    await emptyLock.release({
      failureMessage: 'Failed to release lock after empty-state cleanup',
    });
  }
  result.skippedEmpty = true;
  // Never set `result.interrupted` here: the record is already deleted, so nothing is left to
  // re-run.
  return result;
}

export interface ConfirmFrame {
  state: StackState;
  logger: DestroyLogger;
  stackNoEchoValues: () => Promise<RecordedSecretValues | undefined>;
  journaledOrphans: Awaited<ReturnType<typeof loadJournaledOrphans>>;
  ctx: DestroyRunnerContext;
  stackName: string;
  resourceCount: number;
  keptCount: number;
  protectedCount: number;
  result: DestroyRunnerResult;
}

export async function announceOrphansAndConfirm({
  state,
  logger,
  stackNoEchoValues,
  journaledOrphans,
  ctx,
  stackName,
  resourceCount,
  keptCount,
  protectedCount,
  result,
}: ConfirmFrame): Promise<DestroyRunnerResult | undefined> {
  const orphansAtDestroy = state.orphans ?? [];
  if (orphansAtDestroy.length > 0) {
    logger.info(
      `\n${orphansAtDestroy.length} resource(s) are still in AWS from an earlier failed deploy. ` +
        `cdkd left them there because their DeletionPolicy is Retain (CDK's ` +
        `RemovalPolicy.RETAIN), and has been tracking them.`
    );
    logger.info(
      `Destroying this stack deletes that record. The resources stay in AWS, may continue to ` +
        `incur charges, and cdkd will no longer know about them:`
    );
    const orphanListing = orphanRecordsPrintingBag(orphansAtDestroy, await stackNoEchoValues());
    for (const entry of orphansAtDestroy) {
      // `displaySafe`, not `displayIdent`: this is the last listing of these ids, and
      // `displayIdent` drops non-ASCII and overlong ones.
      withPrintingSecrets(orphanListing, () =>
        logger.info(
          `  - ${displaySafe(entry.logicalId)} (${displaySafe(entry.state.resourceType)})  ` +
            `${displaySafe(displayPhysicalId(entry.state.resourceType, entry.state.physicalId))}`
        )
      );
    }
  }
  if (journaledOrphans.count > 0) {
    logger.info(
      `\n${journaledOrphans.count} resource(s) were created by a failed deploy and are recorded only ` +
        `in the rollback journal. Each is deleted first as its DeletionPolicy directs (Retain ` +
        `keeps it in AWS, Snapshot takes the final snapshot), unless state or a later deploy may ` +
        `own it, which is warned about instead:`
    );
    const listing = journaledOrphanPrintingBag(
      journaledOrphans.segments.flatMap(({ ops }) => ops),
      state.resources,
      await stackNoEchoValues()
    );
    withPrintingSecrets(listing, () => {
      for (const line of journaledOrphanLines(journaledOrphans, logger)) logger.info(line);
    });
  }

  if (!ctx.skipConfirmation) {
    // `rl.question` never settles on an EOF stdin, so refuse non-TTY runs; never auto-confirm a
    // destroy.
    if (process.stdin.isTTY !== true) {
      throw new CdkdError(
        `The destroy confirmation prompt for stack ${displayStackName(stackName)} cannot run in a ` +
          'non-interactive environment. Pass --yes / -y to confirm the destroy ' +
          '(cdkd destroy also accepts -f / --force), or run the command from a real ' +
          'terminal.',
        'NON_INTERACTIVE_CONFIRM'
      );
    }
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    const journaledClause =
      journaledOrphans.count > 0
        ? ` and ${journaledOrphans.count} recorded only in its rollback journal`
        : '';
    const keptClause = keptCount > 0 ? ` (${keptCount} kept in AWS by their DeletionPolicy)` : '';
    const stackLabel =
      displayStackName(stackName) +
      (ctx.confirmationNote !== undefined ? ` (${ctx.confirmationNote})` : '');
    const prompt = ctx.removeProtection
      ? `\nAbout to destroy ${resourceCount} resources${journaledClause} from stack ${stackLabel}${keptClause}, ` +
        `REMOVING DELETION PROTECTION on ${protectedCount} of them. Continue? (y/N): `
      : `\nAre you sure you want to destroy stack ${stackLabel} and delete all ${resourceCount} resources${journaledClause}${keptClause}? (Y/n): `;
    const answer = await rl.question(prompt);
    rl.close();
    const trimmed = answer.trim().toLowerCase();
    if (ctx.removeProtection) {
      if (trimmed !== 'y' && trimmed !== 'yes') {
        logger.info('Destroy cancelled');
        result.cancelled = true;
        return result;
      }
    } else if (trimmed === 'n' || trimmed === 'no') {
      logger.info('Destroy cancelled');
      result.cancelled = true;
      return result;
    }
  }
  return undefined;
}
