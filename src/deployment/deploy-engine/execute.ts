import { redactOutputs, rememberRecoverableMaskedOutputs } from './masking.js';
import { phaseScopeForStack, timePhase } from '../../utils/phase-timings.js';
import { writeRollbackJournalSegment } from './rollback.js';
import { warnUnretriedReplacedDeletes } from './replacement.js';
import { owedOldCopies, runCleanupPhase, runOrQueueCleanups } from './nested-cleanup.js';
import {
  NestedCleanupQueue,
  getNestedCleanupQueue,
  withNestedCleanupQueue,
} from '../nested-cleanup-scope.js';
import {
  isSupersededHeldBySameType,
  removeSuperseded,
  supersededResourcesOf,
} from '../superseded-resources.js';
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
import { rollbackFailedDeploy } from './execute/rollback-after-failure.js';
import type { DeployRun } from './execute/run.js';
import { pruneStoppedSiblingMembersBestEffort } from './observed-capture.js';
import { refuseDeferredExportChanges } from './deploy-flow/plan-checks.js';
import { type ForceQuitFlushRegistrar, withForceQuitFlushScope } from '../force-quit-journal.js';
import { forceQuitFlusher } from './execute/force-quit-flush.js';
import type { AffectedExport } from '../export-change-guard.js';
import { retryStateSaveOverOwnWrite } from '../../state/state-save-conflict.js';
import { StateError } from '../../utils/error-handler.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { noteChildProgress } from '../prior-attempt-scope.js';

/**
 * Execute deployment by processing resources via event-driven DAG dispatch.
 *
 * - CREATE/UPDATE follow forward dependency order (a node starts as soon as
 *   ALL of its dependencies are completed — does not wait for unrelated
 *   siblings in the same "level")
 * - a resource removed from the template is deleted in the cleanup pass, once
 *   the deploy succeeded, in reverse dependency order beside the replaced
 *   resources' old copies (go-to-k/cdkd#7209)
 *
 * A ROOT engine (no `parentStackInfo`) binds the nested cleanup queue its
 * descendants' cleanup phases wait in (go-to-k/cdkd#6398). Every run's
 * force-quit flusher (go-to-k/cdkd#6894) is removed when the run settles.
 */
export function executeDeployment(
  ...args: ExecuteDeploymentArgs
): ReturnType<typeof executeDeploymentBody> {
  const [engine, , , , , , stackName] = args;
  // go-to-k/cdkd#8256: from here a nested child may change resources.
  noteChildProgress(stackName, 'executing');
  const run = (): ReturnType<typeof executeDeploymentBody> =>
    withForceQuitFlushScope((register) => executeDeploymentBody(register, ...args));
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
  /** The pre-resolution snapshot for the skipped-outputs digests (issue #2740); see `doDeploy`. */
  outputsDigestSource: CloudFormationTemplate,
  parameterValues?: Record<string, unknown>,
  conditions?: Record<string, boolean>,
  currentEtag?: string,
  progress?: { current: number; total: number },
  migrationPending = false,
  /** go-to-k/cdkd#6865: exports judged once the custom resources they read are updated. */
  deferredExports: readonly AffectedExport[] = []
): Promise<{
  state: StackState;
  actualCounts: ProvisionCounts;
  /** Issue #3754: journaled by a NESTED engine on success. */
  completedOperations: CompletedOperation[];
}> {
  const concurrency = engine.options.concurrency!;
  // go-to-k/cdkd#6398: the queue a root engine drains at its cleanup phase.
  const nestedCleanups =
    engine.options.parentStackInfo === undefined ? getNestedCleanupQueue() : undefined;
  engine.deployChanges = changes;
  const newResources: Record<string, ResourceState> = { ...currentState.resources };
  // go-to-k/cdkd#4821: read by a replacement's delete of its old copy.
  engine.deployStateResources = newResources;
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
  // #1198: the op(s) that FAILED mid-deploy (usually one; concurrent
  // siblings can add more). Journaled alongside completedOperations so
  // `cdkd rollback --revert-failed` can optionally revert them.
  const failedOperations: FailedOperation[] = [];
  // go-to-k/cdkd#5511: the failed operations whose deadline fired with no
  // mark, completed from their provider's report when the failure is saved.
  const reportedCreatesToSettle: ReportedCreateToSettle[] = [];
  // Tracked here so the FIRST per-resource save sweeps the legacy key; we
  // don't want to delete it on every save.
  let pendingMigration = migrationPending;
  // Issue #1183: the stack's FIRST deploy (no prior state loaded), read by the
  // journal segments so `cdkd rollback` deletes state.json once everything is
  // unwound. Captured once, here: go-to-k/cdkd#7421 lets the per-resource saves
  // create the record, which reassigns `currentEtag` mid-run.
  const initialDeploy = currentEtag === undefined;

  // go-to-k/cdkd#5200: inert unless CDKD_PHASE_TIMINGS=1.
  const phaseScope = phaseScopeForStack(stackName, engine.stackRegion);
  // Serialize per-resource state saves to avoid ETag conflicts from concurrent writes
  let saveChain: Promise<void> = Promise.resolve();
  // go-to-k/cdkd#5200: at most ONE save waits behind the one in flight. A
  // queued save builds its state from the live records when it STARTS, so it
  // already carries every resource that completes before then, and a second
  // queued save would write the same records again: a completion that finds a
  // save queued joins it instead of queueing another S3 write.
  let queuedSave: string[] | undefined;
  // go-to-k/cdkd#7700: the last settled save failed, so state.json may lack a
  // record the run built (a per-resource save failing only warns).
  let stateBehind = false;
  // go-to-k/cdkd#7209: once the outputs resolved, a save (the cleanup pass's
  // removal deletes) records them, as the success save will.
  let resolvedOutputFields:
    | Pick<StackState, 'outputs' | 'exportNames' | 'skippedOutputs'>
    | undefined;
  // One per-resource save of the live records; rejects when the save fails.
  // `ownWriteRetry` (go-to-k/cdkd#7700's re-save): a conditional write that
  // failed is retried once over this process's own landed write (#7523), as
  // an earlier save whose PUT landed but whose answer was lost leaves every
  // later `If-Match` save refused.
  const savePartialState = async (
    savedFor: string,
    { ownWriteRetry = false }: { ownWriteRetry?: boolean } = {}
  ): Promise<void> => {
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
      // Issue #2057: the UNION of the pre-deploy snapshot and what THIS
      // session resolved. See `crossStackReadsForPartialSave` — writing the
      // snapshot alone left a failed deploy's persisted record denying a
      // cross-stack read its own resources were built from.
      ...crossStackReadsForPartialSave(
        currentState,
        engine.recordedImports,
        engine.recordedOutputReads,
        engine.crossStackReadKeyNormalizer()
      ),
      lastModified: Date.now(),
    };
    // Migration is a one-shot tail on the first save; subsequent saves
    // overwrite the new key in-place under optimistic locking.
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
        // The retry's reason (a refusal names whose record it is) over the
        // first attempt's, which a lost answer makes a bare ETag mismatch.
        stateBehind = true;
        throw retryError;
      }
    }
    stateBehind = false;
    if (migrate) pendingMigration = false;
    engine.logger.debug(safeMsg`State saved after ${savedFor}`);
  };
  // go-to-k/cdkd#7421: on a FIRST deploy too. The first save creates the
  // record (no ETag to match yet), so a force-quit, a kill or a power loss
  // leaves the resources made so far in state, not only in AWS.
  const saveStateAfterResource = (logicalId: string): void => {
    if (queuedSave !== undefined) {
      queuedSave.push(logicalId);
      return;
    }
    const savedIds = [logicalId];
    queuedSave = savedIds;
    saveChain = saveChain.then(async () => {
      // Started: a completion from here on is not in this save's records, so
      // it queues the next one. Before any await.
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
  // go-to-k/cdkd#6824: the write-ahead of a rotated secret send. The record
  // goes live in memory first, so any save from here on (a queued one
  // included) carries it; this save is awaited and its failure is the
  // caller's, which then sends nothing.
  engine.writeAheadRecord = async (logicalId: string, record: ResourceState): Promise<void> => {
    if (currentEtag === undefined) {
      throw new Error('there is no state record to write ahead to');
    }
    newResources[logicalId] = record;
    const ahead = saveChain.then(() => savePartialState(`${logicalId} (write-ahead)`));
    saveChain = ahead.catch(() => undefined);
    await ahead;
  };

  // Separate DELETE operations from CREATE/UPDATE
  const deleteChanges = new Set(
    Array.from(changes.entries())
      .filter(([_, change]) => change.changeType === 'DELETE')
      .map(([logicalId]) => logicalId)
  );

  // go-to-k/cdkd#4492: the stack's records, for a provider whose AWS object two
  // records of this stack can share (a `SecurityGroupIngress` rule). A record
  // whose UPDATE is IN FLIGHT is in neither view until it completes; a pending
  // one still describes what AWS serves, and stays.
  const startedUpdates = new Set<string>();
  const settledUpdates = new Set<string>();
  // Every create / update in flight, with the promise its settlement resolves:
  // a write that met its twin's identical rule waits for it (#4492).
  const inFlightWrites = new Map<string, { write: InFlightWrite; settle: (ok: boolean) => void }>();
  engine.stackRecordsView = deployStackRecordsView(
    newResources,
    currentState.resources,
    deleteChanges,
    (logicalId) => startedUpdates.has(logicalId) && !settledUpdates.has(logicalId),
    () => [...inFlightWrites.values()].map(({ write }) => write),
    // go-to-k/cdkd#6722: created by this deploy, or replaced by an update
    // that answered `wasReplaced`: the record's identity id is the one this
    // run's create answered, so an attach to it needs no compare read.
    (logicalId) =>
      engine.replacementRun.updateWasReplaced.get(logicalId) === true ||
      completedOperations.some((op) => op.logicalId === logicalId && op.changeType === 'CREATE'),
    // go-to-k/cdkd#7784: a detach drops the key from a pending readback too.
    (logicalId, key) => dropPendingObservedKey(engine.observedCapture, logicalId, key)
  );
  engine.replacementRun.deferredReplacedDeletes = new Map();
  // go-to-k/cdkd#5111: a deferred delete records its old resource here, so the
  // row's save persists it; the ones an earlier deploy recorded are retried at
  // the cleanup below.
  engine.replacementRun.supersededHost = currentState;
  let carriedSuperseded = supersededResourcesOf(currentState).filter((entry) => {
    // One a record holds again (`cdkd rollback` took it back) leaves the live
    // record too, so no later recording duplicates it.
    if (!isSupersededHeldBySameType(entry, currentState.resources)) return true;
    removeSuperseded(currentState, entry);
    return false;
  });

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
    reportedCreatesToSettle,
    phaseScope,
    saveStateAfterResource,
    deleteChanges,
    startedUpdates,
    settledUpdates,
    inFlightWrites,
    inFlightCreatedSinks: new Map(),
  };

  // go-to-k/cdkd#6894: a force-quit or a closed terminal exits before any
  // segment below is written; this flusher writes one for the operations so
  // far. Taken back where this run's own path takes journaling over; the
  // scope removes it when the run settles. In memory: an uninterrupted deploy
  // makes no extra call.
  let createUpdateExecutor: DagExecutor<ResourceChange> | undefined;
  const forceQuit = registerForceQuitFlush(
    forceQuitFlusher(
      run,
      {
        executors: () => [createUpdateExecutor],
        saveChain: () => saveChain,
        // go-to-k/cdkd#7525: a record an in-flight create already built.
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
    )
  );

  try {
    // Step 1: Process CREATE/UPDATE via event-driven DAG dispatch.
    // A node starts as soon as ALL of its dependencies are completed, rather
    // than waiting for an entire "level" of unrelated siblings to finish.
    const createUpdateIds: string[] = [];
    for (const [id, change] of changes.entries()) {
      if (deleteChanges.has(id)) continue;
      if (change.changeType === 'NO_CHANGE') continue;
      createUpdateIds.push(id);
    }

    // A nested child with nothing to provision has no nested row to wait on.
    if (createUpdateIds.length === 0) engine.options.onApprovalSettled?.();
    if (createUpdateIds.length > 0) {
      engine.logger.info(
        safeMsg`${cyan('Deploying')} ${cyan(createUpdateIds.length)} resource(s) (DAG: ${executionLevels.length} levels, max parallel: ${concurrency})`
      );

      const createUpdates = new DagExecutor<ResourceChange>(phaseScope);
      createUpdateExecutor = createUpdates;
      const provisionable = new Set(createUpdateIds);
      // Only deps that are themselves being provisioned in this phase are
      // carried, but a NO_CHANGE dep is walked THROUGH to the provisioned ones
      // behind it (#6244): `MyRes` → unchanged provider function → changed
      // `onEvent` function still waits for `onEvent`.
      const createUpdateDeps = nearestMemberDependencies(
        createUpdateIds,
        (id) => engine.dagBuilder.getDirectDependencies(dag, id),
        (id) => provisionable.has(id)
      );
      // go-to-k/cdkd#4227: rows writing the same inline policy name on the same
      // IAM principal run one after another; every other row is untouched. A
      // lost child enqueued later (below) re-puts only its own names onto a
      // principal re-created under the same id, and takes no such edge.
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

      // go-to-k/cdkd#7312: nothing a nested row does not wait on starts
      // before that row's child has asked for its approval.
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
        await createUpdates.execute(concurrency, provisionNode, () => engine.interrupted);
      } finally {
        // Wait for any pending per-resource state saves before the next phase or
        // before propagating an error — prevents partial-save races.
        await timePhase(phaseScope, 'wait for queued saves (create/update)', () => saveChain);
      }

      // If SIGINT fired AND there is still un-provisioned work (some nodes
      // remained pending because dispatch was cancelled), surface it as an
      // explicit interruption so the catch path saves partial state.
      // If every node already completed before SIGINT landed, treat the deploy
      // as fully successful — matches the prior level-loop's "loop exits, no
      // check" behaviour at the very end of execution.
      if (engine.interrupted && hasPending(createUpdates)) {
        throw new InterruptedError(engine.interruptCause ?? 'user');
      }
    }

    // go-to-k/cdkd#6865: an export reading a custom resource this deploy
    // updated is refused now if its value moved and a consumer outside the run
    // imports it. Inside this `try`, before any DELETE, so the refusal takes
    // the failure path below: the automatic rollback re-sends each custom
    // resource's previous properties (CloudFormation's order: update, then the
    // export check, then the rollback), and `--no-rollback` journals instead.
    // The removed resources are deleted only in the cleanup pass below
    // (go-to-k/cdkd#7209): a failure here leaves them alive and recorded.
    await refuseDeferredExportChanges(engine, {
      stackName,
      deferred: deferredExports,
      currentState,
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
        return engine.resolver.resolve(value, context);
      },
    });
  } catch (error) {
    // go-to-k/cdkd#5380: again here, for a mark a provider made after its
    // resource's own failure was recorded (the per-resource deadline abandons
    // the call, which may still reach its irreversible write).
    recordUnsettledMarks(engine, newResources);
    warnUnretriedReplacedDeletes(
      engine.replacementRun,
      engine.replacementDeps(),
      engine.interruptCause === 'user' ? 'interrupted' : 'failed'
    );
    // go-to-k/cdkd#6398: the children's queued cleanups never run; the
    // rollback below reverts each child from its journal, re-adopting them.
    nestedCleanups?.abandon(engine.interruptCause === 'user' ? 'interrupted' : 'failed');
    await settleFailedDeployRecords(run);
    // go-to-k/cdkd#6343: a sibling write that succeeded before the failure
    // stays under `--no-rollback`; the next deploy no longer sees the change.
    pruneStoppedSiblingMembersBestEffort(
      engine.logger,
      currentState.resources,
      newResources,
      engine.replacementRun,
      template
    );

    // Save partial state BEFORE rollback to track all successfully provisioned
    // resources (including those that completed concurrently with the one that
    // failed). This prevents orphaned resources — resources that exist in AWS
    // but not in the state file.
    try {
      const preRollbackState: StackState = {
        version: STATE_SCHEMA_VERSION_CURRENT,
        region: engine.stackRegion,
        stackName: currentState.stackName,
        resources: newResources,
        outputs: currentState.outputs,
        ...exportNamesCarriedFrom(currentState),
        ...skippedOutputsCarriedFrom(currentState),
        ...orphansCarriedFrom(currentState),
        ...stackInstanceIdCarriedFrom(currentState),
        // Issue #2057: the UNION of the pre-deploy snapshot and what THIS
        // session resolved. See `crossStackReadsForPartialSave` — writing the
        // snapshot alone left a failed deploy's persisted record denying a
        // cross-stack read its own resources were built from.
        ...crossStackReadsForPartialSave(
          currentState,
          engine.recordedImports,
          engine.recordedOutputReads,
          engine.crossStackReadKeyNormalizer()
        ),
        lastModified: Date.now(),
      };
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
      engine.logger.warn(
        safeMsg`Failed to save partial state before rollback: ${asIsMessage(describeAwsFailure(saveError).detail)}`
      );
    }

    // go-to-k/cdkd#6894: a force-quit flush that already started writes this
    // run's segment; a second one would replay the same operations twice.
    // `takeOver` waits for that flush, so the rethrow cannot end the process
    // mid-write.
    if (await forceQuit.takeOver()) {
      await rollbackFailedDeploy(run, error, initialDeploy, currentEtag);
    }

    throw error;
  }

  // Resolve outputs. Under --strict-getatt an unresolvable Output makes
  // resolveOutputs THROW (instead of warn-and-skip). By this point EVERY
  // resource operation already succeeded in AWS, and the throw would
  // propagate through doDeploy's catch-less try — skipping the final
  // saveState, and the per-resource saves are asynchronous and best-effort:
  // rethrowing without a save could leave the last completions (on a first
  // deploy, before go-to-k/cdkd#7421, every created resource) invisible to
  // cdkd. Persist the provisioning result FIRST, then rethrow so the deploy
  // still fails (review blocker on issue #1111 item 2).
  let outputs: Record<string, unknown>;
  try {
    // ONE drain budget for the whole pass, not one per output (issue
    // #2563). `resolveOutputs` walks `template.Outputs` sequentially and
    // calls `resolve` per output, so without this the DRAIN GRACE spendable
    // here -- after every resource exists in AWS, before `saveState`, with
    // the S3 lock held -- was `#outputs x` the cap rather than the cap, and
    // CloudFormation allows 200 outputs. It bounds the GRACE, not the pass:
    // the cap arms on a rejection, so a lookup that hangs without one is as
    // unbounded here as it ever was. The trade the wrap makes is on
    // `withSharedDrainBudget`.
    outputs = await withSharedDrainBudget(() =>
      resolveOutputs(
        engine.outputsRun,
        engine.outputsDeps(),
        template,
        newResources,
        stackName,
        outputsDigestSource,
        parameterValues,
        conditions
      )
    );
    // Redact resolved secrets out of outputs before they flow to the exports
    // index / deploy summary / state (GHSA fix). The state save
    // (`withParentInfo`), the exports-index `updateForStack` and
    // `buildDisplayOutputs` each redact this bag again when they read it
    // (issue #2814). `redactOutputs` folds the outputs pass map into
    // `engine.outputsRun.outputSecrets` — the outputs' own substituted
    // references — and `resolveOutputs` filled `engine.outputsRun.outputsTemplateSource`
    // with the unresolved values that position
    // them (#1910).
    const resolvedOutputsBeforeRedaction = outputs;
    outputs = redactOutputs(engine.maskingDeps(), outputs);
    // Issue #2274: remember, FOR THIS PROCESS ONLY, the plaintext behind any
    // output the redaction just replaced with the mask. Every cross-stack
    // route — a nested stack's `Outputs.<Key>`, `Fn::ImportValue`,
    // `Fn::GetStackOutput` — reads the producer's PERSISTED outputs, so
    // without this the first deploy of a consumer whose producer exports a
    // `NoEcho` custom-resource value would land on `***` and be refused: a
    // template that deployed before this feature. See
    // `recoverableMaskedOutputs` for why the key is a COORDINATE and not a
    // bare plaintext.
    // ONE call site, and it is here: an output that a LATER `redactOutputs`
    // newly masks — one folding in a needle a part recorded after this
    // point (issue #2814) — never enters the recoverable store. An
    // in-process cross-stack consumer of that output is then refused on
    // `***` instead of being served the plaintext, which is the fail-safe
    // direction and the reason this is stated rather than fixed.
    rememberRecoverableMaskedOutputs(
      engine.maskingDeps(),
      stackName,
      resolvedOutputsBeforeRedaction,
      outputs
    );
    resolvedOutputFields = {
      outputs,
      // Always written, `[]` included: on this path the bag was re-resolved,
      // so the set is KNOWN (issue #2193). Absent would read as "not known".
      exportNames: [...engine.outputsRun.resolvedExportNames],
      // This pass's skipped set, omitted when empty (issue #2740). Copied,
      // like the `exportNames` / `imports` spreads beside it.
      ...(engine.outputsRun.skippedOutputs && {
        skippedOutputs: { ...engine.outputsRun.skippedOutputs },
      }),
    };
  } catch (outputError) {
    // go-to-k/cdkd#6894: journaled below, unless a force-quit flush did.
    const journalHere = await forceQuit.takeOver();
    // go-to-k/cdkd#6398: the cleanup phase runs only once the outputs
    // resolved, so the journal written below never sits over deletes already
    // made; the deferred deletes are left for a rollback or the next deploy.
    warnUnretriedReplacedDeletes(engine.replacementRun, engine.replacementDeps(), 'failed');
    nestedCleanups?.abandon('failed');
    // go-to-k/cdkd#6343: every provider call succeeded, so each stopped write did.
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
    // Every resource op succeeded here — provisioning was clean, only
    // output resolution failed — so rolling back is a legitimate use case
    // (issue #1183). Record a journal segment so `cdkd rollback` can revert.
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

  // The record a successful deploy returns, built after the cleanup phase
  // (whose drops it carries through `stackInstanceIdCarriedFrom`); also what
  // a cleanup phase that threw persists, as every output already resolved.
  const successState = (): StackState => ({
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: engine.stackRegion,
    stackName: currentState.stackName,
    resources: newResources,
    ...orphansCarriedFrom(currentState),
    ...stackInstanceIdCarriedFrom(currentState),
    // Set once the outputs resolved, which they did on this path.
    ...resolvedOutputFields!,
    ...(engine.recordedImports.length > 0 && { imports: [...engine.recordedImports] }),
    ...(engine.recordedOutputReads.length > 0 && {
      outputReads: [...engine.recordedOutputReads],
    }),
    lastModified: Date.now(),
  });

  // go-to-k/cdkd#6894: every operation and output landed. The cleanup phase
  // below deletes superseded and removed resources, which a segment written
  // over it would not describe, so a force-quit from here on journals nothing;
  // one whose flush already started stops this run before any delete.
  // go-to-k/cdkd#7700: past the takeOver below a force-quit journals nothing,
  // and the final save may fail. A record a failed per-resource save left out
  // of state.json would then be recorded nowhere, so it is saved again first,
  // while the flush still covers the run. Should that save fail too, the run
  // journals its ops and throws, as the output-failure path above does.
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
      // As the output-failure path above: no cleanup phase runs.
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
            : safeMsg`Writing the rollback journal failed too, so the resources this deploy created are recorded nowhere: check AWS for them before the next deploy, which would create them again.`),
        saveError instanceof Error ? saveError : undefined
      );
    }
  }
  if (!(await forceQuit.takeOver())) throw new InterruptedError('user');
  // go-to-k/cdkd#7209: the resources removed from the template. A force-quit
  // during their deletes stops the pass and lets the queued saves land.
  const removals = removalCleanup(run);
  // The run's flush scope unregisters it when the run settles.
  if (removals !== undefined) registerForceQuitFlush(cleanupPassFlusher(engine, () => saveChain));

  // go-to-k/cdkd#4900: CloudFormation's cleanup phase, for the deletes a
  // still-unupdated dependent refused inside the DAG, and (go-to-k/cdkd#7209)
  // the removed resources. After the outputs resolved (go-to-k/cdkd#6398): an
  // output failure writes a rollback journal segment, which must not describe
  // deletes already made. CloudFormation never rolls a cleanup back: an
  // interrupt or a failed delete keeps what is left (exit 2).
  if (engine.interrupted) {
    warnUnretriedReplacedDeletes(engine.replacementRun, engine.replacementDeps(), 'interrupted');
    actualCounts.deleteSkipped += nestedCleanups?.abandon('interrupted') ?? 0;
    actualCounts.deleteSkipped += removals?.keepAll('interrupted') ?? 0;
  } else {
    // go-to-k/cdkd#5111: a deploy that deleted or replaced anything may have
    // just removed what used a carried entry (a deleted load balancer's
    // listeners go asynchronously), so it waits out an "in use" refusal as
    // its own retry does; any other deploy sends once.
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
      queuedRemovals?: QueuedRemovalMode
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
      });
    // go-to-k/cdkd#6398 / #7012: the descendants' queued passes, then this
    // stack's own, run now or wait (for the root, or for the stacks of this
    // run importing this one's outputs).
    const queuedBelow = actualCounts.queuedRemovals ?? 0;
    const queued = await runOrQueueCleanups(
      engine,
      stackName,
      currentState,
      nestedCleanups,
      actualCounts,
      (stillOwed, counts, queuedRemovals) =>
        cleanup(carriedSuperseded.filter(stillOwed), counts, queuedRemovals),
      removals,
      newResources,
      queuedBelow
    );
    if (queued) {
      engine.logger.debug(safeMsg`Cleanup of ${stackName} waits for the stacks it serves`);
      // go-to-k/cdkd#7209: the parent's row records them as pending, so a
      // removal the root's cleanup keeps is retried by the next deploy.
      if (removals !== undefined && engine.options.parentStackInfo !== undefined) {
        actualCounts.queuedRemovals = (actualCounts.queuedRemovals ?? 0) + removals.count;
      }
    } else {
      try {
        try {
          await cleanup(carriedSuperseded, actualCounts);
        } finally {
          // The removal deletes' per-resource saves land before the final one.
          await timePhase(phaseScope, 'wait for queued saves (cleanup)', () => saveChain);
        }
      } catch (cleanupError) {
        // A pass that threw fails the deploy as it did inside the DAG, but
        // every change and output landed, so it ends as an output failure
        // does: state persisted, a journal segment for `cdkd rollback`
        // carrying each op's re-stamped verdict, no automatic rollback.
        warnUnretriedReplacedDeletes(engine.replacementRun, engine.replacementDeps(), 'failed');
        await persistStateAfterOutputFailure(
          engine,
          stackName,
          currentState,
          newResources,
          currentEtag,
          pendingMigration,
          // The outputs resolved: the record carries them, not the previous
          // deploy's, which may name an old resource the pass deleted.
          { state: successState, after: 'the cleanup phase failed' }
        );
        await writeRollbackJournalSegment(
          engine.rollbackDeps(),
          stackName,
          completedOperations,
          failedOperations,
          'no-rollback-failure',
          initialDeploy
        );
        throw cleanupError;
      }
    }
  }

  // go-to-k/cdkd#7243: a nested child's old copies still owed a delete (its
  // queued pass has not run yet, or its own pass kept them) are pending on
  // the parent's row, so the next deploy re-runs this child and retries them.
  if (engine.options.parentStackInfo !== undefined) {
    const owed = owedOldCopies(currentState, newResources);
    if (owed > 0) actualCounts.queuedRemovals = (actualCounts.queuedRemovals ?? 0) + owed;
  }

  // go-to-k/cdkd#6308: a record no provider call rewrote (a NO_CHANGE row, a
  // DependsOn-only change) takes today's dependencies, so destroy orders by
  // the template this deploy left in place. Success only, and removals only
  // in a nested child, whose operations a failed parent reverts: see the helper.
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
 * Persist state after provisioning fully succeeded but output resolution
 * threw (only reachable under `--strict-getatt`, whose promotion fires
 * AFTER the rollback catch block). The persisted shape mirrors the
 * success-path state EXCEPT for outputs:
 *
 * - `resources`: this run's provisioning result (`newResources`) — every
 *   create/update/delete landed in AWS, so state must record it.
 * - `imports` / `outputReads`: this run's `recordedImports` /
 *   `recordedOutputReads` (the provisioning that produced them succeeded;
 *   dropping them would desync the strong-reference records from AWS —
 *   matters on the update-deploy path where the pre-deploy snapshot may
 *   be stale).
 * - `outputs`: the PREVIOUSLY persisted map — resolveOutputs threw before
 *   producing a new one, mirroring what a resource-failure persist keeps.
 *   The exports index is deliberately NOT updated (it stays consistent
 *   with the old outputs that remain in state).
 *
 * ETag handling mirrors the post-rollback save: expected-ETag first (or
 * unconditional when `pendingMigration` — same as the per-resource save),
 * then one retry over this process's own landed write only
 * (`retryStateSaveOverOwnWrite`, go-to-k/cdkd#7523), then warn. Best-effort: the deploy error being
 * rethrown is the primary signal; a failed save only warns.
 */
export async function persistStateAfterOutputFailure(
  engine: DeployEngine,
  stackName: string,
  currentState: StackState,
  newResources: Record<string, ResourceState>,
  currentEtag: string | undefined,
  pendingMigration: boolean,
  /**
   * go-to-k/cdkd#6398: a cleanup phase that threw after the outputs resolved
   * persists the success-path record (`state`) instead, under its own wording.
   */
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
      // Issue #2057: the UNION, like every other non-success save. This one
      // used to write `[...engine.recordedImports]` WHOLESALE, copying the
      // SUCCESS path's shape onto a path that is not one — provisioning
      // succeeded, but output resolution threw, and the caller writes a
      // rollback journal segment and rethrows, so `cdkd rollback` reads
      // exactly this record. A deploy that no longer re-resolves a
      // cross-stack read (the reference moved, or the resource holding it had
      // no diff this run) therefore came through here with an EMPTY
      // `recordedOutputReads`, the field was omitted, and the producer region
      // the previous record carried was erased from under a
      // `properties.Value` that still holds the producer's region-less
      // spelling. `producerRegionsFromState` then returned `[]` and the replay
      // resolved it locally.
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
      // go-to-k/cdkd#7523: only over this process's own last write.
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
