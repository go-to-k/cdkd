import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { cdkdRemedy, plainOrDescribed, proseQuoted } from '../../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displaySafe, displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { getLiveRenderer } from '../../../utils/live-renderer.js';
import { AwsClients } from '../../../utils/aws-clients.js';
import { deleteStateAndReceiver } from './state-and-receiver.js';
import {
  dropExportsOfClearedRecord,
  type ExportsRemoval,
} from '../../../state/stack-record-removal.js';
import { mayPublishImportedExports } from './helpers.js';
import {
  isAccessKeySkipReason,
  keepRetainedAccessKeys,
} from '../../../deployment/stack-access-keys.js';
import { ledgerKeepsDestroyedRecord, namedRows } from './ledger-only-creates.js';
import { noteRecordedCreates, sdkProviders } from '../../../provisioning/create-token-holders.js';
import { ledgerForStack } from '../../../provisioning/providers/create-token-ledger.js';
import type { RetainedResource } from '../../../state/s3-state-backend.js';
import {
  recordRetainedForReadoption,
  startEarlierRetainedRead,
  type EarlierRead,
} from '../../../deployment/retained-readoption.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import { acquireStackLock } from '../stack-lock-guard.js';
import { retiredNameGenerationsLeaving } from '../../../state/name-generation.js';
import { stackInstanceIdOf } from '../../../state/stack-instance-id.js';
import {
  stackInstanceIdCarriedFrom,
  type ResourceState,
  type StackState,
  type SupersededResourceRecord,
} from '../../../types/state.js';
import {
  destroyProducerRegions,
  holdsSecretDerivedPrincipalRecord,
  holdsUnprovenSecretPrincipalRecord,
} from '../../../provisioning/secret-principal-resolution.js';
import { getStackRecords, withStackRecords } from '../../../deployment/stack-records-scope.js';
import {
  deleteJournaledOrphans,
  isHandledOrphan,
  loadJournaledOrphans,
  makeForeignHolderScan,
} from '../../../deployment/rollback-executor/journaled-orphans.js';
import { producerRegionsFromState } from '../../../deployment/rollback-executor.js';
import { orphanRecordsPrintingBag } from '../../../deployment/secret-name-needles.js';
import { withPrintingSecrets } from '../../../deployment/resource-secrets-scope.js';
import {
  deleteSupersededEntry,
  holdsSupersededResources,
  isSupersededResourceRecord,
  supersededHeldByOtherTypeWarning,
  supersededHolderOf,
  supersededWaitsFor,
  supersededWaitsForOtherTypeNote,
  supersededResourcesOf,
  withoutSuperseded,
} from '../../../deployment/superseded-resources.js';
import {
  deleteMinTimeoutMs,
  withOwnDeleteDeadline,
} from '../../../deployment/own-delete-deadline.js';
import { isMarkedNotGone } from '../../../provisioning/not-gone.js';
import { untrackedOldCopyNote } from '../../../deployment/old-copy-mismatch.js';
import { scheduleSupersededDeletes } from './superseded-schedule.js';
import { supersededDestroyRemedy } from './protection-refusal-hint.js';
import { runDeletesInDependencyOrder } from './delete-dag.js';
import {
  createUnionSecretMasker,
  unionOfSecretBags,
  maskSecretsInText,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import type {
  DestroyRunnerContext,
  DestroyRunnerResult,
  DestroyLogger,
  StackLockBase,
} from './types.js';
import { retainedNestedRowChildNames, retireUnaddressedChildRecords } from './child-records.js';
import {
  NESTED_STACK_TYPE,
  maskedSnapshotLogger,
  purgeStateHistoryIfOptedIn,
  releaseRegistryMarkerAfterDestroy,
} from './helpers.js';
import {
  recheckUnderLock,
  makeSummaryHints,
  reReadJournaledOrphansUnderLock,
  buildDeleteGraph,
  makePrintingBagOf,
  printDestroySummary,
} from './under-lock-steps.js';
import { deleteStackResource, type DeleteResourceFrame } from './delete-resource.js';
import { ACCESS_KEY } from '../../../state/kept-access-keys.js';
import { isCustomResourceType } from '../../../provisioning/custom-resource-secure-references.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { registerForceQuitFlush } from '../../../deployment/force-quit-journal.js';
import {
  destroySuspectsOf,
  destroyUnsettledMarker,
  markedAtOf,
} from '../../../state/destroy-unsettled.js';
import type { DestroyUnsettledMarker } from '../../../types/state.js';
import { getNestedCleanupQueue } from '../../../deployment/nested-cleanup-scope.js';
import { destroyMarkerNow, holdsDeletableRecord, newDeleteProgress } from './unsettled-marker.js';

export interface UnderLockFrame {
  stackName: string;
  state: StackState;
  ctx: DestroyRunnerContext;
  logger: DestroyLogger;
  result: DestroyRunnerResult;
  regionForState: string;
  refusalRecovery: LockRecoveryContext;
  stackLockBase: StackLockBase;
  journaledOrphans: Awaited<ReturnType<typeof loadJournaledOrphans>>;
  stackNoEchoValues: () => Promise<RecordedSecretValues | undefined>;
  destroyProviderRegistry: DestroyRunnerContext['providerRegistry'];
  destroyAwsClients: AwsClients | undefined;
  restoreBaseRegionAndClients: () => void;
}

export async function destroyStackUnderLock({
  stackName,
  state,
  ctx,
  logger,
  result,
  regionForState,
  refusalRecovery,
  stackLockBase,
  journaledOrphans,
  stackNoEchoValues,
  destroyProviderRegistry,
  destroyAwsClients,
  restoreBaseRegionAndClients,
}: UnderLockFrame): Promise<DestroyRunnerResult> {
  const retainedForReadoption: RetainedResource[] = [];
  let retainedEarlier: EarlierRead | undefined;
  const guardIndeterminateTargets = new Set<string>();
  const startRetainedEarlierRead = (): void => {
    if (retainedEarlier === undefined) {
      retainedEarlier = startEarlierRetainedRead(ctx.stateBackend, stackName, regionForState);
    }
  };

  const renderer = getLiveRenderer();

  // statePreserved gates the final interrupt re-sync: a stack whose state was deleted must never
  // report interrupted.
  let statePreserved = false;
  let heldTail: Promise<void> | undefined;
  let stackFinished = false;
  let journaledOrphanFailures = 0;
  const lock = await acquireStackLock({
    ...stackLockBase,
    onFirstSignal: () => {
      if (stackFinished) return;
      renderer.printAbove(() => {
        process.stderr.write(
          '\nInterrupted — finishing in-flight deletes, then flushing state and releasing the lock ' +
            '(press Ctrl-C again to force-quit)...\n'
        );
      });
    },
    // Keep inside the guarded acquire: logger.info can EPIPE, and a throw must still restore the
    // cross-region globals.
    beforeAcquire: () => {
      logger.info(`\nAcquiring lock for stack ${displayStackName(stackName)}...`);
    },
    onAcquireFailure: restoreBaseRegionAndClients,
  });

  await recheckUnderLock({
    ctx,
    stackName,
    state,
    regionForState,
    refusalRecovery,
    lock,
    restoreBaseRegionAndClients,
  });

  const remainingResources: Record<string, ResourceState> = { ...state.resources };
  getNestedCleanupQueue()?.tree.rewound.set(stackName, () => Object.entries(remainingResources));
  const priorSuspects = destroySuspectsOf(state);
  const priorStamps = markedAtOf(state.destroyUnsettled);
  const deleteProgress = newDeleteProgress();
  let unsettledMarker: DestroyUnsettledMarker | undefined = state.destroyUnsettled;
  let forceQuitFlush: ReturnType<typeof registerForceQuitFlush> | undefined;
  let forceQuitSave: Promise<unknown> = Promise.resolve();
  // A malformed superseded entry is carried, never acted on.
  let remainingSuperseded = state.supersededResources;

  const stateTargetFor = (logicalId: string, resourceType: string): string =>
    resourceType === NESTED_STACK_TYPE ? `${stackName}~${logicalId}` : stackName;
  const skippedStateTargets = new Set<string>();
  const failedStateTargets = new Set<string>();
  const { hintFor, hintHolesClause } = makeSummaryHints(regionForState, refusalRecovery);

  // Assigned inside the main try below, not here: its warning can EPIPE and would strand the held
  // lock.
  let secretPrincipalRegions: string[] | undefined;
  let secretPrincipalRegionsIncomplete = false;
  const buildDestroySnapshot = (): StackState => {
    const {
      imports: _imports,
      outputReads: _outputReads,
      supersededResources: _superseded,
      destroyUnsettled: _destroyUnsettled,
      ...rest
    } = state;
    // Keep imports/outputReads while a remaining record's secret-derived principal list needs
    // their region evidence.
    const keepEvidence = Object.values(remainingResources).some(
      (r) =>
        holdsSecretDerivedPrincipalRecord(r) ||
        (secretPrincipalRegions !== undefined &&
          typeof r === 'object' &&
          r !== null &&
          r.resourceType === 'AWS::CloudFormation::Stack')
    );
    return {
      ...rest,
      ...stackInstanceIdCarriedFrom(withoutSuperseded(state)),
      ...retiredNameGenerationsLeaving(state, remainingResources),
      ...(keepEvidence && _imports !== undefined && { imports: _imports }),
      ...(keepEvidence && _outputReads !== undefined && { outputReads: _outputReads }),
      resources: { ...remainingResources },
      ...(remainingSuperseded !== undefined &&
        !(Array.isArray(remainingSuperseded) && remainingSuperseded.length === 0) && {
          supersededResources: remainingSuperseded,
        }),
      outputs: {},
      exportNames: [],
      ...(unsettledMarker !== undefined && { destroyUnsettled: unsettledMarker }),
      lastModified: Date.now(),
    };
  };

  // Nothing is deleted yet: the outputs, exports and import evidence still describe live
  // resources, so only the marker changes.
  const markedRecord = (): StackState => {
    const { destroyUnsettled: _loadedMarker, ...loaded } = state;
    return {
      ...loaded,
      ...stackInstanceIdCarriedFrom(loaded),
      resources: { ...remainingResources },
      ...(unsettledMarker !== undefined && { destroyUnsettled: unsettledMarker }),
      lastModified: Date.now(),
    };
  };
  const nothingDeleted = (): boolean =>
    Object.keys(remainingResources).length === Object.keys(state.resources).length;

  let outputsCleared = false;
  let exportsDropped: Promise<ExportsRemoval> | undefined;
  let saveChain: Promise<void> = Promise.resolve();
  const persistStateAfterDelete = (logicalId: string): void => {
    saveChain = saveChain.then(async () => {
      try {
        await ctx.stateBackend.saveState(stackName, regionForState, buildDestroySnapshot());
        outputsCleared = true;
        exportsDropped ??= ctx.exportIndexStore.removeStack(stackName, regionForState);
        logger.debug(`State persisted after deleting ${displaySafe(logicalId)}`);
      } catch (error) {
        logger.warn(
          `Failed to persist state after deleting ${displaySafe(logicalId)} (continuing): ${describeAwsFailure(error).detail}`
        );
      }
    });
  };

  try {
    const optIn = ctx.resolveSecretDerivedPrincipals;
    secretPrincipalRegions =
      optIn !== undefined
        ? destroyProducerRegions(state, optIn.inheritedProducerRegions)
        : undefined;
    secretPrincipalRegionsIncomplete =
      optIn !== undefined &&
      (optIn.producerRegionsIncomplete === true ||
        (state.parentStack !== undefined && optIn.inheritedProducerRegions === undefined));
    if (
      secretPrincipalRegionsIncomplete &&
      Object.values(state.resources ?? {}).some((r) => holdsUnprovenSecretPrincipalRecord(r))
    ) {
      logger.warn(
        safeMsg`${stackName}: this nested child is destroyed without its parent stack, so the regions its parent reads from are unknown: a secret-derived principal record whose reference has no recorded region is skipped. To resolve it, destroy it through its parent stack (the top-level stack that holds it).`
      );
    }

    // start() stays inside the try: it can throw (EPIPE) while the lock is held.
    renderer.start();
    void stackNoEchoValues();

    const journaledUnderLock = await reReadJournaledOrphansUnderLock({
      ctx,
      stackName,
      regionForState,
      state,
      journaledOrphans,
      logger,
    });
    remainingSuperseded = state.supersededResources;
    const createTokenLedger = ledgerForStack(ctx.stateBackend, stackName, regionForState);
    await noteRecordedCreates(
      createTokenLedger,
      namedRows(state, journaledUnderLock),
      sdkProviders(destroyProviderRegistry)
    );
    const noEchoValues = await stackNoEchoValues();
    const printingBagOf = makePrintingBagOf({ ctx, state, noEchoValues, stackName, logger });
    // Written before the first delete: a killed run leaves no other trace of what it sent.
    if (holdsDeletableRecord(remainingResources)) {
      unsettledMarker = destroyUnsettledMarker(Date.now());
      try {
        await ctx.stateBackend.saveState(stackName, regionForState, markedRecord());
      } catch (error) {
        throw new CdkdError(
          safeMsg`Could not record in the state of ${stackName} that a destroy is starting, so nothing was deleted: ${describeAwsFailure(error).detail}. Re-run the destroy once the state bucket accepts writes.`,
          'DESTROY_UNSETTLED_MARKER_WRITE_FAILED'
        );
      }
      forceQuitFlush = registerForceQuitFlush(async () => {
        unsettledMarker = destroyMarkerNow(
          Date.now(),
          priorSuspects,
          remainingResources,
          deleteProgress,
          priorStamps
        );
        if (nothingDeleted() && !outputsCleared) {
          forceQuitSave = ctx.stateBackend.saveState(stackName, regionForState, markedRecord());
          await forceQuitSave;
          // A delete that landed meanwhile queued an emptying save this one may have overtaken.
          if (nothingDeleted() && !outputsCleared) return undefined;
        }
        // The record's outputs go with the first delete, and the exports index with them.
        forceQuitSave = ctx.stateBackend.saveState(
          stackName,
          regionForState,
          buildDestroySnapshot()
        );
        await forceQuitSave;
        outputsCleared = true;
        await (exportsDropped ??= ctx.exportIndexStore.removeStack(stackName, regionForState));
        return undefined;
      });
    }
    if (journaledUnderLock.count > 0) {
      const orphanOutcome = await deleteJournaledOrphans(
        journaledUnderLock,
        { ...state.resources },
        stackName,
        stackInstanceIdOf(state, displayStackName(stackName)),
        {
          providerRegistry: destroyProviderRegistry,
          region: regionForState,
          logger,
          ...(ctx.eventRecorder !== undefined && {
            recordEvent: (event) => ctx.eventRecorder!.record(event),
          }),
          finalSnapshotClients: destroyAwsClients ?? ctx.baseAwsClients,
          skipFinalSnapshot: ctx.skipFinalSnapshot === true,
          ...(ctx.removeProtection === true && { removeProtection: true }),
          removeProtectionCommand: 'destroy',
          foreignHolder: makeForeignHolderScan(ctx.stateBackend)({
            stackName,
            region: regionForState,
          }),
          importedProducerRegions: producerRegionsFromState(state),
          ...(state.parentStack !== undefined && { producerRegionsIncomplete: true }),
          maskStackSecretNames: printingBagOf.stackMaskerFor,
          ...(ctx.noEchoReresolver !== undefined && {
            noEchoDeleteValuesFor: (logicalId, attempted) =>
              ctx.noEchoReresolver!.valuesFor(logicalId, attempted),
          }),
        },
        {
          isInterrupted: () => lock.interrupted,
          ownDeadline: true,
          noEchoValues,
          retiredNameGenerations: state.retiredNameGenerations,
        }
      );
      result.errorCount += orphanOutcome.failures;
      journaledOrphanFailures = orphanOutcome.failures;
      result.skippedCount += orphanOutcome.skipped;
      result.journaledOrphanSkips += orphanOutcome.skipped;
      if (orphanOutcome.handled.length > 0) {
        try {
          await ctx.stateBackend.dropRollbackJournalFailedOperations(
            stackName,
            regionForState,
            (op, segment) => isHandledOrphan(orphanOutcome.handled, segment, op)
          );
        } catch (stripError) {
          logger.warn(
            safeMsg`Failed to strip the deleted journal entries (a re-run repeats their deletes): ${describeAwsFailure(stripError).detail}`
          );
        }
      }
    }

    const order = buildDeleteGraph(state, logger);
    const { dagBuilder, graph, blockingGraph } = order;

    // A failed delete keeps its transitive dependencies in AWS and state; a skip does so only if
    // its retry needs them.
    const blockedBy = new Map<string, string>();
    const blockedIds: string[] = [];
    const blockDependenciesOf = (logicalId: string, reason: string): void => {
      for (const dependency of dagBuilder.getAllDependencies(blockingGraph, logicalId)) {
        if (!blockedBy.has(dependency)) blockedBy.set(dependency, reason);
      }
    };

    const resourceFrame: DeleteResourceFrame = {
      lock,
      state,
      ctx,
      stackName,
      logger,
      result,
      renderer,
      blockedBy,
      blockedIds,
      blockDependenciesOf,
      retainedForReadoption,
      startRetainedEarlierRead,
      skippedStateTargets,
      failedStateTargets,
      stateTargetFor,
      guardIndeterminateTargets,
      remainingResources,
      persistStateAfterDelete,
      printingBagOf,
      destroyProviderRegistry,
      destroyAwsClients,
      secretPrincipalRegions,
      secretPrincipalRegionsIncomplete,
      deleteProgress,
    };

    const deletedKeys = new Set<string>();
    const deleteSupersededRow = async (
      entry: SupersededResourceRecord,
      early = false
    ): Promise<boolean> => {
      const { logicalId } = entry;
      const { physicalId, resourceType } = entry.state;
      const drop = (): void => {
        remainingSuperseded = (remainingSuperseded ?? []).filter((row) => row !== entry);
      };
      const bag = unionOfSecretBags([
        printingBagOf(logicalId),
        orphanRecordsPrintingBag([entry], noEchoValues),
      ]);
      // The next destroy deletes the copy, and a custom resource needs its handler for that.
      const keepWhatItUses = (): void => {
        const deps: unknown = entry.state.dependencies;
        for (const dep of Array.isArray(deps) ? deps : []) {
          if (typeof dep !== 'string' || !state.resources[dep]) continue;
          const reason = `the old copy of ${logicalId} depends on it and was not deleted`;
          if (!blockedBy.has(dep)) blockedBy.set(dep, reason);
          blockDependenciesOf(dep, reason);
        }
      };
      const recorded = supersededHolderOf(entry, state.resources);
      // Once this destroy deleted a record of another type (a policy named by its parent's id), the
      // id is free.
      const holder =
        recorded === undefined || recorded.resourceType === resourceType
          ? recorded
          : supersededHolderOf(entry, remainingResources);
      if (holder !== undefined) {
        // Its slot follows those records' deletes; one that failed keeps the entry.
        if (
          holder.resourceType !== resourceType &&
          supersededWaitsFor(entry, remainingResources).length > 0
        ) {
          if (early) return true;
          withPrintingSecrets(bag, () =>
            logger.warn(safeMsg`  ⚠ ${supersededWaitsForOtherTypeNote(entry, holder.resourceType)}`)
          );
          keepWhatItUses();
          return false;
        }
        drop();
        if (holder.resourceType !== resourceType) {
          withPrintingSecrets(bag, () =>
            logger.warn(
              safeMsg`  ⚠ ${supersededHeldByOtherTypeWarning(entry, holder.resourceType)}`
            )
          );
        }
        return false;
      }
      const shownId = displayPhysicalId(resourceType, physicalId);
      // What failed to delete can still use the old copy.
      const blocked = early ? undefined : blockedBy.get(logicalId);
      if (blocked !== undefined) {
        withPrintingSecrets(bag, () =>
          logger.warn(
            safeMsg`  ⚠ ${logicalId}'s superseded ${resourceType} (${shownId}) was not deleted: ${blocked}. It stays in state for the next destroy.`
          )
        );
        return false;
      }
      return withPrintingSecrets(bag, async (): Promise<boolean> => {
        logger.info(safeMsg`Deleting ${logicalId}'s superseded ${resourceType} (${shownId})...`);
        let outcome: Awaited<ReturnType<typeof deleteSupersededEntry>>;
        try {
          outcome = await withStackRecords(
            {
              destroying: true,
              letGoScope: state.resources,
              ...(getStackRecords()?.replaying === true && { replaying: true }),
              live: () => Object.entries(remainingResources),
              survivors: () => Object.entries(remainingResources),
            },
            () => {
              const { provider } = destroyProviderRegistry.getProviderFor({
                resourceType,
                ...(entry.state.provisionedBy !== undefined && {
                  provisionedBy: entry.state.provisionedBy,
                }),
              });
              return deleteSupersededEntry(entry, {
                provider,
                withDeadline: (context, send) =>
                  withOwnDeleteDeadline(
                    {
                      logicalId,
                      resourceType,
                      region: state.region ?? regionForState,
                      minTimeoutMs: deleteMinTimeoutMs({
                        providerRegistry: destroyProviderRegistry,
                        provider,
                        resourceType,
                        provisionedBy: entry.state.provisionedBy,
                        context,
                      }),
                      label: `${logicalId}'s superseded copy`,
                      warn: (m) => logger.warn(m),
                    },
                    send
                  ),
                region: state.region ?? regionForState,
                ...(ctx.removeProtection === true && { removeProtection: true }),
                ...(ctx.stackDestroy === true && { stackDestroy: true }),
                maskSecrets: createUnionSecretMasker([bag]),
                secretCorpora: [bag],
                maskStackSecretNames: printingBagOf.stackMaskerFor([bag]),
                stop: () => lock.interrupted,
                holderProvider: () => destroyProviderRegistry.getProvider(resourceType),
                warn: (m) =>
                  logger.warn(safeMsg`  ⚠ ${logicalId}'s superseded ${resourceType}: ${m}`),
                preDeleteSnapshot: {
                  clients: destroyAwsClients ?? ctx.baseAwsClients,
                  logger: maskedSnapshotLogger(logger, createUnionSecretMasker([bag])),
                },
              });
            }
          );
        } catch (error) {
          outcome = { kind: 'failed', error };
        }
        if (outcome.kind === 'deleted') {
          if (resourceType === ACCESS_KEY) deletedKeys.add(physicalId);
          result.deletedCount++;
          drop();
          logger.info(safeMsg`  ✓ Deleted ${logicalId}'s superseded ${resourceType}`);
          return false;
        }
        if (outcome.kind === 'gone' || outcome.kind === 'notOurs') {
          drop();
          if (outcome.kind === 'gone') {
            logger.info(safeMsg`  ✓ ${logicalId}'s superseded ${resourceType} is already gone`);
          } else {
            logger.warn(
              safeMsg`  ⚠ ${logicalId}'s superseded ${resourceType} (${shownId}) was not deleted: ${outcome.cause}. ${untrackedOldCopyNote(resourceType)}`
            );
          }
          return false;
        }
        const replacement = outcome.kind === 'failed' ? outcome.replacement : undefined;
        if (replacement !== undefined) {
          remainingSuperseded = (remainingSuperseded ?? []).map((row) =>
            row === entry ? replacement : row
          );
        }
        // A delete that ran out of time may still be running: do not send it again in this run.
        const mayStillRun = outcome.kind === 'failed' && isMarkedNotGone(outcome.error);
        if (early && !mayStillRun) {
          logger.info(
            safeMsg`  ${logicalId}'s superseded ${resourceType} (${shownId}) was not deleted yet; retrying it in dependency order`
          );
          return true;
        }
        const why =
          outcome.kind === 'notDeleted'
            ? outcome.reason
            : maskSecretsInText(describeAwsFailure(outcome.error).detail, bag);
        // A key this stack may not delete: the guard warned, the record and state are kept.
        if (outcome.kind === 'notDeleted' && isAccessKeySkipReason(outcome.reason)) {
          result.skippedCount++;
          return false;
        }
        if (outcome.kind === 'notDeleted') {
          drop();
          result.skippedCount++;
          result.journaledOrphanSkips++;
          logger.warn(
            safeMsg`  ⚠ ${logicalId}'s superseded ${resourceType} (${shownId}) was not deleted: ${why}. ` +
              'Delete it manually — it is no longer tracked in state.'
          );
          return false;
        }
        result.errorCount++;
        if (outcome.kind === 'failed' && isCustomResourceType(resourceType)) keepWhatItUses();
        logger.warn(
          safeMsg`  ⚠ ${logicalId}'s superseded ${resourceType} (${shownId}) was not deleted: ${why}. ` +
            supersededDestroyRemedy(outcome.error, resourceType, ctx.removeProtection, physicalId)
        );
        return false;
      });
    };

    // Custom resource old ids are deleted BEFORE the stack's own resources, which take their
    // handler down.
    const retryLate = new Set<SupersededResourceRecord>();
    for (const entry of supersededResourcesOf(state)) {
      if (lock.interrupted) break;
      if (!isCustomResourceType(entry.state.resourceType)) continue;
      if (await deleteSupersededRow(entry, true)) retryLate.add(entry);
    }
    const { executionLevels, slots } = scheduleSupersededDeletes(state, order, retryLate);

    const stackRegion = state.region ?? ctx.baseRegion;
    await runDeletesInDependencyOrder({
      dagBuilder,
      graph,
      executionLevels,
      supersededSlots: slots,
      deleteResource: (logicalId) =>
        withPrintingSecrets(printingBagOf(logicalId), () =>
          deleteStackResource(resourceFrame, logicalId, stackRegion)
        ),
      deleteSupersededRow: async (entry) => {
        if (!lock.interrupted) await deleteSupersededRow(entry);
      },
      interrupted: () => lock.interrupted,
    });

    for (const entry of slots[executionLevels.length] ?? []) {
      if (!lock.interrupted) await deleteSupersededRow(entry);
    }

    const unreadableSuperseded = Array.isArray(state.supersededResources)
      ? state.supersededResources.filter((row) => !isSupersededResourceRecord(row)).length
      : holdsSupersededResources(state)
        ? 1
        : 0;
    if (unreadableSuperseded > 0) {
      result.skippedCount += unreadableSuperseded;
      skippedStateTargets.add(stackName);
      const one = unreadableSuperseded === 1;
      logger.warn(
        safeMsg`  ⚠ ${unreadableSuperseded} superseded resource ` +
          (one ? 'entry' : 'entries') +
          ' in state could not be read, so nothing was deleted for ' +
          (one ? 'it' : 'them') +
          '. State preserved: it may name a resource still in AWS.'
      );
    }

    result.interrupted = lock.interrupted;

    // Flush before the state decision: a late chained write would re-create a deleted state file.
    await saveChain;

    const preserveState =
      result.errorCount > 0 ||
      result.interrupted ||
      result.blockedCount > 0 ||
      result.skippedCount > result.journaledOrphanSkips ||
      // State is also kept while a create that only the create-token ledger names is unsettled.
      (await ledgerKeepsDestroyedRecord(
        resourceFrame,
        regionForState,
        journaledUnderLock,
        createTokenLedger
      )) ||
      // A kept access key must reach retained.json before the state that records it goes.
      !(await recordKeptAccessKeys(
        [...retainedForReadoption, ...orphanRowsOf(state)],
        result,
        logger
      ));
    statePreserved = preserveState;
    if (!preserveState) {
      // A force-quit save landing after the delete would leave a record of a destroyed stack.
      forceQuitFlush?.unregister();
      await forceQuitSave.catch(() => undefined);
      const { indexSettled } = await deleteStateAndReceiver(
        resourceFrame,
        regionForState,
        deletedKeys,
        exportsDropped
      );
      result.stateDeleted = true;
      // Kept list XOR tombstone, written after deleteState and under the stack lock; the history
      // purge must follow this write.
      const writeKept = (): Promise<void> =>
        recordRetainedForReadoption(
          ctx.stateBackend,
          stackName,
          regionForState,
          retainedForReadoption,
          logger,
          retainedEarlier
        ).then(() => purgeStateHistoryIfOptedIn(ctx, stackName, regionForState));
      const releaseMarker = (): Promise<void> =>
        releaseRegistryMarkerAfterDestroy(ctx, stackName, regionForState, logger);
      if (ctx.deferRegistryTail !== undefined) {
        heldTail = writeKept().then(releaseMarker);
        await indexSettled;
      } else {
        await Promise.all([writeKept(), releaseMarker(), indexSettled]);
      }
      await retireUnaddressedChildRecords(
        stackName,
        regionForState,
        ctx,
        logger,
        refusalRecovery,
        retainedNestedRowChildNames(stackName, state.resources)
      );
    } else {
      unsettledMarker = destroyMarkerNow(
        Date.now(),
        priorSuspects,
        remainingResources,
        deleteProgress,
        priorStamps
      );
      try {
        await ctx.stateBackend.saveState(stackName, regionForState, buildDestroySnapshot());
        outputsCleared = true;
      } catch (error) {
        logger.warn(
          `Failed to persist remaining state after partial destroy: ${describeAwsFailure(error).detail}. ` +
            `The state file may still list already-deleted resources; a re-run resolves them idempotently.`
        );
      }
      if (result.interrupted) {
        logger.warn(
          `Destroy interrupted — ${Object.keys(remainingResources).length} resource(s) not deleted. State preserved.`
        );
      } else if (result.errorCount > 0) {
        logger.warn(
          `${result.errorCount} resource(s) failed to delete` +
            (journaledOrphanFailures > 0
              ? ` (${journaledOrphanFailures} of them recorded only in the rollback journal)`
              : '') +
            `. State preserved.`
        );
      } else {
        logger.warn(
          `${result.skippedCount - result.journaledOrphanSkips} resource(s) skipped — cdkd did not confirm they were deleted, ` +
            `so they may still exist in AWS. State preserved (the records are kept so the ` +
            `resources stay traceable).`
        );
      }
      if (result.blockedCount > 0) {
        logger.warn(
          safeMsg`${result.blockedCount} resource(s) not deleted because a resource that depends on ` +
            'them was not deleted (its delete failed, or a re-run retries it), as CloudFormation leaves them: ' +
            safeMsg`${blockedIds.map((id) => plainOrDescribed(id, 'logical id')).join(', ')}. ` +
            'Their records are kept: once the resource blocking them is deleted, a re-run of ' +
            safeMsg`${proseQuoted(cdkdRemedy('cdkd destroy'))} / ${proseQuoted(cdkdRemedy('cdkd state destroy'))} deletes them.`
        );
      }
    }

    printDestroySummary({
      result,
      ctx,
      stackName,
      logger,
      preserveState,
      guardIndeterminateTargets,
      skippedStateTargets,
      failedStateTargets,
      hintFor,
      hintHolesClause,
      journaledOrphanFailures,
    });
  } finally {
    forceQuitFlush?.unregister();
    // Do no I/O await between lock release and return: this handler is gone, so a Ctrl-C after a
    // failed release prints only a generic force-unlock hint.
    try {
      await lock.release({
        failureMessage: `Failed to release lock for stack ${displayStackName(stackName)}`,
        ...(heldTail !== undefined &&
          ctx.deferRegistryTail !== undefined && {
            holdUntil: { work: heldTail, defer: ctx.deferRegistryTail },
          }),
        beforeRelease: async () => {
          // Catch: stop() can throw EPIPE, which would skip the release and strand the lock.
          try {
            renderer.stop();
          } catch (rendererError) {
            logger.debug(
              `Live renderer teardown failed (continuing to release the lock): ` +
                `${describeAwsFailure(rendererError).detail}`
            );
          }

          // A state write must not land after the lock is released.
          await saveChain;
          if (outputsCleared && !result.stateDeleted) {
            // Catch: a throw here would strand the lock.
            try {
              await dropExportsOfClearedRecord(
                ctx.exportIndexStore,
                { stackName, region: regionForState, mayPublish: mayPublishImportedExports(state) },
                exportsDropped
              );
            } catch (indexError) {
              logger.debug(
                safeMsg`Dropping the exports of a kept record failed (continuing to release the lock): ${describeAwsFailure(indexError).detail}`
              );
            }
          }

          logger.debug('Releasing lock...');
        },
      });
      stackFinished = true;
    } finally {
      // Restore region/clients in this finally so a throwing release cannot leak them into the
      // rest of --all.
      restoreBaseRegionAndClients();
    }

    // Re-read for a Ctrl-C that lands during teardown; gated on statePreserved so a deleted state
    // never reports interrupted.
    result.interrupted ||= lock.interrupted && statePreserved;
  }

  return result;
}

async function recordKeptAccessKeys(
  kept: ReadonlyArray<{ logicalId: string; resourceType: unknown; physicalId: unknown }>,
  result: { errorCount: number },
  logger: { error(message: string): void }
): Promise<boolean> {
  for (const entry of kept) {
    try {
      await keepRetainedAccessKeys(entry.resourceType, entry.logicalId, entry.physicalId);
    } catch (error) {
      logger.error(safeMsg`  ✗ ${describeAwsFailure(error).detail}`);
      result.errorCount++;
      return false;
    }
  }
  return true;
}

/** Rollback orphans the state carries: they stay in AWS once the state goes. */
function orphanRowsOf(state: StackState): Array<{
  logicalId: string;
  resourceType: unknown;
  physicalId: unknown;
}> {
  const rows: unknown = state.orphans;
  if (!Array.isArray(rows)) return [];
  return (
    rows as Array<{
      logicalId?: unknown;
      state?: { resourceType?: unknown; physicalId?: unknown };
    } | null>
  )
    .filter((row) => typeof row?.logicalId === 'string')
    .map((row) => ({
      logicalId: row!.logicalId as string,
      resourceType: row!.state?.resourceType,
      physicalId: row!.state?.physicalId,
    }));
}
