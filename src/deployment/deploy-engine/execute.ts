import { stampSupersededJournalSegments } from '../../types/state/superseded-journal-segments.js';
import { stampsJournalBeforeCleanup } from './stamp-before-cleanup.js';
import { preRollbackStateOf } from './execute/pre-rollback-state.js';
import { recordStackAccessKeys } from '../stack-access-keys.js';
import { deleteDroppedCustomLeftovers, LeftoverRun } from './create-over-leftover.js';
import { exportsToCompareAfterUpdates } from './late-export-check.js';
import { redactOutputs } from './masking.js';
import { handMaskedOutputsUp } from './output-digests.js';
import { phaseScopeForStack, timePhase } from '../../utils/phase-timings.js';
import { writeRollbackJournalSegment } from './rollback.js';
import { warnUnretriedReplacedDeletes } from './replacement.js';
import { owedOldCopies, runCleanupPhase, runOrQueueCleanups } from './nested-cleanup.js';
import {
  type CleanupsBelow,
  NestedCleanupQueue,
  getNestedCleanupQueue,
  withNestedCleanupQueue,
} from '../nested-cleanup-scope.js';
import { dropHeldSuperseded, supersededResourcesOf } from '../superseded-resources.js';
import {
  type DeployEngine,
  type ProvisionCounts,
  InterruptedError,
  crossStackReadsForPartialSave,
} from '../deploy-engine.js';
import type { DagBuilder } from '../../analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import {
  type ResourceChange,
  type ResourceState,
  STATE_SCHEMA_VERSION_CURRENT,
  type StackState,
  type SupersededResourceRecord,
  exportNamesCarriedFrom,
  stackInstanceIdCarriedFrom,
  orphansCarriedFrom,
  skippedOutputsCarriedFrom,
} from '../../types/state.js';
import { cyan } from '../../utils/colors.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../utils/display-safe.js';
import { DagExecutor } from '../dag-executor.js';
import { hasPending, nearestMemberDependencies } from './dependencies.js';
import { orderInlinePolicyWriters } from '../inline-policy-claims.js';
import { withSharedDrainBudget } from '../drain-budget.js';
import type { CompletedOperation, FailedOperation } from '../rollback-executor.js';
import {
  deployStackRecordsView,
  dropPendingObservedEntries,
  dropPendingObservedKey,
  type InFlightWrite,
} from '../stack-records-scope.js';
import { resolveOutputs } from './outputs.js';
import { withTemplateDependencies } from './record-shape.js';
import { type ReportedCreateToSettle, recordUnsettledMarks } from './execute/helpers.js';
import { enqueueLostChildren } from './execute/lost-children.js';
import { provisionCreateUpdateNode } from './execute/provision-node.js';
import { holdForNestedApprovals } from './execute/nested-approval-hold.js';
import {
  type QueuedRemovalMode,
  cleanupPassFlusher,
  removalCleanup,
} from './execute/cleanup-removals.js';
import { settleFailedDeployRecords } from './execute/failed-deploy-records.js';
import type { FailureToDiagnose } from '../diagnosis/target.js';
import { rollbackFailedDeploy } from './execute/rollback-after-failure.js';
import type { DeployRun } from './execute/run.js';
import { pruneStoppedSiblingMembersBestEffort } from './observed-capture.js';
import { refuseDeferredExportChanges } from './deploy-flow/plan-checks.js';
import { getAppStackRecords } from '../app-stack-records.js';
import { type ForceQuitFlushRegistrar, withForceQuitFlushScope } from '../force-quit-journal.js';
import { ExpiryCheckpointer } from './execute/expiry-checkpoint.js';
import { segmentsToSupersede } from './execute/journal-checkpoint.js';
import { dropJournalCheckpoint } from './rollback/journal-write.js';
import { reportExpiredCredentials } from './execute/expired-credentials-report.js';
import { isExpiredCredentialsError } from '../../utils/expired-credentials.js';
import { forceQuitFlusher } from './execute/force-quit-flush.js';
import { RemovalMarking } from './execute/removal-marker.js';
import type { AffectedExport } from '../export-change-guard.js';
import { refreshAcceptedWrites } from './execute/own-update-marks.js';
import { retryStateSaveOverOwnWrite } from '../../state/state-save-conflict.js';
import { StateError } from '../../utils/error-handler.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';

export function executeDeployment(
  ...args: ExecuteDeploymentArgs
): ReturnType<typeof executeDeploymentBody> {
  const [engine] = args;
  const run = async (): ReturnType<typeof executeDeploymentBody> => {
    try {
      return await withForceQuitFlushScope((register) => executeDeploymentBody(register, ...args));
    } finally {
      await engine.journalCheckpoint.stop();
    }
  };
  if (engine.options.parentStackInfo !== undefined) return run();
  return withNestedCleanupQueue(new NestedCleanupQueue(), run);
}

type ExecuteDeploymentArgs =
  Parameters<typeof executeDeploymentBody> extends [ForceQuitFlushRegistrar, ...infer Rest]
    ? Rest
    : never;

async function executeDeploymentBody(
  registerForceQuitFlush: ForceQuitFlushRegistrar,
  engine: DeployEngine,
  template: CloudFormationTemplate,
  currentState: StackState,
  changes: Map<string, ResourceChange>,
  dag: ReturnType<DagBuilder['buildGraph']>,
  executionLevels: string[][],
  stackName: string,
  outputsDigestSource: CloudFormationTemplate,
  parameterValues?: Record<string, unknown>,
  conditions?: Record<string, boolean>,
  currentEtag?: string,
  progress?: { current: number; total: number },
  migrationPending = false,
  deferredExports: readonly AffectedExport[] = []
): Promise<{
  state: StackState;
  actualCounts: ProvisionCounts;
  completedOperations: CompletedOperation[];
}> {
  const concurrency = engine.options.concurrency!;
  const nestedCleanups =
    engine.options.parentStackInfo === undefined ? getNestedCleanupQueue() : undefined;
  engine.deployChanges = changes;
  const newResources: Record<string, ResourceState> = { ...currentState.resources };
  engine.deployStateResources = newResources;
  recordStackAccessKeys({ resources: newResources });
  const actualCounts: ProvisionCounts = {
    created: 0,
    updated: 0,
    deleted: 0,
    skipped: 0,
    deleteSkipped: 0,
    updatePartial: 0,
    nestedUpdatePartial: 0,
  };
  const completedOperations: CompletedOperation[] = [];
  const failedOperations: FailedOperation[] = [];
  const failuresToDiagnose: FailureToDiagnose[] = [];
  const reportedCreatesToSettle: ReportedCreateToSettle[] = [];
  let pendingMigration = migrationPending;
  // Capture once: per-resource saves reassign `currentEtag` mid-run.
  const initialDeploy = currentEtag === undefined;

  const phaseScope = phaseScopeForStack(stackName, engine.stackRegion);
  let saveChain: Promise<void> = Promise.resolve();
  // At most one save queues behind the in-flight one; it reads the live records when it starts.
  let queuedSave: string[] | undefined;
  let stateBehind = false;
  let savedResources: Readonly<Record<string, ResourceState>> = currentState.resources;
  let resolvedOutputFields:
    | Pick<StackState, 'outputs' | 'exportNames' | 'skippedOutputs'>
    | undefined;
  // `ownWriteRetry`: a PUT that landed but lost its answer makes every later `If-Match` save fail.
  const savePartialState = async (
    savedFor: string,
    { ownWriteRetry = false }: { ownWriteRetry?: boolean } = {}
  ): Promise<void> => {
    const persistedImports = [...engine.recordedImports];
    const saving = { ...newResources };
    const normalizeName = engine.crossStackReadKeyNormalizer();
    const partialState: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: engine.stackRegion,
      stackName: currentState.stackName,
      resources: newResources,
      ...(resolvedOutputFields ?? {
        outputs: currentState.outputs,
        ...exportNamesCarriedFrom(currentState),
        ...skippedOutputsCarriedFrom(currentState),
      }),
      ...orphansCarriedFrom(currentState),
      ...stackInstanceIdCarriedFrom(currentState),
      ...crossStackReadsForPartialSave(
        currentState,
        persistedImports,
        engine.recordedOutputReads,
        normalizeName
      ),
      lastModified: Date.now(),
    };
    const migrate = pendingMigration;
    const expectedEtag = migrate ? undefined : currentEtag;
    try {
      currentEtag = await timePhase(phaseScope, 'per-resource save', () =>
        engine.stateBackend.saveState(
          stackName,
          engine.stackRegion,
          engine.withParentInfo(partialState),
          { ...(expectedEtag !== undefined && { expectedEtag }), migrateLegacy: migrate }
        )
      );
    } catch (error) {
      if (!ownWriteRetry || migrate) {
        stateBehind = true;
        throw error;
      }
      try {
        currentEtag = await retryStateSaveOverOwnWrite(
          engine.stateBackend,
          stackName,
          engine.stackRegion,
          engine.withParentInfo(partialState)
        );
      } catch (retryError) {
        stateBehind = true;
        throw retryError;
      }
    }
    stateBehind = false;
    savedResources = saving;
    if (migrate) pendingMigration = false;
    engine.importRecheck.afterSave(persistedImports, normalizeName);
    engine.logger.debug(safeMsg`State saved after ${savedFor}`);
  };
  const saveStateAfterResource = (logicalId: string): void => {
    if (queuedSave !== undefined) {
      queuedSave.push(logicalId);
      return;
    }
    const savedIds = [logicalId];
    queuedSave = savedIds;
    saveChain = saveChain.then(async () => {
      // Clear before any await: later completions are not in this save and must queue the next
      // one.
      queuedSave = undefined;
      const savedFor = savedIds.join(', ');
      try {
        await savePartialState(savedFor);
      } catch (error) {
        engine.logger.warn(
          safeMsg`Failed to save state after ${savedFor}: ${asIsMessage(describeAwsFailure(error).detail)}`
        );
      }
    });
  };
  engine.saveRecordNow = async (logicalId: string): Promise<void> => {
    saveStateAfterResource(logicalId);
    await saveChain;
    if (!stateBehind) return;
    const retry = saveChain.then(async () => {
      if (stateBehind) await savePartialState(`${logicalId} (retry)`, { ownWriteRetry: true });
    });
    saveChain = retry.catch(() => undefined);
    await retry;
  };
  // Write-ahead: update the live record first and await the save; on failure the caller must send
  // nothing.
  engine.writeAheadRecord = async (logicalId: string, record: ResourceState): Promise<void> => {
    if (currentEtag === undefined) {
      throw new Error('there is no state record to write ahead to');
    }
    newResources[logicalId] = record;
    const ahead = saveChain.then(() => savePartialState(`${logicalId} (write-ahead)`));
    saveChain = ahead.catch(() => undefined);
    await ahead;
  };

  const deleteChanges = new Set(
    Array.from(changes.entries())
      .filter(([_, change]) => change.changeType === 'DELETE')
      .map(([logicalId]) => logicalId)
  );

  const startedUpdates = new Set<string>();
  const settledUpdates = new Set<string>();
  const inFlightWrites = new Map<string, { write: InFlightWrite; settle: (ok: boolean) => void }>();
  engine.stackRecordsView = deployStackRecordsView(
    newResources,
    currentState.resources,
    deleteChanges,
    (logicalId) => startedUpdates.has(logicalId) && !settledUpdates.has(logicalId),
    () => [...inFlightWrites.values()].map(({ write }) => write),
    (logicalId) =>
      engine.replacementRun.updateWasReplaced.get(logicalId) === true ||
      completedOperations.some((op) => op.logicalId === logicalId && op.changeType === 'CREATE'),
    (logicalId, key) => dropPendingObservedKey(engine.observedCapture, logicalId, key),
    engine.replacementRun.oldDeletedBeforeCreate,
    {
      state: currentState,
      segments: engine.replacementRun.ccCreateSegments,
      resumes: engine.resumedCreates,
    },
    (logicalId, key, detached) =>
      dropPendingObservedEntries(engine.observedCapture, logicalId, key, detached),
    stackName
  );
  const tree = getNestedCleanupQueue()?.tree;
  tree?.views.set(stackName, engine.stackRecordsView);
  tree?.rewound.delete(stackName);
  if (tree !== undefined && engine.options.parentStackInfo === undefined) {
    getAppStackRecords()?.started({ stackName, region: engine.stackRegion }, tree);
  }
  engine.leftoverRun = new LeftoverRun(currentState);
  engine.replacementRun.deferredReplacedDeletes = new Map();
  engine.replacementRun.supersededHost = currentState;
  engine.replacementRun.deleteMarking.bind(
    currentState,
    (onStart) => {
      const save = saveChain.then(() => {
        onStart();
        return savePartialState('replacement delete (marker)');
      });
      saveChain = save.catch(() => undefined);
      return save;
    },
    stackName
  );
  dropHeldSuperseded(currentState, currentState.resources);
  let carriedSuperseded = supersededResourcesOf(currentState);

  const run: DeployRun = {
    engine,
    template,
    currentState,
    changes,
    dag,
    stackName,
    parameterValues,
    conditions,
    progress,
    newResources,
    actualCounts,
    completedOperations,
    failedOperations,
    failuresToDiagnose,
    reportedCreatesToSettle,
    phaseScope,
    saveStateAfterResource,
    deleteChanges,
    startedUpdates,
    settledUpdates,
    inFlightWrites,
    inFlightCreatedSinks: new Map(),
  };

  let createUpdateExecutor: DagExecutor<ResourceChange> | undefined;
  const checkpointer = new ExpiryCheckpointer(
    run,
    { executors: () => [createUpdateExecutor], saveChain: () => saveChain },
    initialDeploy
  );
  engine.journalCheckpoint.stop = () => checkpointer.stop();
  const flush = forceQuitFlusher(
    run,
    {
      executors: () => [createUpdateExecutor],
      saveChain: () => saveChain,
      saveRecords: () => {
        const save = saveChain.then(() => savePartialState('in-flight records (force-quit)'));
        saveChain = save.catch(() => undefined);
        return save.then(
          () => true,
          () => false
        );
      },
    },
    initialDeploy
  );
  const registration = registerForceQuitFlush(async () => {
    await checkpointer.stop();
    return flush();
  });
  const forceQuit = {
    takeOver: async (): Promise<boolean> => {
      await checkpointer.stop();
      return registration.takeOver();
    },
  };
  checkpointer.start();

  try {
    const createUpdateIds: string[] = [];
    for (const [id, change] of changes.entries()) {
      if (deleteChanges.has(id)) continue;
      if (change.changeType === 'NO_CHANGE') continue;
      createUpdateIds.push(id);
    }

    if (createUpdateIds.length === 0) engine.options.onApprovalSettled?.();
    if (createUpdateIds.length > 0) {
      engine.logger.info(
        safeMsg`${cyan('Deploying')} ${cyan(createUpdateIds.length)} resource(s) (DAG: ${executionLevels.length} levels, max parallel: ${concurrency})`
      );

      const createUpdates = new DagExecutor<ResourceChange>(phaseScope);
      createUpdateExecutor = createUpdates;
      const provisionable = new Set(createUpdateIds);
      const createUpdateDeps = nearestMemberDependencies(
        createUpdateIds,
        (id) => engine.dagBuilder.getDirectDependencies(dag, id),
        (id) => provisionable.has(id)
      );
      const levelOf = new Map<string, number>();
      executionLevels.forEach((level, at) => {
        for (const id of level) levelOf.set(id, at);
      });
      for (const { before, after } of orderInlinePolicyWriters({
        writes: createUpdateIds,
        changes,
        templateResources: template.Resources ?? {},
        stateResources: currentState.resources,
        dependencies: createUpdateDeps,
        rank: (id) => levelOf.get(id) ?? Number.MAX_SAFE_INTEGER,
      })) {
        engine.logger.debug(
          safeMsg`${after} waits for ${before}: both write an inline policy name on the same IAM principal`
        );
      }
      for (const id of createUpdateIds) {
        createUpdates.add({
          id,
          dependencies: createUpdateDeps.get(id)!,
          state: 'pending',
          data: changes.get(id)!,
        });
      }

      const approvalHold = holdForNestedApprovals(
        engine.options,
        createUpdates,
        createUpdateIds,
        changes
      );
      const provisionNode = (node: { id: string; data: ResourceChange }): Promise<void> =>
        approvalHold(node, () =>
          provisionCreateUpdateNode(
            run,
            createUpdates,
            (executor) => enqueueLostChildren(run, executor),
            node
          )
        );

      try {
        await createUpdates.execute(
          concurrency,
          provisionNode,
          () => engine.interrupted || engine.importRecheck.refused
        );
      } finally {
        await timePhase(phaseScope, 'wait for queued saves (create/update)', () => saveChain);
      }

      if (engine.interrupted && hasPending(createUpdates)) {
        throw new InterruptedError(engine.interruptCause ?? 'user');
      }
    }
    await engine.importRecheck.settle(stackName, false);

    await deleteDroppedCustomLeftovers(engine, stackName, template.Resources ?? {});

    // Must stay inside this `try` and before any DELETE, so a refusal can still be rolled back.
    await refuseDeferredExportChanges(engine, {
      stackName,
      deferred: exportsToCompareAfterUpdates(engine, deferredExports),
      currentState,
      resources: newResources,
      resolve: (value) => {
        const context = engine.outputsDeps().buildResolverContext(
          {
            template,
            resources: newResources,
            ...(parameterValues && { parameters: parameterValues }),
            ...(conditions && { conditions }),
          },
          stackName
        );
        return engine.resolver.resolve(value, { ...context, publishes: true });
      },
    });
  } catch (error) {
    // Repeated on purpose: a call abandoned at its deadline may mark after the failure was
    // recorded.
    recordUnsettledMarks(engine, newResources);
    warnUnretriedReplacedDeletes(
      engine.replacementRun,
      engine.replacementDeps(),
      engine.interruptCause === 'user' ? 'interrupted' : 'failed'
    );
    nestedCleanups?.abandon(engine.interruptCause === 'user' ? 'interrupted' : 'failed');
    await settleFailedDeployRecords(run);
    pruneStoppedSiblingMembersBestEffort(
      engine.logger,
      currentState.resources,
      newResources,
      engine.replacementRun,
      template
    );

    let credentialsExpired = false;
    // Save before rollback, or resources that were created can be left in AWS but not in state.
    try {
      const preRollbackState = preRollbackStateOf(engine, currentState, newResources);
      const migrate = pendingMigration;
      const expectedEtag = migrate ? undefined : currentEtag;
      currentEtag = await engine.stateBackend.saveState(
        stackName,
        engine.stackRegion,
        engine.withParentInfo(preRollbackState),
        { ...(expectedEtag !== undefined && { expectedEtag }), migrateLegacy: migrate }
      );
      if (migrate) pendingMigration = false;
      engine.logger.debug('Partial state saved before rollback (orphaned resource tracking)');
    } catch (saveError) {
      credentialsExpired = isExpiredCredentialsError(saveError);
      engine.logger.warn(
        safeMsg`Failed to save partial state before rollback: ${asIsMessage(describeAwsFailure(saveError).detail)}`
      );
    }

    // `takeOver` waits for a started force-quit flush; writing a second segment would replay
    // operations twice.
    if (await forceQuit.takeOver()) {
      refreshAcceptedWrites(engine, failedOperations);
      if (credentialsExpired) reportExpiredCredentials(run, savedResources);
      else await rollbackFailedDeploy(run, error, initialDeploy, currentEtag);
    }

    throw error;
  }

  // On failure, persist state before rethrowing: the AWS resources already exist.
  let outputs: Record<string, unknown>;
  try {
    outputs = await withSharedDrainBudget(() =>
      resolveOutputs(
        engine.outputsRun,
        engine.outputsDeps(),
        template,
        newResources,
        stackName,
        outputsDigestSource,
        parameterValues,
        conditions,
        currentState.outputs
      )
    );
    const resolvedOutputsBeforeRedaction = outputs;
    outputs = redactOutputs(engine.maskingDeps(), outputs);
    await handMaskedOutputsUp(engine, {
      stackName,
      template,
      resources: newResources,
      conditions,
      resolved: resolvedOutputsBeforeRedaction,
      redacted: outputs,
      changes,
    });
    resolvedOutputFields = {
      outputs,
      // Write even when `[]`: an absent set reads as unknown.
      exportNames: [...engine.outputsRun.resolvedExportNames],
      ...(engine.outputsRun.skippedOutputs && {
        skippedOutputs: { ...engine.outputsRun.skippedOutputs },
      }),
    };
  } catch (outputError) {
    const journalHere = await forceQuit.takeOver();
    warnUnretriedReplacedDeletes(engine.replacementRun, engine.replacementDeps(), 'failed');
    nestedCleanups?.abandon('failed');
    pruneStoppedSiblingMembersBestEffort(
      engine.logger,
      currentState.resources,
      newResources,
      engine.replacementRun,
      template
    );
    await persistStateAfterOutputFailure(
      engine,
      stackName,
      currentState,
      newResources,
      currentEtag,
      pendingMigration
    );
    if (journalHere) {
      await writeRollbackJournalSegment(
        engine.rollbackDeps(),
        stackName,
        completedOperations,
        failedOperations,
        'no-rollback-failure',
        initialDeploy
      );
    }
    throw outputError;
  }

  const successState = (): StackState => ({
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: engine.stackRegion,
    stackName: currentState.stackName,
    resources: newResources,
    ...orphansCarriedFrom(currentState),
    ...stackInstanceIdCarriedFrom(currentState),
    ...resolvedOutputFields!,
    ...(engine.recordedImports.length > 0 && { imports: [...engine.recordedImports] }),
    ...(engine.recordedOutputReads.length > 0 && {
      outputReads: [...engine.recordedOutputReads],
    }),
    lastModified: Date.now(),
  });

  // Re-save before `takeOver`: after it a force-quit journals nothing, and the final save may
  // fail.
  await saveChain;
  if (stateBehind) {
    const resave = saveChain.then(() =>
      savePartialState('every record (a save failed earlier)', { ownWriteRetry: true })
    );
    saveChain = resave.catch(() => undefined);
    try {
      await resave;
    } catch (saveError) {
      if (!(await forceQuit.takeOver())) throw new InterruptedError('user');
      const expired = isExpiredCredentialsError(saveError);
      if (expired) reportExpiredCredentials(run, savedResources);
      warnUnretriedReplacedDeletes(engine.replacementRun, engine.replacementDeps(), 'failed');
      nestedCleanups?.abandon('failed');
      pruneStoppedSiblingMembersBestEffort(
        engine.logger,
        currentState.resources,
        newResources,
        engine.replacementRun,
        template
      );
      const journaled = await writeRollbackJournalSegment(
        engine.rollbackDeps(),
        stackName,
        completedOperations,
        failedOperations,
        'no-rollback-failure',
        initialDeploy
      );
      const rollback = proseQuoted(cdkdRemedy('cdkd rollback'));
      throw new StateError(
        safeMsg`State could not be saved after every resource was provisioned: ${asIsMessage(describeAwsFailure(saveError).detail)}. ` +
          (journaled
            ? safeMsg`This deploy's operations are recorded in the rollback journal; run ${rollback} to revert them before the next deploy, which does not know the resources this one created and would create them again.`
            : expired
              ? 'The message above says what to run next.'
              : safeMsg`Writing the rollback journal failed too, so the resources this deploy created are recorded nowhere: check AWS for them before the next deploy, which would create them again.`),
        saveError instanceof Error ? saveError : undefined
      );
    }
  }
  if (!(await forceQuit.takeOver())) throw new InterruptedError('user');
  // Every record is saved, and the cleanup deletes what a replay of the checkpoint would go back to.
  await dropJournalCheckpoint(engine.rollbackDeps(), stackName);
  const removals = removalCleanup(run);
  const marking = removals === undefined ? undefined : new RemovalMarking(removals);
  const saveMarker = (): Promise<void> => {
    const save = saveChain.then(() => savePartialState('removal deletes (marker)'));
    saveChain = save.catch(() => undefined);
    return save;
  };
  if (removals !== undefined) {
    registerForceQuitFlush(
      cleanupPassFlusher(
        engine,
        () => saveChain,
        () => {
          if (!marking!.started) return Promise.resolve();
          marking!.settle(currentState, newResources, removals.progress.inFlight);
          return saveMarker();
        }
      )
    );
  }

  // Cleanup deletes must follow output resolution, so an output-failure journal never covers
  // deletes already made.
  if (engine.interrupted) {
    warnUnretriedReplacedDeletes(engine.replacementRun, engine.replacementDeps(), 'interrupted');
    actualCounts.deleteSkipped += nestedCleanups?.abandon('interrupted') ?? 0;
    actualCounts.deleteSkipped += removals?.keepAll('interrupted') ?? 0;
  } else {
    const releasedSomething =
      deleteChanges.size > 0 ||
      completedOperations.some(
        (op) =>
          op.changeType === 'UPDATE' &&
          op.previousState !== undefined &&
          op.physicalId !== undefined &&
          op.physicalId !== op.previousState.physicalId
      );
    const cleanup = (
      carried: readonly SupersededResourceRecord[],
      counts: ProvisionCounts,
      queuedRemovals?: QueuedRemovalMode,
      below?: CleanupsBelow
    ): Promise<void> =>
      runCleanupPhase(engine, {
        stackName,
        counts,
        completedOperations,
        host: currentState,
        carried,
        resources: newResources,
        releasedSomething,
        ...(removals !== undefined && { removals: removals.pass(queuedRemovals) }),
        below,
        previous: currentState.resources,
      });
    const stampBefore = currentState.supersededJournalSegments;
    const runOwn = async (below?: CleanupsBelow): Promise<void> => {
      try {
        try {
          if (stampsJournalBeforeCleanup(engine, currentState)) {
            stampSupersededJournalSegments(currentState, segmentsToSupersede(engine, currentState));
            const stamp = saveChain.then(() =>
              savePartialState('the superseded journal', { ownWriteRetry: true })
            );
            saveChain = stamp.catch(() => undefined);
            await stamp;
          }
          if (marking !== undefined) {
            actualCounts.deleteSkipped += await marking.start(
              currentState,
              (logicalId) => Object.hasOwn(newResources, logicalId),
              saveMarker,
              engine.logger,
              stackName
            );
          }
          await cleanup(carriedSuperseded, actualCounts, undefined, below);
          actualCounts.deleteSkipped += engine.replacementRun.refusedOldCopies;
        } finally {
          marking?.settle(currentState, newResources);
          await timePhase(phaseScope, 'wait for queued saves (cleanup)', () => saveChain);
        }
      } catch (cleanupError) {
        // No automatic rollback: every change landed, and CloudFormation never rolls back a
        // cleanup.
        warnUnretriedReplacedDeletes(engine.replacementRun, engine.replacementDeps(), 'failed');
        // This deploy did not succeed after all: `cdkd rollback` still replays the older segments.
        if (stampBefore === undefined) delete currentState.supersededJournalSegments;
        else currentState.supersededJournalSegments = stampBefore;
        await persistStateAfterOutputFailure(
          engine,
          stackName,
          currentState,
          newResources,
          currentEtag,
          pendingMigration,
          // Persist the new outputs: the previous ones may name a resource the cleanup already
          // deleted.
          { state: successState, after: 'the cleanup phase failed' }
        );
        await writeRollbackJournalSegment(
          engine.rollbackDeps(),
          stackName,
          completedOperations.map((op) =>
            engine.replacementRun.oldIdDeleteSent.has(op.logicalId)
              ? { ...op, oldPhysicalIdDeleteSent: true as const }
              : op
          ),
          failedOperations,
          'no-rollback-failure',
          initialDeploy
        );
        throw cleanupError;
      }
    };
    const queued = await runOrQueueCleanups(
      engine,
      stackName,
      currentState,
      nestedCleanups,
      actualCounts,
      (stillOwed, counts, queuedRemovals, below) =>
        cleanup(carriedSuperseded.filter(stillOwed), counts, queuedRemovals, below),
      removals,
      newResources,
      actualCounts.queuedRemovals ?? 0,
      runOwn
    );
    if (queued) {
      engine.logger.debug(safeMsg`Cleanup of ${stackName} waits for the stacks it serves`);
      if (removals !== undefined && engine.options.parentStackInfo !== undefined) {
        actualCounts.queuedRemovals = (actualCounts.queuedRemovals ?? 0) + removals.count;
      }
    }
  }

  if (engine.options.parentStackInfo !== undefined) {
    const owed = owedOldCopies(currentState, newResources);
    if (owed > 0) actualCounts.queuedRemovals = (actualCounts.queuedRemovals ?? 0) + owed;
  }

  Object.assign(
    newResources,
    withTemplateDependencies(newResources, template, {
      removalsOnly: engine.options.parentStackInfo !== undefined,
    })
  );

  return {
    state: successState(),
    actualCounts,
    completedOperations,
  };
}

/**
 * The exports index is deliberately not updated: without an `override`, state keeps the old
 * outputs and the index must match them.
 */
export async function persistStateAfterOutputFailure(
  engine: DeployEngine,
  stackName: string,
  currentState: StackState,
  newResources: Record<string, ResourceState>,
  currentEtag: string | undefined,
  pendingMigration: boolean,
  override?: { state: () => StackState; after: string }
): Promise<void> {
  const after = override?.after ?? 'output resolution failure';
  const buildState =
    override?.state ??
    ((): StackState => ({
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: engine.stackRegion,
      stackName: currentState.stackName,
      resources: newResources,
      outputs: currentState.outputs,
      ...exportNamesCarriedFrom(currentState),
      ...skippedOutputsCarriedFrom(currentState),
      ...orphansCarriedFrom(currentState),
      ...stackInstanceIdCarriedFrom(currentState),
      // Union with the pre-deploy snapshot: this run's reads alone can erase a producer region
      // still needed.
      ...crossStackReadsForPartialSave(
        currentState,
        engine.recordedImports,
        engine.recordedOutputReads,
        engine.crossStackReadKeyNormalizer()
      ),
      lastModified: Date.now(),
    }));
  try {
    const expectedEtag = pendingMigration ? undefined : currentEtag;
    await engine.stateBackend.saveState(
      stackName,
      engine.stackRegion,
      engine.withParentInfo(buildState()),
      {
        ...(expectedEtag !== undefined && { expectedEtag }),
        migrateLegacy: pendingMigration,
      }
    );
    engine.logger.debug(safeMsg`State saved after ${after}`);
  } catch (saveError) {
    engine.logger.debug(
      safeMsg`Retrying state save after ${after} (ETag mismatch): ${asIsMessage(describeAwsFailure(saveError).detail)}`
    );
    try {
      await retryStateSaveOverOwnWrite(
        engine.stateBackend,
        stackName,
        engine.stackRegion,
        engine.withParentInfo(buildState())
      );
      engine.logger.debug(safeMsg`State saved after ${after} (retry succeeded)`);
    } catch (retryError) {
      engine.logger.warn(
        safeMsg`Failed to save state after ${after}: ${asIsMessage(describeAwsFailure(retryError).detail)} — resources were provisioned but not recorded; run deploy again to reconcile.`
      );
    }
  }
}
