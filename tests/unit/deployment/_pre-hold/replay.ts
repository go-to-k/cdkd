// Test-only stand-in: the replay before segment holds, from `git show 315d78cbc9:src/cli/commands/rollback/replay.ts`, imports re-pointed.
import { newerIdsWalk } from '../../../../src/deployment/rollback-executor/restored-records.js';
import { heldStateSave } from '../../../../src/cli/commands/rollback/held-state-save.js';
import { loadReplayJournal } from '../../../../src/cli/commands/rollback/replay-journal-load.js';
import {
  carriedCopyAt,
  clearCrossRunVouches,
  recreatedCopyAt,
  takeLinkSkips,
} from '../../../../src/deployment/rollback-executor/recreated-copy-vouch.js';
import { olderSegmentRestores } from '../../../../src/deployment/rollback-executor/replay-moved-id-readopt.js';
import { orphanedReplacements } from '../../../../src/deployment/rollback-executor/unrestored-replacements.js';
import { failedChildHoldsOperations } from '../../../../src/deployment/unfinished-nested-children.js';
import { warnOfFailedReadersBehind } from '../../../../src/deployment/rollback-executor/readers-behind.js';
import {
  LEFT_LIVE_UNSAVED,
  journalKept,
  withLeftLiveReads,
} from '../../../../src/deployment/rollback-executor/left-live-reads.js';
import {
  regeneratedRevision,
  withRegeneratedSecrets,
} from '../../../../src/deployment/rollback-executor/regenerated-scope.js';
import { noteSegmentCarry } from '../../../../src/deployment/rollback-executor/segment-carry.js';
import { holdStartedRotations } from '../../../../src/deployment/rollback-executor/started-credential-readers.js';
import { RollbackKeyHolds } from '../../../../src/deployment/pending-key-holds.js';
import {
  recordsToReplay,
  supersededAfterRollback,
  holdsSupersededResources,
  supersededResourcesOf,
  withoutSuperseded,
} from '../../../../src/deployment/superseded-resources.js';
import {
  recordStackAccessKeys,
  bucketKeyRecords,
  withStackAccessKeys,
  withReplaySegmentStart,
} from '../../../../src/deployment/stack-access-keys.js';
import { applyCrossPrefixScan } from '../../../../src/state/cross-prefix-stack-scan.js';
import { CrossPrefixGuard } from '../../../../src/state/stack-registry.js';
import { retainedCopiesKeeper } from '../../../../src/deployment/rollback-executor/retained-copies.js';
import {
  cdkdRemedy,
  plainOrDescribed,
  quotedOrDescribed,
} from '../../../../src/utils/pasteable-command.js';
import { AwsClients } from '../../../../src/utils/aws-clients.js';
import { forwardSigtermToSigint } from '../../../../src/utils/interrupt-signals.js';
import { CdkdError, PartialFailureError } from '../../../../src/utils/error-handler.js';
import { ProviderRegistry } from '../../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../../src/provisioning/register-providers.js';
import { withNestedStackContext } from '../../../../src/provisioning/nested-stack-context.js';
import {
  dropSettledNestedJournals,
  nestedChildStackName,
  recordDisplacedSkips,
  revertedNestedRowIds,
  withNestedRevertRun,
  type NestedRevertRun,
} from '../../../../src/deployment/nested-child-journal.js';
import { withSkipPrefix, withStackScope } from '../../../../src/provisioning/resource-name.js';
import { stackInstanceIdOf } from '../../../../src/state/stack-instance-id.js';
import { recordForReplay } from '../../../../src/cli/commands/rollback/first-deploy-record.js';
import {
  letGoTakenBackCreates,
  sdkProviders,
  TrackedCopies,
  noteRecordedCreates,
} from '../../../../src/provisioning/create-token-holders.js';
import { removeFullyRolledBackRecord } from '../../../../src/cli/commands/rollback/ledger-hold.js';
import {
  nameScopeOf,
  retiredAfterRollback,
  type RolledBackCreate,
} from '../../../../src/state/name-generation.js';
import { resolveSkipPrefix } from '../../../../src/cli/config-loader.js';
import { startRunRecorder } from '../../../../src/cli/commands/deployment-events-run.js';
import { withPrintingSecrets } from '../../../../src/deployment/resource-secrets-scope.js';
import { OtherStackMembers } from '../../../../src/deployment/other-stack-members.js';
import {
  completedReplayEntries,
  journaledOrphanPrintingBag,
  maskEventTextWithBoundBags,
  stackSecretNamesMasker,
} from '../../../../src/deployment/secret-name-needles.js';
import {
  replayRollback,
  demoteSupersededOrphans,
  isJournaledOrphan,
  producerRegionsFromState,
  movedOutputs,
  recreatedCopiesSaver,
  type FailedOpReplayResult,
  type RevisionMoves,
  type RollbackExecutorContext,
  resolversBeforeCompleted,
} from '../../../../src/deployment/rollback-executor.js';
import { RollbackInlinePolicyWriters } from '../../../../src/deployment/inline-policy-claims.js';
import { makeForeignHolderScan } from '../../../../src/deployment/rollback-executor/journaled-orphans.js';
import { heldFromSweep, orphanReaders } from '../../../../src/deployment/rollback-executor/plan.js';
import { snapshotSegmentSurvivors } from '../../../../src/deployment/rollback-executor/replaced-survivor.js';
import { withoutUnheldVersions } from '../../../../src/deployment/same-content-versions.js';
import { segmentCleanupOptions } from '../../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { journaledCopiesOf } from '../../../../src/deployment/rollback-executor/attempt-reads.js';
import {
  replayDeleteMarks,
  settleRecreated,
  settleRevertMarks,
  revertGate,
  settlingAfterOp,
} from '../../../../src/deployment/rollback-executor/replay-delete-marks.js';
import { RevertWriteMarks } from '../../../../src/deployment/rollback-executor/revert-write-marks.js';
import {
  STATE_SCHEMA_VERSION_CURRENT,
  type ResourceState,
  type StackState,
  orphansAfterRollback,
  stackInstanceIdCarriedFrom,
  type StackOrphanRecord,
  type SupersededResourceRecord,
} from '../../../../src/types/state.js';
import { splitImportedOps } from '../../../../src/types/rollback-journal.js';
import { displayStackName, safeMsg } from '../../../../src/utils/display-safe.js';
import {
  refuseMalformedOrphanRecords,
  refuseMalformedOrphans,
  refuseMalformedState,
} from '../../../../src/state/malformed-resources-bag.js';
import {
  ledgerForStack,
  withCreateTokenLedger,
} from '../../../../src/provisioning/providers/create-token-ledger.js';
import type { StateSetup } from '../../../../src/cli/commands/state.js';
import type { ConsoleLogger } from '../../../../src/utils/logger.js';
import {
  rerunRollback,
  backendErrorText,
  stackRegionShown,
  stackRegionIsPlain,
  stackRegionDescribedNote,
  roleArnNote,
  displacedOpLabel,
  failedOpsToReplay,
  confirm,
  failedRollbackTail,
} from '../../../../src/cli/commands/rollback/render.js';
import type { RollbackOptions } from '../../../../src/cli/commands/rollback/options.js';
import { refuseDivergentRecordRegionForRollback, declineRefusedRewrite } from '../../../../src/cli/commands/rollback/guards.js';
import { printRollbackPlanSegments } from '../../../../src/cli/commands/rollback/preview.js';
import { discardOrphanedPending, setAsideSuperseded } from '../../../../src/cli/commands/rollback/superseded-segments.js';
import {
  carryCopiesDown,
  copiesBeside,
  newerReaderHit,
  newerReaderRefusal,
} from '../../../../src/deployment/rollback-executor/newer-readers-preflight.js';
import { isNestedRecordName } from '../../../../src/state/nested-stack-name.js';
import {
  retryStateSaveOverOwnWrite,
  StateOverwriteRefusedError,
} from '../../../../src/state/state-save-conflict.js';
import {
  remainingAfterFailedReplay,
  firstFailedOpPass,
  laterFailedOpPasses,
  splitDeferredReaders,
  journalStamps,
  failedOpsSetter,
  stripFailedOpsJournal,
  type FailedOpsJournal,
} from '../../../../src/cli/commands/rollback/deferred-readers.js';
import {
  displacedKeyRecorder,
  keptAccessKeyWriter,
} from '../../../../src/deployment/retained-readoption.js';

export interface RollbackReplayContext {
  providerClasses: Awaited<ReturnType<typeof loadProviderClasses>>;
  setup: StateSetup;
  options: RollbackOptions;
  logger: ConsoleLogger;
  stackName: string;
  region: string;
  crossPrefixScan: ReturnType<CrossPrefixGuard['full']>;
  finalSnapshotClients: AwsClients;
  skipConfirmation: boolean;
}

/** A user delete strips only keys no cdkd state in the bucket records; a kept one never. */
export function runRollbackReplay(ctx: RollbackReplayContext): Promise<void> {
  return withStackAccessKeys(
    false,
    () => withRegeneratedSecrets(() => runRollbackReplayScoped(ctx)),
    bucketKeyRecords(ctx.setup.stateBackend),
    keptAccessKeyWriter(ctx.setup.stateBackend, ctx.stackName, ctx.region)
  );
}

async function runRollbackReplayScoped(ctx: RollbackReplayContext): Promise<void> {
  clearCrossRunVouches();
  const {
    providerClasses,
    setup,
    options,
    logger,
    stackName,
    region,
    crossPrefixScan,
    finalSnapshotClients,
    skipConfirmation,
  } = ctx;
  const providerRegistry = new ProviderRegistry();
  registerAllProviders(providerRegistry, providerClasses);
  providerRegistry.setCustomResourceResponseBucket(setup.bucket);

  // Signal handlers go in before the lock, so a signal during acquisition cannot strand it.
  let interrupted = false;
  // Not via isInterrupted: stopping in-arm retries can leave neither copy; the segment must finish.
  let declinedRewrite = false;
  let declinedRewriteReason = '';
  let declinedRewriteRemedy = '';
  const sigintHandler = () => {
    process.stderr.write('\nInterrupted — stopping rollback after the current operation...\n');
    interrupted = true;
  };
  const interruptedError = (): PartialFailureError =>
    new PartialFailureError(
      `Rollback interrupted. Journal preserved — re-run the rollback to finish.` +
        rerunRollback(stackName, options)
    );
  process.on('SIGINT', sigintHandler);
  const unforwardSigterm = forwardSigtermToSigint();

  try {
    await setup.lockManager.acquireLockWithRetry(stackName, region, undefined, 'rollback');
  } catch (error) {
    process.removeListener('SIGINT', sigintHandler);
    unforwardSigterm();
    throw error;
  }

  try {
    const stateData = await setup.stateBackend.getState(stackName, region);
    recordStackAccessKeys(stateData?.state);
    const stackInstanceId = stackInstanceIdOf(stateData?.state, displayStackName(stackName));
    const loadedJournal = await loadReplayJournal({
      ...{ setup, stackName, region, orphan: options.orphan, stateData, stackInstanceId, logger },
      reader: () => providerRegistry.getCloudControlProvider(),
      interrupted: () => interrupted,
      interruptedError,
    });
    let journal = loadedJournal.journal;
    const { orphanedPending, loaded } = loadedJournal;
    applyCrossPrefixScan(
      await crossPrefixScan,
      {
        stackName,
        region,
        bucket: setup.bucket,
        recovery: { profile: options.profile, stateBucket: setup.bucket },
      },
      'rollback',
      (message) => logger.warn(message),
      (message) => logger.info(message)
    );
    const record = await recordForReplay(
      setup.stateBackend,
      stateData,
      journal,
      stackName,
      region,
      setup.prefix
    );
    // Before the plan and every replay: an orphan later activity may own is never deleted.
    demoteSupersededOrphans(
      journal.segments,
      Array.isArray(record.state.orphans) ? record.state.orphans : []
    );
    // Refuse before any replay: older parent segments first would revert the child past its ops.
    for (const segment of journal.segments) {
      const failedRows = splitImportedOps(segment.failedOperations ?? [], segment).replay;
      for (const logicalId of revertedNestedRowIds(failedRows)) {
        const orphaned = options.orphan?.includes(logicalId) === true;
        if (options.revertFailed && !orphaned) continue;
        const child = nestedChildStackName(stackName, logicalId);
        const unreverted = await failedChildHoldsOperations({
          child,
          region,
          runId: segment.runId,
          loadJournal: (name, childRegion) =>
            setup.stateBackend.loadRollbackJournal(name, childRegion),
          // Without --orphan the child's own revert refuses an unreadable journal.
          strict: orphaned,
        });
        if (unreverted) {
          throw new Error(
            `Nested stack ${plainOrDescribed(child, 'nested stack name')} failed during a deploy this journal records, and its ` +
              `own journal still holds operations of that deploy that are not reverted. Re-run with ` +
              `--revert-failed${orphaned ? ' and without --orphan for it' : ''} so they are reverted in order with the parent's.`
          );
        }
      }
    }
    const baseState = record.state;
    // Refuse before any save: a null resource bag would save an empty map over unreadable state.
    const refusalRecovery = {
      profile: options.profile,
      stateBucket: setup.bucket,
      statePrefix: options.statePrefix,
    };
    refuseMalformedState(baseState, stackName, region, refusalRecovery);
    refuseMalformedOrphans(baseState, stackName, region, refusalRecovery);
    refuseMalformedOrphanRecords(baseState, stackName, region, refusalRecovery);
    // Keep below refuseMalformedState and above the plan preview, prompt and every replay.
    refuseDivergentRecordRegionForRollback(
      baseState,
      stackName,
      region,
      record.divergentBodyRegion,
      journal.segments
        .flatMap((seg) => seg.failedOperations ?? [])
        .filter((op) => op.physicalIdRecoveredFromError === true).length
    );
    journal = await setAsideSuperseded(setup, stackName, region, journal, record.state);
    if (journal.segments.length === 0 && orphanedPending === 0) return;
    const journaledOps = journal.segments.flatMap((segment) => segment.operations ?? []);
    const keyHolds = new RollbackKeyHolds(baseState, journaledOps, false);
    const stateResources = recordsToReplay(baseState);
    const mintedOrphans: StackOrphanRecord[] = [];
    const rolledBackCreates: RolledBackCreate[] = [];
    let ledgerLetGo = 0;
    const revisionMoves: RevisionMoves = new Map();
    // Each nested child's moves and re-create evidence span every parent segment of this run (#9435).
    const nestedChildMoves = new Map<string, RevisionMoves>();
    const supersededHost: { supersededResources?: SupersededResourceRecord[] } = {};
    const orphanLogicalIds = new Set(options.orphan ?? []);
    recordStackAccessKeys({ resources: stateResources });
    recordStackAccessKeys(supersededHost);

    roleArnNote(journal.segments[journal.segments.length - 1]?.roleArn, options, logger);

    let fallbackSkipPrefix: boolean | undefined;
    const legacySkipPrefix = (): boolean =>
      (fallbackSkipPrefix ??= resolveSkipPrefix({ quiet: true }));
    const legacySegments = journal.segments.filter((s) => s.skipPrefix === undefined).length;
    if (legacySegments > 0) {
      logger.warn(
        safeMsg`${legacySegments} of ${journal.segments.length} rollback journal segment(s) ` +
          'were recorded by a cdkd that did not record the user-supplied-name prefix ' +
          'setting; replaying them with the stack-name prefix ' +
          (legacySkipPrefix() ? 'SKIPPED' : 'KEPT') +
          ' on user-supplied physical names (CDKD_PREFIX_USER_SUPPLIED_NAMES / ' +
          'context.cdkd.prefixUserSuppliedNames in ./cdk.json / the default). If the failed ' +
          'deploy ran with --prefix-user-supplied-names, re-run with ' +
          'CDKD_PREFIX_USER_SUPPLIED_NAMES=true instead.'
      );
    }
    const createTokenLedger = ledgerForStack(setup.stateBackend, stackName, region);
    const inSegmentScope = <T>(
      segment: { skipPrefix?: boolean },
      fn: () => Promise<T>
    ): Promise<T> =>
      withSkipPrefix(segment.skipPrefix ?? legacySkipPrefix(), () =>
        withStackScope(
          nameScopeOf(stackName, record.state.stackInstanceId ?? stackInstanceId, record.state),
          () => withCreateTokenLedger(createTokenLedger, fn)
        )
      );

    logger.info(`\nRollback plan for ${stackRegionShown(stackName, region)}:`);
    if (!stackRegionIsPlain(stackName, region)) logger.info(stackRegionDescribedNote());
    if (orphanedPending > 0) {
      logger.info(
        safeMsg`\n  Discard ${orphanedPending} record(s) of nested deploys whose parent run no longer ` +
          `has a journal to replay them (nothing else would ever replay them).`
      );
    }
    const planStateView: Record<string, ResourceState> = { ...stateResources };
    await printRollbackPlanSegments({
      journal,
      logger,
      options,
      inSegmentScope,
      planStateView,
      listedCopies: supersededResourcesOf(baseState),
      providerRegistry,
      region,
      setup,
      stackName,
      orphanLogicalIds,
    });
    // The plan's vouches are its own: the run vouches again for what it acts on.
    clearCrossRunVouches();
    logger.info('');

    if (!skipConfirmation) {
      const ok = await confirm(
        `Roll back ${stackRegionShown(stackName, region)}` +
          (options.removeProtection === true
            ? ', TURNING DELETION PROTECTION OFF on the resources it deletes from this stack and the nested stacks it reverts?'
            : '?')
      );
      if (!ok) {
        logger.info('Rollback cancelled');
        return;
      }
    }

    // Drop orphaned nested records after the confirmation and before the first pop.
    if (orphanedPending > 0) {
      await discardOrphanedPending(setup, stackName, region, loaded, stateResources, baseState);
    }

    const eventRecorder = startRunRecorder({
      backend: setup.stateBackend,
      stackName,
      region,
      command: 'rollback',
    })!;

    const ctx: RollbackExecutorContext = {
      providerRegistry,
      supersededResources: supersededResourcesOf(baseState),
      ccCreateHistory: {
        state: baseState,
        segments: journal.segments,
        mintedOrphans,
        supersededHost,
        retained: new Map(),
      },
      region,
      logger: logger.child('rollback'),
      recordEvent: (e) => eventRecorder.record(maskEventTextWithBoundBags(e)),
      finalSnapshotClients,
      skipFinalSnapshot: options.skipFinalSnapshot === true,
      // The last segment is the one replaying; each is popped once done.
      restoredByOlderSegment: (copy) => olderSegmentRestores(journal.segments.slice(0, -1), copy),
      ...(options.removeProtection === true && { removeProtection: true }),
      removeProtectionCommand: 'rollback',
      otherStacks: new OtherStackMembers({
        stateBackend: setup.stateBackend,
        logger: logger.child('rollback'),
        stackName,
        region,
        dropped: [baseState, supersededHost, { orphans: mintedOrphans }],
      }),
      foreignHolder: makeForeignHolderScan(setup.stateBackend)({ stackName, region }),
      importedProducerRegions: producerRegionsFromState(baseState),
      // `~` marks a nested child (whatever `parentStack` says): alone it lacks the parent's regions.
      ...((stackName.includes('~') || baseState.parentStack !== undefined) && {
        producerRegionsIncomplete: true,
      }),
    };

    // A failed state save is no rollback failure (AWS is already reverted): afterOp never throws.
    let currentEtag = record.etag;
    // Only a saved credential hold keeps its key from later deletes: an unsaved one fails the run.
    let displacedUnsaved = false;
    const keepDisplacedKeys = displacedKeyRecorder(stackName, logger);
    let started = false;
    let stateSaved = true;
    let reverts: RevertWriteMarks | undefined;
    const saveState = async (): Promise<void> => {
      stateSaved = false;
      if (declinedRewrite) return;
      if (!(await keepDisplacedKeys(baseState, mintedOrphans))) {
        displacedUnsaved = true;
        return;
      }
      displacedUnsaved = false;
      // Drop `skippedOutputs`: replayed attributes can resolve a skipped output the diff calls NO_CHANGE.
      const { skippedOutputs: _droppedByRollback, ...carriedState } = withoutSuperseded(baseState);
      const next = (): StackState => ({
        ...carriedState,
        ...stackInstanceIdCarriedFrom(withoutSuperseded(baseState)),
        ...keyHolds.apply(
          supersededAfterRollback(baseState, supersededHost, stateResources),
          stateResources
        ),
        version: STATE_SCHEMA_VERSION_CURRENT,
        region,
        resources: { ...(reverts?.overlay(stateResources) ?? stateResources) },
        outputs: movedOutputs(baseState, revisionMoves, stackName, logger, 'rollback'),
        ...orphansAfterRollback(baseState, mintedOrphans),
        ...retiredAfterRollback(baseState, mintedOrphans, rolledBackCreates),
        lastModified: Date.now(),
      });
      const letGoRolledBackCreates = async (): Promise<void> => {
        ledgerLetGo = await letGoTakenBackCreates(
          createTokenLedger,
          rolledBackCreates,
          ledgerLetGo,
          {
            tracked: TrackedCopies.of({
              resources: stateResources,
              orphans: [...(baseState.orphans ?? []), ...mintedOrphans],
              supersededResources: baseState.supersededResources,
            }),
            providerFor: sdkProviders(providerRegistry),
          }
        );
      };
      try {
        currentEtag = await setup.stateBackend.saveState(stackName, region, next(), {
          ...(currentEtag !== undefined && { expectedEtag: currentEtag }),
        });
        stateSaved = true;
        await letGoRolledBackCreates();
      } catch {
        try {
          currentEtag = await retryStateSaveOverOwnWrite(
            setup.stateBackend,
            stackName,
            region,
            next()
          );
          stateSaved = true;
          await letGoRolledBackCreates();
        } catch (retryError) {
          if (retryError instanceof StateOverwriteRefusedError) {
            declinedRewrite = true;
            ({ reason: declinedRewriteReason, remedy: declinedRewriteRemedy } =
              await declineRefusedRewrite(
                setup.stateBackend,
                stackName,
                region,
                retryError,
                logger,
                started
              ));
            return;
          }
          logger.warn(
            `Failed to persist state after a rollback operation: ${backendErrorText(retryError, stackName, region)}. ` +
              (started
                ? `The resource was reverted in AWS; re-run the rollback to reconcile state.`
                : 'No step of the rollback has run.') +
              rerunRollback(stackName, options)
          );
        }
      }
    };

    // Called only once the run has started, after `evidence` below is set.
    const held = heldStateSave({
      declined: () => declinedRewrite,
      linksSaved: () => evidence.save(),
      write: async () => {
        await saveState();
        return stateSaved;
      },
      markUnsaved: () => (stateSaved = false),
    });
    const saveLanded = async (): Promise<boolean> => (await held.save()) && !displacedUnsaved;
    ctx.deleteMarks = replayDeleteMarks(
      baseState,
      async (onStart) => {
        onStart();
        if (!(await saveLanded())) throw new Error('the state was not saved');
      },
      stackName
    );
    const gate = revertGate(() => reverts, saveLanded, stackName);
    Object.assign(ctx, gate);
    const kept = journalKept(baseState, mintedOrphans, () => journal);
    const evidence = withLeftLiveReads(
      recreatedCopiesSaver(setup.stateBackend, stackName, region, logger),
      setup.stateBackend,
      { stackName, region, logger, host: supersededHost, stateResources, kept },
      () => declinedRewrite,
      () => ([declinedRewrite, declinedRewriteReason, declinedRewriteRemedy] = LEFT_LIVE_UNSAVED)
    );
    const keepRetained = retainedCopiesKeeper(
      { backend: setup.stateBackend, stackName, region, logger },
      ctx,
      () =>
        stateSaved && !displacedUnsaved
          ? {
              resources: stateResources,
              base: baseState,
              superseded: supersededHost,
              minted: mintedOrphans,
            }
          : undefined
    );
    const saveAfterStep = settlingAfterOp(ctx.deleteMarks, async (logicalId) => {
      reverts?.done(logicalId);
      await held.save();
    });
    const oldestInitialDeploy = journal.segments[0]?.initialDeploy === true;
    let totalFailures = 0;
    let newerRefusal: Error | undefined;
    let totalWarnings = 0;
    let keptForLinks = false;
    const failedOrphanIds: string[] = [];
    const inlinePolicyWriters = new RollbackInlinePolicyWriters();
    // Judge one printing bag over all segments before any replay mutates stateResources.
    const failedOpsPrinting = journaledOrphanPrintingBag(
      journal.segments.flatMap((s) => s.failedOperations ?? []),
      stateResources
    );
    ctx.maskStackSecretNames = stackSecretNamesMasker(stateResources, undefined, () => [
      failedOpsPrinting,
    ]);
    const orphaned = orphanReaders(journal.segments, stateResources, orphanLogicalIds);
    // Before any pass of any segment, the failed-op passes included.
    holdStartedRotations(journaledOps);
    try {
      if (keyHolds.mustSaveAhead(stateResources)) {
        await saveState();
        if (!stateSaved) {
          totalFailures++;
          throw new CdkdError(
            safeMsg`Not rolling back ${displayStackName(stackName)}: the rollback would keep an ` +
              `access key for resources that may still read it, and cdkd could not save that to ` +
              `the stack's state first (see the warning above). Nothing was reverted. ` +
              `Re-run the rollback once the state bucket accepts writes.`,
            'ROLLBACK_KEY_HOLD_UNSAVED'
          );
        }
      }
      started = true;
      await snapshotSegmentSurvivors(ctx, journal.segments);
      await noteRecordedCreates(
        createTokenLedger,
        [
          ...Object.entries(stateResources).map(([logicalId, row]) => ({ ...row, logicalId })),
          ...journal.segments.flatMap((segment) => segment.operations),
        ],
        sdkProviders(providerRegistry)
      );
      // What the pops carry onto the next older segment on disk, mirrored for the in-memory one.
      const newer = newerIdsWalk(stateResources);
      while (journal.segments.length > 0) {
        if (interrupted) break;
        const segment = journal.segments[journal.segments.length - 1]!;
        const newerIds = newer.of(segment);
        evidence.replaying(revisionMoves, segment);
        noteSegmentCarry(segment, stateResources);
        const completedSplit = splitImportedOps(segment.operations, segment, orphanLogicalIds);
        const completedOps = completedSplit.replay;
        reverts = new RevertWriteMarks(
          completedOps,
          stateResources,
          (l, id) => carriedCopyAt(revisionMoves, l, id),
          (l, id) => recreatedCopyAt(revisionMoves, l, id)
        );
        const cleanup = segmentCleanupOptions(completedOps.length > 0, supersededHost, baseState, {
          ...segment,
          journaled: journaledCopiesOf(journal.segments),
        });
        const displaced = [
          ...completedSplit.displaced,
          ...splitImportedOps(segment.failedOperations ?? [], segment).displaced,
        ];
        for (const op of displaced) logger.warn(displacedOpLabel(op, segment).trim());
        recordDisplacedSkips(ctx.recordEvent, stackName, displaced);
        let nestedRun: NestedRevertRun | undefined;
        const result = await withNestedStackContext(
          {
            stateBackend: setup.stateBackend,
            lockManager: setup.lockManager,
            providerRegistry,
            parentStackName: stackName,
            parentRegion: region,
            accountId: 'unknown',
            // The stack's clients: a wrong-region NotFound reads as gone and deletes with no snapshot.
            awsClients: finalSnapshotClients,
            stateBucket: setup.bucket,
            exportIndexStore: setup.exportIndexStore,
            destroyOptions: {
              ...(options.profile && { profile: options.profile }),
              statePrefix: options.statePrefix,
              ...(options.skipFinalSnapshot === true && { skipFinalSnapshot: true }),
              ...(options.removeProtection === true && { removeProtection: true }),
            },
          },
          () =>
            withNestedRevertRun({ runId: segment.runId, childMoves: nestedChildMoves }, (run) => {
              nestedRun = run;
              return withReplaySegmentStart(segment.timestamp, () =>
                inSegmentScope(segment, async () => {
                  let failedOpFailures = 0;
                  let failedOpWarnings = 0;
                  let movedByFailedOps: string[] = [];
                  let firstPassNewCopyOf: FailedOpReplayResult['newCopyOf'];
                  const failedOps = splitImportedOps(segment.failedOperations ?? [], segment);
                  // Captured before the replay below strips the failed ops.
                  const failedForGuard = segment.failedOperations ?? [];
                  const {
                    now: failedToReplay,
                    deferred: deferredReaders,
                    late: lateRecreates,
                    awaits,
                  } = splitDeferredReaders(
                    failedOpsToReplay(
                      failedOps.replay,
                      options.revertFailed === true,
                      orphanLogicalIds
                    ),
                    stateResources,
                    completedOps
                  );
                  const newerHit = newerReaderHit({
                    operations: completedOps,
                    failedOperations: [...failedToReplay, ...deferredReaders, ...lateRecreates],
                    stateResources,
                    newerIds,
                    orphanLogicalIds,
                    moves: revisionMoves,
                    orphanedReaders: orphaned,
                    ...copiesBeside(supersededHost, journal, segment),
                  });
                  if (newerHit !== undefined) {
                    newerRefusal = newerReaderRefusal(
                      newerHit,
                      stackName,
                      isNestedRecordName(stackName)
                    );
                    logger.error(newerRefusal.message);
                    return { failures: 1, warnings: 0, interrupted: false };
                  }
                  const failedJournal: FailedOpsJournal = {
                    segment,
                    writable: () => !declinedRewrite,
                    saved: () => stateSaved && !displacedUnsaved,
                    set: failedOpsSetter(setup.stateBackend, stackName, region, evidence.saveReads),
                    logger,
                    stackName,
                    region,
                  };
                  const failedOpScope = {
                    stateResources,
                    stackName,
                    ctx,
                    printing: failedOpsPrinting,
                    journal: failedJournal,
                  };
                  const failedOpOptions = {
                    afterOp: saveAfterStep,
                    // It saves once per step, never for two at once.
                    concurrency: 1,
                    stepSaved: () => stateSaved && !displacedUnsaved,
                    isInterrupted: () => interrupted,
                    ...cleanup,
                    onOrphan: (record: StackOrphanRecord) => mintedOrphans.push(record),
                    onRolledBackCreate: (op: RolledBackCreate) => rolledBackCreates.push(op),
                    inlinePolicyWriters,
                    revisionMoves,
                    ...journalStamps(failedJournal, setup.stateBackend),
                    ...resolversBeforeCompleted(completedOps, stateResources, orphanLogicalIds),
                    orphanLogicalIds,
                  };
                  if (failedToReplay.length > 0) {
                    const failedResult = await firstFailedOpPass(
                      failedToReplay,
                      failedOpScope,
                      {
                        ...failedOpOptions,
                        // Known before any reversal: a revert naming one's old copy waits (#9401).
                        unrestoredReplacements: orphanedReplacements(
                          completedOps,
                          stateResources,
                          orphanLogicalIds
                        ),
                      },
                      completedOps.length === 0
                    );
                    movedByFailedOps = failedResult.movedUpstreams ?? [];
                    firstPassNewCopyOf = failedResult.newCopyOf;
                    failedOpFailures = failedResult.failures;
                    failedOpWarnings = failedResult.warnings;
                    for (const op of failedResult.remainingFailedOps) {
                      if (isJournaledOrphan(op) && op.physicalIdRecoveredFromError === true) {
                        failedOrphanIds.push(op.logicalId);
                      }
                    }

                    await stripFailedOpsJournal(
                      failedJournal,
                      remainingAfterFailedReplay(
                        failedOps,
                        failedToReplay,
                        failedResult,
                        completedOps
                      )
                    );
                    if (failedResult.interrupted) {
                      return {
                        failures: failedOpFailures,
                        warnings: failedOpWarnings,
                        interrupted: true,
                      };
                    }
                  }
                  const passes = laterFailedOpPasses(
                    failedOpScope,
                    { ...failedOpOptions, newCopyOf: firstPassNewCopyOf },
                    completedOps.length > 0,
                    (counts) => {
                      failedOpFailures += counts.failures;
                      failedOpWarnings += counts.warnings;
                    }
                  );
                  const restoredAt = regeneratedRevision();
                  const replayResult = await withPrintingSecrets(
                    journaledOrphanPrintingBag(
                      completedReplayEntries(completedOps),
                      stateResources
                    ),
                    () =>
                      replayRollback(completedOps, stateResources, stackName, ctx, {
                        ...failedOpOptions,
                        orphanLogicalIds,
                        orphanedReaders: orphaned,
                        failedOperations: failedForGuard,
                        reversalUpstreams: movedByFailedOps,
                        heldReaders: heldFromSweep(
                          [...deferredReaders, ...lateRecreates],
                          failedForGuard,
                          stateResources
                        ),
                        ...(lateRecreates.length > 0 && {
                          lateFailedOps: { ops: lateRecreates, run: passes.late, awaits },
                        }),
                      })
                  );
                  warnOfFailedReadersBehind(
                    failedForGuard.filter(
                      (op) => !deferredReaders.includes(op) && !lateRecreates.includes(op)
                    ),
                    stateResources,
                    stackName,
                    ctx,
                    restoredAt
                  );
                  if (
                    deferredReaders.length > 0 &&
                    !replayResult.interrupted &&
                    (await passes.deferred(deferredReaders, replayResult))
                  ) {
                    return {
                      failures: replayResult.failures + failedOpFailures,
                      warnings: replayResult.warnings + failedOpWarnings,
                      interrupted: true,
                    };
                  }
                  return {
                    failures: replayResult.failures + failedOpFailures,
                    warnings: replayResult.warnings + failedOpWarnings,
                    interrupted: replayResult.interrupted,
                  };
                })
              );
            })
        );
        if ((displacedUnsaved || (keyHolds.keepsKeys && !stateSaved)) && !result.interrupted) {
          result.failures++;
          logger.error(
            'The rollback kept an access key for resources that may still read it, but could not ' +
              'save that in state, so the rollback journal keeps this step.'
          );
          logger.error(rerunRollback(stackName, options));
        }
        totalFailures += result.failures;
        totalWarnings += result.warnings + (nestedRun?.warnings ?? 0) + displaced.length;
        if (declinedRewrite) break;
        const marksSaved = await settleRevertMarks(reverts, stateResources, saveLanded);
        if (result.interrupted) {
          interrupted = true;
          break;
        }
        if (result.failures > 0) break;
        // A copy a re-create link did not vouch for: the journal keeps the step for the user.
        if (takeLinkSkips(ctx)) {
          keptForLinks = true;
          break;
        }
        if (!marksSaved || !(await settleRecreated(ctx.deleteMarks, saveLanded))) {
          if (declinedRewrite) break;
          totalFailures++;
          logger.error(
            'cdkd could not save which resources this step of the rollback re-created or left as ' +
              'they were, so the rollback journal keeps the step.'
          );
          break;
        }
        if (!(await keepRetained(segment))) {
          totalFailures++;
          break;
        }
        // The pop carries only saved links: without this run's, a re-run could not tell its copies.
        // A step save they held is owed first, or the pop drops the step before its record lands.
        if (!(await evidence.save()) || (held.owed() && !(await saveLanded()))) {
          totalFailures++;
          logger.error(
            'cdkd could not save which resources this step of the rollback re-created, so the ' +
              'rollback journal keeps the step.'
          );
          break;
        }
        await evidence.pop(setup.stateBackend, revisionMoves, segment, stateResources);
        journal.segments.pop();
        carryCopiesDown(journal.segments, segment);
        newer.popped(segment, newerIds);
        // Drop after the pop, so after a failed pop the re-run still finds these segments.
        await dropSettledNestedJournals({
          stateBackend: setup.stateBackend,
          lockManager: setup.lockManager,
          parentStackName: stackName,
          region,
          settled: nestedRun?.settled ?? new Map(),
          runId: segment.runId,
          logger,
        });
      }
      const heldAhead = keyHolds.pending(stateResources).length > 0;
      keyHolds.end(journal.segments.length === 0);
      const pruned =
        journal.segments.length === 0
          ? withoutUnheldVersions(stateResources, baseState)
          : stateResources;
      if (pruned !== stateResources) Object.assign(stateResources, pruned);
      if (heldAhead || pruned !== stateResources) await saveState();
    } finally {
      await createTokenLedger.saveOutcomes();
      await eventRecorder.finalize(
        totalFailures > 0 || interrupted || declinedRewrite ? 'FAILED' : 'SUCCEEDED'
      );
    }

    const survivingOrphans = orphansAfterRollback(baseState, mintedOrphans).orphans ?? [];
    await removeFullyRolledBackRecord(
      setup.stateBackend,
      setup.exportIndexStore,
      stackName,
      region,
      logger,
      journal.segments.length === 0 &&
        oldestInitialDeploy &&
        Object.keys(stateResources).length === 0 &&
        survivingOrphans.length === 0 &&
        ![baseState, supersededHost].some(holdsSupersededResources),
      baseState,
      sdkProviders(providerRegistry)
    );

    if (declinedRewrite) {
      throw new PartialFailureError(
        `Rollback stopped: ${declinedRewriteReason}.` +
          (totalFailures > 0 ? ` ${totalFailures} operation(s) also failed.` : '') +
          ` Journal preserved (this segment, any older ones, and their failed operations) — ` +
          `${declinedRewriteRemedy}.`
      );
    }
    if (interrupted) {
      throw interruptedError();
    }
    if (totalFailures > 0) {
      // A re-run refuses the same segment again: name the way out, not a retry.
      throw new PartialFailureError(
        `Rollback completed with ${totalFailures} failed operation(s). Journal preserved` +
          (newerRefusal !== undefined
            ? `: a newer segment's record reads what the next segment would delete (see above).`
            : failedRollbackTail(stackName, region, failedOrphanIds, totalFailures, options))
      );
    }
    if (totalWarnings > 0) {
      throw new PartialFailureError(
        `Rollback completed with ${totalWarnings} skipped/unrecoverable operation(s) (see warnings above).` +
          (keptForLinks
            ? ` Journal preserved: settle the resources the warnings name with ${cdkdRemedy('cdkd deploy')} or ${cdkdRemedy('cdkd destroy')}.`
            : '')
      );
    }
    logger.info(`\nRollback of ${stackRegionShown(stackName, region)} complete.`);
  } finally {
    // Lock first, signal handlers after: a Ctrl-C mid-release would strand it for the full TTL.
    try {
      await setup.lockManager.releaseLock(stackName, region).catch((err) => {
        logger.warn(
          `Failed to release lock for ${quotedOrDescribed(stackName, 'stack name')} (${plainOrDescribed(region, 'region')}): ${backendErrorText(err, stackName, region)}`
        );
      });
    } finally {
      process.removeListener('SIGINT', sigintHandler);
      unforwardSigterm();
    }
  }
}
