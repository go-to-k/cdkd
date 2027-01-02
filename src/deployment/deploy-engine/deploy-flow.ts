import { segmentsToSupersede } from './execute/journal-checkpoint.js';
import { nestedOutputsOf } from '../nested-output-spelling.js';
import { nameLeftoverChildren } from '../unfinished-nested-creates.js';
import { unfinishedNestedChildren } from '../unfinished-nested-children.js';
import { recordNestedStackTags } from '../nested-stack-tags.js';
import { stampSupersededJournalSegments } from '../../types/state/superseded-journal-segments.js';
import { ownStackOf } from '../nested-output-templates.js';
import { maskLegacyTaintedRowOutputs } from '../legacy-row-output-mask.js';
import { armSignalReceiver, ensureSignalReceiver, settledAfter } from './signal-receiver-run.js';
import { readRefactorMarker } from '../../state/refactor-marker.js';
import { readGcMarkersForUsedAssets, settleUsedAssets } from './deploy-flow/used-assets-check.js';
import { seedPersistedNoEchoAttributes } from './noecho.js';
import {
  pruneStoppedSiblingMembersBestEffort,
  stampReasonlessParameterRefusals,
} from './observed-capture.js';
import {
  captureStoredNoEchoNamingValues,
  secretNameBagFor,
  stateNamingSecrets,
} from './masking.js';
import { withPrintingSecrets } from '../resource-secrets-scope.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { withStackScope, type StackScope } from '../../provisioning/resource-name.js';
import { stackInstanceIdOf } from '../../state/stack-instance-id.js';
import { stackIdTailOf } from '../../state/stack-id-tail.js';
import { engineResolvedStackName, engineRunIdentity } from './resolved-stack-name.js';
import type { StackInstanceIdentity } from '../../state/stack-instance-id.js';
import { randomUUID } from 'node:crypto';
import { StateError } from '../../utils/error-handler.js';
import { nameGenerationsOf } from '../../state/name-generation.js';
import { flushKeptForReadoption } from './delete.js';
import { adoptRollbackOrphans, producerRegionEvidence } from './rollback.js';
import { journalCanOwnResources } from '../../state/cross-prefix-stack-scan.js';
import { PhaseClock, phaseScopeForStack } from '../../utils/phase-timings.js';
import type { DeployEngine } from '../deploy-engine.js';
import type { CreateOnlyPrefetch } from '../../provisioning/create-only-properties.js';
import type { SettleStackTags } from '../../provisioning/stack-tag-targets.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import {
  STATE_SCHEMA_VERSION_CURRENT,
  type StackState,
  importableOutputKeys,
} from '../../types/state.js';
import { plannedChangeCounts, plannedChangesLine } from './deploy-flow/change-summary.js';
import { oldCopiesKeptByThisDeploy } from './consumer-held-superseded.js';
import { asIsMessage, displayStackName, safeMsg } from '../../utils/display-safe.js';
import { getLiveRenderer } from '../../utils/live-renderer.js';
import type { DeployResult } from './options.js';
import {
  backfillMaskedPropertyFingerprints,
  withRebaselinedFingerprints,
  withSpelledBackfill,
} from '../masked-property-fingerprints.js';
import { withPassedSecretBackfill } from '../noecho-value-macs.js';
import { withProducerRegions } from '../producer-regions-scope.js';
import {
  noteDeployStateRecord,
  prefetchCreateTokenLedger,
  saveCreateOutcomes,
} from '../../provisioning/providers/create-token-ledger.js';
import { secretNamedRecordNeedles } from '../secret-name-needles.js';
import { isKnownTokenFreeState } from '../../state/token-free-state.js';
import { executeDeployment } from './execute.js';
import { refuseUnreadableLoadedState } from './deploy-flow/load-checks.js';
import { reconcileDestroyUnsettled } from './deploy-flow/destroy-unsettled.js';
import { settleHeldCredentialCopies } from './credential-held-superseded.js';
import { recordStackAccessKeys } from '../stack-access-keys.js';
import { settleJournalAtStart } from './deploy-flow/journal-at-start.js';
import { refuseInvalidAttributeNames } from './deploy-flow/attribute-names.js';
import { earlierRunOf } from './earlier-run.js';
import { untrimmedRunOf } from './untrimmed-run.js';
import { UNTRIMMED_COMPARISON_FAILED } from '../padded-comparison.js';
import { warnUnprovenHeldKeys } from './held-noecho.js';
import { parametersForConditions, resolveDeployParameters } from './deploy-flow/parameters.js';
import { evaluateDeployConditions, settleDeployPolicies } from './deploy-flow/conditions.js';
import { withoutUnsentNestedMembers } from './record-shape.js';
import { validateAndBuildGraph } from './deploy-flow/validate.js';
import { comparingQuietly } from '../earlier-comparison.js';
import { recordedDigestsOf } from '../nested-output-digests.js';
import { nestedRowsHoldingSentText, nestedSentTextNote } from '../nested-unsent-references.js';
import { nestedUnsentPropertyNote } from '../nested-unsent-properties.js';
import { nestedRowsPassingSsmKey, nestedSsmKeyDeferredNote } from '../nested-ssm-key-rows.js';
import { nestedOutsideReadRowsOf, noteNestedRowsLeftBehind } from './deploy-flow/outside-reads.js';
import { calculateDeployDiff } from './deploy-flow/diff.js';
import { nestedStacksToLeave, noteUnfinishedNestedStacks } from './reverted-nested-runs.js';
import { snapshotLoadedRecord } from './deploy-flow/record-rewrites.js';
import { stateWithoutRedactedSiblingMembers } from '../sibling-redacted-baselines.js';
import { getCurrentNestedStackContext } from '../../provisioning/nested-stack-context.js';
import {
  checkNestedSsmNames,
  forcedChildrenChecked,
  nestedSsmNameDeferredNote,
  nestedSsmNameRowNote,
} from '../nested-ssm-name-check.js';
import { refuseUnsafePlan } from './deploy-flow/plan-checks.js';
import { deployWithoutChanges } from './deploy-flow/no-change.js';
import { prepareChangeExecution } from './deploy-flow/change-plan.js';
import { setUpRunValueMacs } from './deploy-flow/parameters.js';
import { settleSuccessfulDeploy } from './deploy-flow/success-settle.js';
import {
  healSlashedSsmParameterNames,
  slashedSsmNameHealNote,
  type SlashedSsmNameHeal,
} from '../ssm-slashed-name-heal.js';

const TAIL_WARM_CONNECTIONS = 3;

export async function doDeployWithPrefetch(
  engine: DeployEngine,
  stackName: string,
  synthTemplate: CloudFormationTemplate,
  createOnlyPrefetch: CreateOnlyPrefetch,
  settleStackTags?: SettleStackTags
): Promise<DeployResult> {
  let template = synthTemplate;
  const startTime = Date.now();
  const clock = new PhaseClock(phaseScopeForStack(stackName, engine.stackRegion));
  engine.logger.debug(safeMsg`Starting deployment for stack: ${displayStackName(stackName)}`);

  const renderer = getLiveRenderer();

  // Register before acquiring the lock: a signal during acquisition must set the flag, not exit
  // and strand the lock.
  engine.interrupted = false;
  engine.interruptCause = null;
  engine.userInterrupted = false;
  const sigintHandler = () => {
    renderer.printAbove(() => {
      process.stderr.write(
        '\nInterrupted — saving partial state after current operations complete...\n'
      );
    });
    engine.interrupted = true;
    engine.interruptCause ??= 'user';
    // Assign userInterrupted unconditionally: a sibling's failure may already hold interruptCause.
    engine.userInterrupted = true;
  };
  process.on('SIGINT', sigintHandler);

  try {
    await engine.lockManager.acquireLockWithRetry(
      stackName,
      engine.stackRegion,
      undefined,
      'deploy'
    );
  } catch (error) {
    process.removeListener('SIGINT', sigintHandler);
    throw error;
  }
  clock.lap('lock acquire');

  let firstDeployStateGate: Promise<void> | undefined;
  let exportsPrefetch: Promise<void> | undefined;
  let finalSaveCleanup: Promise<void> | undefined;
  let heldKeyRead: Promise<unknown> | undefined;
  let firstDeploy = false;
  let failed = false;
  try {
    // Keep start() inside this try: it writes to stdout and can throw (EPIPE), which outside would
    // strand the lock.
    renderer.start();

    const journalRead = Promise.resolve().then(() =>
      engine.stateBackend.loadRollbackJournal(stackName, engine.stackRegion)
    );
    journalRead.catch(() => undefined);
    const [currentStateData, refactorMarker, gcMarkers] = await Promise.all([
      engine.stateBackend.getState(stackName, engine.stackRegion, { retainBodyText: true }),
      readRefactorMarker(engine.stateBackend),
      readGcMarkersForUsedAssets(engine),
    ]);
    clock.lap('state load');
    // Before anything is provisioned: a gc may have deleted an asset this run uses.
    if (gcMarkers !== undefined) await settleUsedAssets(engine, gcMarkers);
    if (settleStackTags !== undefined) {
      template = await settleStackTags(currentStateData?.state.resources);
    }
    noteDeployStateRecord(currentStateData?.state !== undefined);
    const currentState: StackState = currentStateData?.state ?? {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: engine.stackRegion,
      stackName,
      resources: {},
      outputs: {},
      exportNames: [],
      lastModified: Date.now(),
    };
    const currentEtag = currentStateData?.etag;
    const loadedRecord = snapshotLoadedRecord(currentState, currentStateData?.bodyText);
    // Before the journal copies any record: an older cdkd may have stored a sibling's secret.
    currentState.resources = stateWithoutRedactedSiblingMembers(currentState).resources;
    // Also before the journal: a rollback must remove a member this deploy is the first to send.
    currentState.resources = withoutUnsentNestedMembers(currentState.resources);
    // The raw body may hold pre-scrub plaintext: keep it only in the snapshot.
    if (currentStateData) delete currentStateData.bodyText;
    if (!engine.options.parentStackInfo) {
      if (engine.options.terminationProtection === true) currentState.terminationProtection = true;
      else delete currentState.terminationProtection;
    }
    stackInstanceIdOf(currentState, displayStackName(stackName));
    let loadedNameGenerations = nameGenerationsOf(currentState);
    const nameScope = (): StackScope => {
      const stackInstanceId = stackInstanceIdOf(currentState, displayStackName(stackName));
      return {
        stackName,
        stackInstanceId,
        nameGenerations: stackInstanceId === undefined ? undefined : loadedNameGenerations,
      };
    };
    const idArrivesLater =
      (currentStateData === null || currentStateData === undefined) &&
      currentState.stackInstanceId === undefined;
    if (idArrivesLater && !engine.options.dryRun) {
      engine.stateBackend.prefetchStackInstanceSibling?.(stackName, engine.stackRegion);
    }
    // Heal before anything reads the records, so the diff updates dependents holding the old Ref.
    const ssmNameHeals: SlashedSsmNameHeal[] = [];
    const healSsmNames = (): void => {
      const healed = healSlashedSsmParameterNames(currentState, template, stackName);
      if (healed.heals.length === 0) return;
      currentState.resources = healed.resources;
      for (const heal of healed.heals) engine.logger.info(slashedSsmNameHealNote(heal));
      ssmNameHeals.push(...healed.heals);
    };
    healSsmNames();
    // Before the mask: an older record's text still tells whether this run changes it.
    engine.secretsRun.outputsBefore = nestedOutputsOf(currentState.resources ?? {});
    engine.secretsRun.outputDigestsBefore = recordedDigestsOf(currentState.resources ?? {});
    const legacyMaskedReads = maskLegacyTaintedRowOutputs(
      currentState,
      template,
      stackName,
      undefined,
      ownStackOf(template, engine.options.inheritedSecrets, engine.options.parameters)
    );
    const nestedSsmCheck = checkNestedSsmNames({
      state: currentState,
      template,
      stackName,
      region: engine.stackRegion,
      nestedTemplates: getCurrentNestedStackContext()?.nestedTemplates,
      readRecord: async (name, region) => (await engine.stateBackend.getState(name, region))?.state,
    });
    nestedSsmCheck.catch(() => undefined);
    engine.rebaseline(currentState.resources ?? {});
    engine.runProducerRegionEvidence = () =>
      producerRegionEvidence(engine.rollbackDeps(), currentState);
    // Settle first-deploy identity before conditions, diff and approval resolve AWS::StackId; a
    // dry run writes nothing.
    const firstDeployIdentityRead =
      idArrivesLater && engine.stateBackend.peekStackInstanceSibling
        ? engine.options.dryRun
          ? Promise.resolve(null)
          : engine.stateBackend.peekStackInstanceSibling(stackName, engine.stackRegion)
        : undefined;
    firstDeployIdentityRead?.catch(() => undefined);
    let firstDeployIdentity: StackInstanceIdentity | undefined;
    engine.signalReceiverStackId = currentState.signalReceiverStackId;
    const identityState = () => engineRunIdentity(currentState, firstDeployIdentity);
    engine.runStackIdTail = () => stackIdTailOf(identityState(), stackName);
    engine.runResolvedStackName = () =>
      engineResolvedStackName(engine.options.parentStackInfo, identityState(), stackName);
    refuseUnreadableLoadedState(engine, {
      stackName,
      currentState,
      currentStateData,
      refactorMarker,
    });
    const droppedByDestroy = await reconcileDestroyUnsettled(
      {
        providerRegistry: engine.providerRegistry,
        childState: async (child) =>
          (await engine.stateBackend.getState(child, engine.stackRegion))?.state ?? null,
        logger: engine.logger,
        withPrinting: (logicalId, read) =>
          withPrintingSecrets(secretNameBagFor(engine.secretsRun, logicalId), read),
      },
      stackName,
      currentState,
      new Set(Object.keys(template.Resources ?? {}))
    );
    if (droppedByDestroy > 0) loadedNameGenerations = nameGenerationsOf(currentState);
    heldKeyRead = settleHeldCredentialCopies(engine, stackName, currentState);
    recordStackAccessKeys(currentState);
    const migrationPending = currentStateData?.migrationPending ?? false;

    engine.logger.debug(
      safeMsg`Loaded current state: ${Object.keys(currentState.resources).length} resources`
    );

    // A loaded record's gate runs before anything changes; a first deploy's may overlap, but is
    // awaited before acting on the plan.
    if (engine.options.onCurrentStateLoaded) {
      const gate = engine.options.onCurrentStateLoaded(stackName, currentStateData?.state);
      if (currentStateData === null || currentStateData === undefined) {
        firstDeployStateGate = gate;
        firstDeploy = true;
        gate.catch(() => undefined);
      } else {
        await gate;
      }
    }
    clock.lap('state checks + loaded-state gate');

    // Writes started here wait for a first deploy's gate. Read the exports index early only if the
    // record publishes no export.
    const gate = firstDeployStateGate;
    const afterGate = (start: () => Promise<void>): Promise<void> =>
      (gate === undefined ? Promise.resolve() : gate)
        .then(start, () => undefined)
        .catch(() => undefined);
    if (!engine.options.dryRun) {
      void prefetchCreateTokenLedger();
      const exportIndexStore = engine.exportIndexStore;
      if (exportIndexStore && importableOutputKeys(currentState).length === 0) {
        exportsPrefetch = afterGate(() => exportIndexStore.prefetch());
      }
    }
    engine.absentJournalVersionPurge = undefined;

    await settleJournalAtStart(engine, {
      stackName,
      template,
      currentState,
      currentStateData,
      journalRead,
      nameScope,
      gate,
      afterGate,
    });

    // Stamp reason-less baseline refusals before anything in this deploy can take a readback.
    stampReasonlessParameterRefusals(engine.logger, currentState.resources, template);
    engine.observedCapture.kickOffAutoRefreshObservedProperties(
      currentState.resources,
      currentState,
      engine.replacementRun.ccCreateSegments,
      currentEtag === undefined
        ? undefined
        : () => engine.stateBackend.stateVersionsBefore(stackName, engine.stackRegion, currentEtag),
      template
    );

    engine.logger.debug(
      safeMsg`Template has ${Object.keys(template.Resources || {}).length} resources`
    );

    // Deep-copy before any resolution: a resolved value in the outputs digest would persist a
    // decrypted secret and diverge from cdkd diff.
    const outputsDigestSource: CloudFormationTemplate = structuredClone({
      ...template,
      Resources: {},
    });

    refuseInvalidAttributeNames(template);
    const { parameterValues, backfillNoEchoValues } = await resolveDeployParameters(
      engine,
      template
    );
    setUpRunValueMacs(engine, { template, parameterValues, stackName, currentState });
    backfillMaskedPropertyFingerprints(currentState.resources, template, backfillNoEchoValues);

    if (firstDeployIdentityRead !== undefined) {
      firstDeployIdentity = (await firstDeployIdentityRead) ?? {
        stackInstanceId: randomUUID(),
        stackIdFromInstance: true,
      };
    }
    const conditionParameters = parametersForConditions(engine, parameterValues);
    const { conditions, conditionVerdicts } = await evaluateDeployConditions(engine, {
      stackName,
      template,
      currentState,
      parameterValues: conditionParameters,
    });

    const effectiveTemplate = engine.templateParser.filterResourcesByCondition(
      await settleDeployPolicies(engine, {
        stackName,
        template,
        currentState,
        parameterValues: conditionParameters,
        conditions,
      }),
      conditions
    );
    engine.noEchoRun.constructPathTemplate = effectiveTemplate;
    engine.noEchoRun.noEchoConditions = conditions;
    seedPersistedNoEchoAttributes(engine.noEchoRun, currentState.resources);
    engine.earlier = await earlierRunOf(engine, {
      stackName,
      template,
      currentState,
      parameterValues,
      conditions,
    }).catch(() => undefined);
    engine.untrimmed = await untrimmedRunOf(engine, {
      stackName,
      template,
      effectiveTemplate,
      currentState,
      parameterValues,
      conditions,
    }).catch(() => {
      engine.logger.warn(UNTRIMMED_COMPARISON_FAILED);
      return undefined;
    });

    // Adopt after condition pruning (else a pruned resource is re-orphaned and its record lost)
    // and before the diff.
    const orphanPlan = await adoptRollbackOrphans(
      engine.rollbackDeps(),
      currentState,
      effectiveTemplate
    );
    await nameLeftoverChildren({
      state: currentState,
      stackName,
      region: engine.stackRegion,
      segments: engine.replacementRun.ccCreateSegments,
      declared: effectiveTemplate,
      backend: engine.stateBackend,
      warn: (message) => engine.logger.warn(message),
    });
    captureStoredNoEchoNamingValues(
      engine.secretsRun,
      engine.maskingDeps(),
      currentState.resources,
      effectiveTemplate,
      conditions
    );
    engine.secretsRun.preDeploySecretNamedRecords = secretNamedRecordNeedles(
      currentState.resources,
      stateNamingSecrets(engine.secretsRun)
    );
    if (Object.keys(orphanPlan.adopted).length > 0) {
      healSsmNames();
      stampReasonlessParameterRefusals(engine.logger, currentState.resources, template);
      backfillMaskedPropertyFingerprints(currentState.resources, template, backfillNoEchoValues);
    }

    const { dag, executionLevels } = await validateAndBuildGraph(engine, {
      currentState,
      effectiveTemplate,
      graphSource: { declaredResources: template.Resources, conditions },
    });

    const nestedCheck = await nestedSsmCheck;
    for (const row of nestedCheck?.forcedRows ?? []) engine.logger.info(nestedSsmNameRowNote(row));
    for (const row of nestedCheck?.deferredRows ?? [])
      engine.logger.info(nestedSsmNameDeferredNote(row));
    const nestedTemplates = getCurrentNestedStackContext()?.nestedTemplates;
    const sentTextRows = await nestedRowsHoldingSentText({
      template: effectiveTemplate,
      resources: currentState.resources,
      stackName,
      region: engine.stackRegion,
      nestedTemplates,
      readRecord: async (name, region) => (await engine.stateBackend.getState(name, region))?.state,
      withoutMacs: true,
      compareProperties: comparingQuietly(engine.diffCalculator),
    });
    for (const row of sentTextRows) engine.logger.info(nestedSentTextNote(row));
    const ssmKeyRows = nestedRowsPassingSsmKey({
      template: effectiveTemplate,
      resources: currentState.resources,
      nestedTemplates,
      conditions,
    });
    for (const row of ssmKeyRows.deferredRows) engine.logger.info(nestedSsmKeyDeferredNote(row));
    const [unfinishedChildren, { outside: outsideReads, unsent: unsentProperties }] =
      await Promise.all([
        unfinishedNestedChildren({
          segments: engine.replacementRun.ccCreateSegments,
          state: currentState,
          template: effectiveTemplate,
          stackName,
          region: engine.stackRegion,
          loadJournal: (name, region) => engine.stateBackend.loadRollbackJournal(name, region),
        }),
        nestedOutsideReadRowsOf(engine, {
          template: effectiveTemplate,
          resources: currentState.resources,
          stackName,
          alreadyForced: new Set([
            ...(nestedCheck?.forcedRows ?? []),
            ...sentTextRows,
            ...ssmKeyRows.forcedRows,
          ]),
        }),
      ]);
    for (const row of unsentProperties.forcedRows) {
      engine.logger.info(nestedUnsentPropertyNote(row));
    }
    const marksNestedCheck =
      nestedCheck?.complete === true &&
      !Object.values(orphanPlan.adopted).some(
        (r) => r.resourceType === 'AWS::CloudFormation::Stack'
      );
    await ensureSignalReceiver(engine, stackName, effectiveTemplate, currentState);
    const plan = {
      stackName,
      currentState,
      effectiveTemplate,
      parameterValues,
      conditions,
      clock,
      forcedNestedChildRuns: new Set([
        ...(nestedCheck?.forcedRows ?? []),
        ...sentTextRows,
        ...unsentProperties.forcedRows,
      ]),
      ssmKeyChildRuns: ssmKeyRows.forcedRows,
      outsideReadChildRuns: outsideReads.forcedRows,
      unfinishedChildren,
    };
    const left = await nestedStacksToLeave(engine, plan, { ssmNameHeals, legacyMaskedReads });
    const { diffResolverContext, maskedInputs, changes, expectedChildTags } =
      await calculateDeployDiff(engine, {
        ...plan,
        unfinishedChildren: new Set([...unfinishedChildren].filter((id) => !left.has(id))),
        notRun: new Set(left.keys()),
      });
    noteUnfinishedNestedStacks(engine, unfinishedChildren, left, changes);
    noteNestedRowsLeftBehind(
      engine,
      outsideReads.deferredRows,
      unsentProperties.deferredRows,
      changes
    );
    clock.lap('diff');
    createOnlyPrefetch.cancel();
    for (const [logicalId, fingerprints] of maskedInputs?.rebaselined ?? []) {
      const record = currentState.resources[logicalId];
      if (record === undefined) continue;
      currentState.resources[logicalId] = withRebaselinedFingerprints(record, fingerprints);
    }
    for (const [logicalId, entries] of maskedInputs?.spelledBackfills ?? []) {
      const record = currentState.resources[logicalId];
      if (record === undefined) continue;
      currentState.resources[logicalId] = withSpelledBackfill(record, entries);
    }
    for (const [logicalId, members] of maskedInputs?.passedSecretBackfills ?? []) {
      const record = currentState.resources[logicalId];
      if (record === undefined) continue;
      currentState.resources[logicalId] = withPassedSecretBackfill(record, members);
    }

    const { deferredExports, lateExports } = await refuseUnsafePlan(engine, {
      stackName,
      ssmNameHeals,
      legacyMaskedReads,
      currentState,
      effectiveTemplate,
      parameterValues,
      conditions,
      changes,
      diffResolverContext,
    });

    if (firstDeployStateGate !== undefined) {
      const gate = firstDeployStateGate;
      firstDeployStateGate = undefined;
      await gate;
    }
    // Write the instance id ahead under the lock, before the first save or create, and only once
    // going ahead; a refused deploy writes nothing.
    const resolveStackInstanceId = async (): Promise<void> => {
      if (currentStateData !== null && currentStateData !== undefined) return;
      if (engine.options.dryRun || currentState.stackInstanceId !== undefined) return;
      const id = await engine.stateBackend.stackInstanceIdForFirstWrite(
        stackName,
        engine.stackRegion,
        { writeAhead: true, ...(firstDeployIdentity && { candidate: firstDeployIdentity }) }
      );
      if (firstDeployIdentity !== undefined && id !== firstDeployIdentity.stackInstanceId) {
        throw new StateError(
          `The write-ahead stack instance id of stack ${displayStackName(stackName)} changed ` +
            'while this deploy was planning. Nothing was created; re-run the deploy.'
        );
      }
      currentState.stackInstanceId = id;
      // A re-run of a version 1 sibling's first deploy keeps the `cdkd` StackId tail its creates
      // used.
      if (firstDeployIdentity?.stackIdFromInstance ?? true) {
        currentState.stackIdFromInstance = true;
      }
    };
    // Start only after the change map is final and past --require-approval, so a declined deploy
    // spends no lookup.
    const startProvenanceCapture = (): void => {
      if (engine.options.dryRun || isKnownTokenFreeState(currentStateData?.state)) return;
      engine.provenanceCapture.kickOffProvenanceCapture({
        noChange: engine.diffCalculator
          .filterByType(changes, 'NO_CHANGE')
          .map((change) => change.logicalId),
        resources: currentState.resources,
        template: effectiveTemplate,
        parameters: parameterValues,
        conditions,
        stackName,
      });
    };
    const hasChanges = engine.diffCalculator.hasChanges(changes);

    clock.lap('post-diff checks');
    if (!engine.options.dryRun) await engine.options.beforeFirstChange?.();
    if (!hasChanges) {
      if (marksNestedCheck) currentState.nestedSsmNamesChecked = true;
      return await deployWithoutChanges(engine, {
        stackName,
        template,
        currentState,
        currentEtag,
        effectiveTemplate,
        outputsDigestSource,
        parameterValues,
        conditions,
        conditionVerdicts,
        migrationPending,
        loadedRecord,
        resolveStackInstanceId,
        startProvenanceCapture,
        startTime,
        clock,
      });
    }

    const keptForConsumers = await oldCopiesKeptByThisDeploy(engine, stackName, currentState);
    const planned = plannedChangeCounts(
      changes.values(),
      currentState,
      effectiveTemplate,
      keptForConsumers
    );
    engine.logger.info(plannedChangesLine(planned));

    if (engine.options.dryRun) {
      engine.logger.info('Dry run mode - skipping actual deployment');
      return {
        stackName,
        created: planned.create,
        updated: planned.update,
        deleted: planned.delete,
        deleteSkipped: 0,
        updatePartial: 0,
        unchanged: engine.diffCalculator.filterByType(changes, 'NO_CHANGE').length,
        durationMs: Date.now() - startTime,
        attributeFallbackCount: engine.resolver.getPhysicalIdFallbackCount(),
      };
    }

    // The cleanup of an old copy takes its record off `currentState` before the drain.
    const startedWith = { ...currentState };
    await prepareChangeExecution(engine, {
      stackName,
      currentState,
      effectiveTemplate,
      parameterValues,
      changes,
      diffResolverContext,
      idArrivesLater,
      nameScope,
      resolveStackInstanceId,
      startProvenanceCapture,
      clock,
      keptForConsumers,
    });

    const totalOperations = planned.create + planned.update + planned.delete;
    const progress = { current: 0, total: totalOperations };

    await armSignalReceiver(
      engine,
      stackName,
      effectiveTemplate,
      changes,
      currentState.resources,
      parameterValues,
      conditions
    );

    clock.lap('first-deploy instance id, name guard');
    engine.replacementRun.plan = changes;
    engine.replacementRun.lateExports = lateExports;
    const {
      state: newState,
      actualCounts,
      completedOperations,
    } = await withProducerRegions(
      () => producerRegionEvidence(engine.rollbackDeps(), currentState),
      () =>
        withStackScope(nameScope(), () =>
          settledAfter(engine, () =>
            executeDeployment(
              engine,
              effectiveTemplate,
              currentState,
              changes,
              dag,
              executionLevels,
              stackName,
              outputsDigestSource,
              parameterValues,
              conditions,
              currentEtag,
              progress,
              migrationPending,
              deferredExports
            )
          )
        )
    );
    clock.lap('resource DAG');
    warnUnprovenHeldKeys(engine, stackName);

    try {
      void engine.stateBackend.warmConnections(
        stackName,
        engine.stackRegion,
        TAIL_WARM_CONNECTIONS
      );
    } catch {
      // Best-effort: never block the save.
    }
    const dropped = { before: startedWith, now: currentState };
    await engine.observedCapture.drainObservedCaptures(
      newState.resources,
      currentState.resources,
      dropped,
      engine.replacementRun,
      effectiveTemplate
    );
    pruneStoppedSiblingMembersBestEffort(
      engine.logger,
      currentState.resources,
      newState.resources,
      engine.replacementRun,
      effectiveTemplate,
      dropped
    );
    clock.lap('observed-state drain');
    if (
      marksNestedCheck &&
      (await forcedChildrenChecked({
        forcedRows: nestedCheck?.forcedRows ?? new Set(),
        stackName,
        region: engine.stackRegion,
        nestedTemplates: getCurrentNestedStackContext()?.nestedTemplates,
        readRecord: async (name, region) =>
          (await engine.stateBackend.getState(name, region))?.state,
      }))
    ) {
      newState.nestedSsmNamesChecked = true;
    }
    // A row that was not sent did not take its new tags.
    for (const id of engine.noEchoRun.updatesNotSent) {
      if (expectedChildTags.has(id)) {
        expectedChildTags.set(id, currentState.nestedStackTags?.[id]);
      }
    }
    recordNestedStackTags(newState, expectedChildTags);
    stampSupersededJournalSegments(newState, segmentsToSupersede(engine, newState));

    // A secret recorded late may miss newState.outputs: every consumer after the drain must redact
    // it again.

    const [newEtag] = await Promise.all([
      engine.stateBackend.saveState(
        stackName,
        engine.stackRegion,
        // Add conditionVerdicts here: `executeDeployment` builds its states field by field, so
        // none of its saves carries it.
        engine.withParentInfo(conditionVerdicts ? { ...newState, conditionVerdicts } : newState),
        {
          deferCleanup: (cleanup) => {
            finalSaveCleanup = cleanup;
          },
        }
      ),
      flushKeptForReadoption(engine),
    ]);
    engine.logger.debug(safeMsg`State saved (ETag: ${newEtag})`);
    clock.lap('final state save');
    engine.importRecheck.afterSave(newState.imports ?? [], engine.crossStackReadKeyNormalizer());
    // A nested child's refusal fails its parent's deploy, which is handled as any failed deploy.
    const recheck = engine.importRecheck.settle(
      stackName,
      engine.options.parentStackInfo === undefined
    );
    recheck.catch(() => undefined);
    const settled = await settleSuccessfulDeploy(engine, {
      stackName,
      template: effectiveTemplate,
      currentState,
      currentEtag,
      changes,
      newState,
      actualCounts,
      completedOperations,
      finalSaveCleanup,
      startTime,
      clock,
    });
    await recheck;
    return settled;
  } catch (error) {
    failed = true;
    if (firstDeployStateGate !== undefined) await firstDeployStateGate;
    throw error;
  } finally {
    // stop() writes to stdout and can throw; unguarded, it would skip releaseLock.
    try {
      renderer.stop();
    } catch {
      // Silent: logging to a failing stdout could throw before releaseLock.
    }

    // Removing before lock release is safe only because deploy.ts keeps its own SIGINT handler;
    // otherwise release first.
    process.removeListener('SIGINT', sigintHandler);

    engine.observedCapture.observedCaptureTasks.clear();

    try {
      await flushKeptForReadoption(engine);
      await engine.generatedNameGuard?.settle();
      await saveCreateOutcomes();
    } catch {
      // Each reports its own failure.
    }
    // These must finish before the lock is released and the caller destroys the client, on every
    // path.
    await Promise.all([
      engine.absentJournalVersionPurge,
      exportsPrefetch,
      finalSaveCleanup,
      heldKeyRead,
    ]);

    // A failed first deploy that can own nothing releases its registry marker, under the lock; a
    // failed read keeps it (fail closed).
    if (
      firstDeploy &&
      failed &&
      engine.options.onFirstDeployLeftNoRecord &&
      !engine.options.dryRun
    ) {
      try {
        const left = await engine.stateBackend.getState(stackName, engine.stackRegion);
        const journal =
          left === null
            ? await engine.stateBackend.loadRollbackJournal(stackName, engine.stackRegion)
            : undefined;
        if (left === null && !journalCanOwnResources(journal ?? null)) {
          await engine.options.onFirstDeployLeftNoRecord(stackName);
        }
      } catch (error) {
        engine.logger.debug(
          safeMsg`Could not check whether the failed first deploy left a record: ${describeAwsFailure(error).summary}`
        );
      }
    }

    try {
      await engine.lockManager.releaseLock(stackName, engine.stackRegion);
      engine.logger.debug('Lock released');
    } catch (lockError) {
      engine.logger.warn(
        safeMsg`Failed to release lock: ${asIsMessage(describeAwsFailure(lockError).detail)}`
      );
    }
    clock.lap('teardown + lock release');
  }
}
