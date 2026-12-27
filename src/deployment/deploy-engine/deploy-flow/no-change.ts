import { warnOfUnrecordedCreates } from '../unrecorded-creates.js';
import { retryCarriedSupersededResources } from '../superseded-retry.js';
import {
  containsCreateOnlyCredential,
  holdsPlaintextCreateOnlyCredential,
} from '../../secret-redaction/create-only-credential-copies.js';
import { owedOldCopies, queueNestedCleanup } from '../nested-cleanup.js';
import {
  carriedNotHeldByConsumers,
  oldCopiesKeptByThisDeploy,
} from '../consumer-held-superseded.js';
import { supersededResourcesOf } from '../../superseded-resources.js';
import { carriedRecordsHoldNoEchoPlaintext } from '../carried-noecho.js';
import { canonicalJson } from '../../secret-redaction/noecho-leaves.js';
import { outputsBehindResources, outputsProvenUnmoved } from '../outputs/behind-records.js';
import { outputMaskedSourcesOfRun } from '../state-persist.js';
import { redactOutputs, rememberRecoverableMaskedOutputs } from '../masking.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { settleJournalAfterSuccess } from '../rollback.js';
import { forgetSettledCreates, sdkProviders } from '../../../provisioning/create-token-holders.js';
import {
  supersededJournalSegmentsField,
  supersededJournalStampPending,
} from '../../../types/state/superseded-journal-segments.js';
import { crossStackReadsAdded, crossStackReadsForPartialSave } from '../../deploy-engine.js';
import { skippedOutputsEqual } from '../../../analyzer/skipped-outputs.js';
import {
  STATE_SCHEMA_VERSION_CURRENT,
  type StackState,
  exportNamesCarriedFrom,
  stackInstanceIdCarriedFrom,
  importableOutputKeys,
  orphansCarriedFrom,
} from '../../../types/state.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { outputMapsEqual } from '../../deploy-value-equality.js';
import { withSharedDrainBudget } from '../../drain-budget.js';
import { type NoChangeOutputsMerge, keptWholeReasonText } from '../../no-change-outputs-merge.js';
import { mergeResolvedOutputs, settleOutputsMerge } from '../outputs/settle.js';
import { publishStackExports } from '../outputs/publish-index.js';
import { requireOldCopiesApproval, requireOutputsOnlyApproval } from '../../deployment-approval.js';
import {
  conditionVerdictRecordsEqual,
  readRecordedConditionVerdicts,
} from '../../condition-verdicts.js';
import { buildDisplayOutputs, resolveOutputs } from '../outputs.js';
import { withTemplateDependencies } from '../record-shape.js';
import { type LoadedRecordSnapshot, recordRewrittenSinceLoad } from './record-rewrites.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { heldKeyOwnerRecorded } from '../credential-held-superseded.js';
import type { PhaseClock } from '../../../utils/phase-timings.js';
import type { DeployResult } from '../options.js';
import type { buildConditionVerdictRecord } from '../../condition-verdicts.js';

export async function deployWithoutChanges(
  engine: DeployEngine,
  {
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
  }: {
    stackName: string;
    template: CloudFormationTemplate;
    currentState: StackState;
    currentEtag: string | undefined;
    effectiveTemplate: CloudFormationTemplate;
    outputsDigestSource: CloudFormationTemplate;
    parameterValues: Record<string, unknown>;
    conditions: Record<string, boolean>;
    conditionVerdicts: ReturnType<typeof buildConditionVerdictRecord>;
    migrationPending: boolean;
    loadedRecord: LoadedRecordSnapshot;
    resolveStackInstanceId: () => Promise<void>;
    startProvenanceCapture: () => void;
    startTime: number;
    clock: PhaseClock;
  }
): Promise<DeployResult> {
  engine.logger.info('No changes detected. Stack is up to date.');
  // Must be computed first: everything below mutates the record.
  const recordRewritten = recordRewrittenSinceLoad(loadedRecord, currentState);
  startProvenanceCapture();

  // Outputs-only changes (e.g. a new Export) land here and must still be persisted, or consumers'
  // `Fn::ImportValue` fails.
  let persistedOutputs: Record<string, unknown> = currentState.outputs ?? {};
  if (!engine.options.dryRun) {
    const outputsBeforeRedaction = await withSharedDrainBudget(() =>
      resolveOutputs(
        engine.outputsRun,
        engine.outputsDeps(),
        effectiveTemplate,
        currentState.resources,
        stackName,
        outputsDigestSource,
        parameterValues,
        conditions,
        currentState.outputs,
        // A parent stack takes the values of its child's outputs from this pass.
        engine.options.parentStackInfo === undefined
          ? outputsProvenUnmoved(currentState, effectiveTemplate, conditions)
          : undefined
      )
    );
    const resolvedOutputs = redactOutputs(engine.maskingDeps(), outputsBeforeRedaction);
    rememberRecoverableMaskedOutputs(
      engine.maskingDeps(),
      stackName,
      outputsBeforeRedaction,
      resolvedOutputs,
      engine.outputsRun.maskReadOutputs
    );
    // Drain BEFORE deciding the outputs bag: a secret recorded during this await must be seen by
    // the save-time check.
    const observedRefresh =
      (await engine.observedCapture.drainObservedCaptures(
        currentState.resources,
        currentState.resources,
        { now: currentState }
      )) > 0;

    const currentEffectiveExports = new Set(importableOutputKeys(currentState));
    // Persist what resolved; a failed key keeps its stored value, never overwritten with nothing.
    const asMerged = mergeResolvedOutputs(engine.outputsRun, {
      persisted: persistedOutputs,
      resolved: resolvedOutputs,
      declaredOutputs: effectiveTemplate.Outputs,
      previousExportNames: currentEffectiveExports,
    });
    // Two masks look alike: what they stand for tells whether the value moved. An empty list is
    // what a rollback cut short leaves.
    const behind = outputsBehindResources(currentState, effectiveTemplate, conditions);
    const sourcesOf = (bag: Record<string, unknown>): 'same' | 'dropped' | 'moved' => {
      if (behind) return 'moved';
      const recorded = currentState.outputMaskedSources;
      if (recorded === undefined) return 'same';
      const now = outputMaskedSourcesOfRun(engine, bag, bag, currentState.resources) ?? [];
      if (canonicalJson(now) === canonicalJson(recorded)) return 'same';
      return recorded.length === 0 ? 'dropped' : 'moved';
    };
    const outputsPlan = (m: NoChangeOutputsMerge | undefined) => {
      const bag =
        m === undefined ? resolvedOutputs : m.kind === 'merged' ? m.outputs : persistedOutputs;
      const names: readonly string[] | undefined =
        m === undefined
          ? engine.outputsRun.resolvedExportNames
          : m.kind === 'merged'
            ? m.exportNames
            : undefined;
      const exportSet = new Set(names ?? []);
      return {
        bag,
        names,
        valuesChanged: !outputMapsEqual(persistedOutputs, bag) || sourcesOf(bag) === 'moved',
        exportSetChanged:
          names !== undefined &&
          (currentEffectiveExports.size !== exportSet.size ||
            [...exportSet].some((k) => !currentEffectiveExports.has(k))),
      };
    };
    // Ask approval from the pre-recheck bag: it may over-name an Outputs change, never miss one.
    // Old copies are deleted only after outputs resolve.
    const asked = outputsPlan(asMerged);
    const level = engine.options.requireApproval;
    const oldCopiesApproved = await requireOldCopiesApproval({
      options: engine.options,
      stackName,
      state: currentState,
      ...((level === 'destructive' || level === 'any-change') &&
        engine.options.approveDeployment !== undefined && {
          keptForConsumers: await oldCopiesKeptByThisDeploy(engine, stackName, currentState),
        }),
      outputsChange:
        asked.valuesChanged || (asked.exportSetChanged && currentState.exportNames !== undefined),
    });
    const unmarked = supersededResourcesOf(currentState).some((e) => e.heldForConsumers !== true);
    const rowsBefore = supersededResourcesOf(currentState);
    const retriedChanged = queueNestedCleanup(
      engine,
      stackName,
      currentState,
      async (stillOwed) => {
        await retryCarriedSupersededResources(
          engine,
          currentState,
          await carriedNotHeldByConsumers(
            engine,
            stackName,
            supersededResourcesOf(currentState).filter(stillOwed),
            currentState.resources,
            currentState
          ),
          currentState.resources
        );
      }
    )
      ? engine.options.parentStackInfo === undefined && unmarked
      : await retryCarriedSupersededResources(
          engine,
          currentState,
          await carriedNotHeldByConsumers(
            engine,
            stackName,
            supersededResourcesOf(currentState),
            currentState.resources,
            currentState
          ),
          currentState.resources
        );
    // The held-credential check may drop a row without a delete.
    const rowsAfter = supersededResourcesOf(currentState);
    const supersededChanged =
      retriedChanged ||
      rowsAfter.length !== rowsBefore.length ||
      rowsAfter.some((row, i) => row !== rowsBefore[i]);
    // Must run after the old-copy retry, which may drop a superseded record.
    const carriedNoEchoPending = carriedRecordsHoldNoEchoPlaintext(
      engine,
      currentState.resources,
      currentState.orphans,
      supersededResourcesOf(currentState)
    );

    const { merge, outputsToPersist, exportNamesToPersist } = settleOutputsMerge(
      engine.outputsRun,
      engine.maskingDeps(),
      engine.logger,
      asMerged,
      persistedOutputs,
      resolvedOutputs
    );
    const sources = sourcesOf(outputsToPersist);
    const outputsChanged = !outputMapsEqual(persistedOutputs, outputsToPersist);
    const outputsMoved = outputsChanged || sources === 'moved';
    // The export set can change with identical values (pre-v9 record, self-named export); keep
    // this out of `outputsMoved`.
    const persistExportSet = new Set(exportNamesToPersist ?? []);
    const exportSetChanged =
      exportNamesToPersist !== undefined &&
      (currentEffectiveExports.size !== persistExportSet.size ||
        [...persistExportSet].some((k) => !currentEffectiveExports.has(k)));

    if (merge?.kind === 'kept' && !outputMapsEqual(persistedOutputs, resolvedOutputs)) {
      engine.logger.warn(
        safeMsg`Outputs changed but one or more could not be resolved; keeping the previously persisted outputs. ${keptWholeReasonText(merge.reason)} ` +
          'A downstream Fn::ImportValue may fail until the next deploy.'
      );
    } else if (merge?.kind === 'merged' && merge.carriedKeys.length > 0) {
      engine.logger.debug(
        safeMsg`Kept the previously persisted value of ${merge.carriedKeys.length} output key(s), ` +
          'carried export aliases included, that could not be resolved (no-change path)'
      );
    }

    // Skipped outputs need their own save trigger: values and export set usually look unchanged in
    // that case.
    const skippedOutputsChanged = !skippedOutputsEqual(
      currentState.skippedOutputs,
      engine.outputsRun.skippedOutputs
    );

    // Persist healed attributes, or every deploy and diff re-reads them and `drift` never sees
    // them.
    const healedAttributesPending = engine.attributeHealer.hasUnpersistedHeals(
      currentState.resources
    );

    // Must not throw: unreadable read lists count as nothing added rather than failing an
    // unchanged deploy.
    let readsAdded = false;
    try {
      readsAdded = crossStackReadsAdded(
        currentState,
        engine.recordedImports,
        engine.recordedOutputReads,
        engine.crossStackReadKeyNormalizer()
      );
    } catch (err) {
      engine.logger.debug(
        safeMsg`Could not compare the record's cross-stack reads with this deploy's: ${err instanceof Error ? err.name : typeof err}`
      );
    }

    const conditionVerdictsChanged = !conditionVerdictRecordsEqual(
      readRecordedConditionVerdicts(currentState),
      conditionVerdicts
    );

    // A missing `exportNames` (pre-v9) backfill needs no approval, or every non-interactive
    // unchanged deploy would fail.
    if (
      !oldCopiesApproved &&
      (outputsMoved || (exportSetChanged && currentState.exportNames !== undefined))
    ) {
      await requireOutputsOnlyApproval({ options: engine.options, stackName });
    }

    const outputProvenanceBackfill =
      !outputsMoved &&
      currentState.outputReferenceProvenance === undefined &&
      engine.provenanceBaseline?.tokenFree === false &&
      engine.outputReferenceProvenanceFor(
        persistedOutputs,
        redactOutputs(engine.maskingDeps(), persistedOutputs),
        currentState.resources
      ) !== undefined;

    // DependsOn-only changes diff NO_CHANGE, so write dependencies here (destroy orders by them);
    // removals only in a nested child.
    const refreshedResources = withTemplateDependencies(currentState.resources, effectiveTemplate, {
      removalsOnly: engine.options.parentStackInfo !== undefined,
    });

    const journalStampPending = supersededJournalStampPending(
      currentState,
      engine.journalSegmentsAtStart
    );

    if (
      observedRefresh ||
      refreshedResources !== undefined ||
      outputProvenanceBackfill ||
      sources !== 'same' ||
      recordRewritten ||
      conditionVerdictsChanged ||
      outputsMoved ||
      exportSetChanged ||
      skippedOutputsChanged ||
      supersededChanged ||
      carriedNoEchoPending ||
      healedAttributesPending ||
      readsAdded ||
      journalStampPending ||
      holdsPlaintextCreateOnlyCredential(currentState) ||
      (await heldKeyOwnerRecorded(engine))
    ) {
      await resolveStackInstanceId();
      try {
        const persistedImports = [...engine.recordedImports];
        const normalizeName = engine.crossStackReadKeyNormalizer();
        const refreshedState: StackState = {
          version: STATE_SCHEMA_VERSION_CURRENT,
          region: engine.stackRegion,
          stackName: currentState.stackName,
          resources: refreshedResources ?? currentState.resources,
          ...orphansCarriedFrom(currentState),
          ...stackInstanceIdCarriedFrom(currentState),
          ...supersededJournalSegmentsField(engine.journalSegmentsAtStart),
          outputs: (outputsMoved || sources !== 'same'
            ? outputsToPersist
            : persistedOutputs) as Record<string, string>,
          ...(exportNamesToPersist === undefined
            ? exportNamesCarriedFrom(currentState)
            : { exportNames: [...exportNamesToPersist] }),
          // Always this pass's `skippedOutputs`, even when the outputs bag is carried forward.
          ...(engine.outputsRun.skippedOutputs && {
            skippedOutputs: { ...engine.outputsRun.skippedOutputs },
          }),
          // Union with this session's reads, or the refresh can strip the strong-reference record.
          ...crossStackReadsForPartialSave(
            currentState,
            persistedImports,
            engine.recordedOutputReads,
            normalizeName
          ),
          ...(conditionVerdicts && { conditionVerdicts }),
          lastModified: Date.now(),
        };
        const saveOptions: { expectedEtag?: string; migrateLegacy?: boolean } = {};
        if (currentEtag !== undefined) saveOptions.expectedEtag = currentEtag;
        if (migrationPending) saveOptions.migrateLegacy = true;
        await engine.stateBackend.saveState(
          stackName,
          engine.stackRegion,
          engine.withParentInfo(refreshedState),
          saveOptions
        );
        engine.importRecheck.afterSave(persistedImports, normalizeName);
        const outputsHoldCredential = containsCreateOnlyCredential(
          JSON.stringify(persistedOutputs ?? {})
        );
        if (outputsMoved || exportSetChanged || outputsHoldCredential) {
          persistedOutputs = refreshedState.outputs;
          if (outputsMoved) {
            engine.logger.info('Persisted Outputs-only change (no resource diff).');
          } else {
            engine.logger.debug(
              'Persisted export-set change (no outputs-value diff, no-change path)'
            );
          }
          // Inside the try so a failed state save never publishes an unpersisted export.
          if (engine.exportIndexStore) {
            await publishStackExports(
              engine.exportIndexStore,
              { maskingDeps: engine.maskingDeps(), outputsRun: engine.outputsRun },
              stackName,
              engine.stackRegion,
              refreshedState
            );
          }
        } else if (observedRefresh) {
          engine.logger.debug('Persisted refreshed observedProperties (no-change path)');
        } else if (refreshedResources !== undefined) {
          engine.logger.debug(
            'Persisted dependencies refreshed from the template (no-change path)'
          );
        } else if (healedAttributesPending) {
          engine.logger.debug(
            'Persisted attributes re-read from AWS for a stale record (no-change path)'
          );
        } else {
          engine.logger.debug(
            'Persisted skipped-outputs record (no outputs-value diff, no-change path)'
          );
        }
      } catch (saveError) {
        engine.logger.warn(
          safeMsg`Failed to persist no-change state update: ${asIsMessage(describeAwsFailure(saveError).detail)} — drift baseline / outputs will be re-resolved on next deploy.`
        );
      }
    }
  }
  // Old copies still owed stay pending on the parent's row so the next deploy runs this child
  // again.
  const owedCopies =
    engine.options.parentStackInfo === undefined
      ? 0
      : owedOldCopies(currentState, currentState.resources);

  // A clean no-change deploy also deletes the rollback journal (e.g. after the failed resource was
  // removed from the template).
  const recheck = engine.importRecheck.settle(
    stackName,
    engine.options.parentStackInfo === undefined
  );
  recheck.catch(() => undefined);
  if (!engine.options.dryRun)
    await warnOfUnrecordedCreates(engine, currentState.resources, () => false);
  const [journaledOrphansLeft] = engine.options.dryRun
    ? [0]
    : await Promise.all([
        settleJournalAfterSuccess(
          engine.rollbackDeps(),
          stackName,
          [],
          currentState,
          currentState.resources,
          currentEtag === undefined,
          effectiveTemplate
        ),
        forgetSettledCreates(currentState, sdkProviders(engine.providerRegistry)),
      ]);
  await recheck;
  clock.lap('no-change path');

  return {
    stackName,
    created: 0,
    updated: 0,
    deleted: 0,
    deleteSkipped: journaledOrphansLeft + engine.replacementRun.refusedOldCopies,
    updatePartial: 0,
    ...(owedCopies > 0 && { queuedRemovals: owedCopies }),
    unchanged: Object.keys(currentState.resources).length,
    durationMs: Date.now() - startTime,
    outputs: buildDisplayOutputs(template, redactOutputs(engine.maskingDeps(), persistedOutputs)),
    attributeFallbackCount: engine.resolver.getPhysicalIdFallbackCount(),
  };
}
