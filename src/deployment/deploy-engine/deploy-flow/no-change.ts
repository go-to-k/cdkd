import { importedExportNames } from '../../../analyzer/cross-stack-deps.js';
import { isEmptyList, recordHoldsNothing } from '../../../state/record-holds-nothing.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';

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
import { retryStateSaveOverOwnWrite } from '../../../state/state-save-conflict.js';
import { supersededHolderOf, supersededResourcesOf } from '../../superseded-resources.js';
import { carriedRecordsHoldNoEchoPlaintext } from '../carried-noecho.js';
import { redactOutputs } from '../masking.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { settleJournalAfterSuccess } from '../rollback.js';
import { forgetSettledCreates, sdkProviders } from '../../../provisioning/create-token-holders.js';
import {
  supersededJournalSegmentsField,
  supersededJournalStampPending,
} from '../../../types/state/superseded-journal-segments.js';
import { crossStackReadsAdded, crossStackReadsForPartialSave } from '../../deploy-engine.js';
import { bindingSkippedOutputs, skippedOutputsEqual } from '../../../analyzer/skipped-outputs.js';
import {
  STATE_SCHEMA_VERSION_CURRENT,
  type StackState,
  type StateImportEntry,
  type StateOutputReadEntry,
  exportNamesCarriedFrom,
  stackInstanceIdCarriedFrom,
  importableOutputKeys,
  orphansCarriedFrom,
} from '../../../types/state.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { sameOutputTrims } from '../../reference-provenance-record.js';
import { outputMapsEqual } from '../../deploy-value-equality.js';
import { containsSecretReferenceText } from '../../../analyzer/outputs-diff/values.js';
import { holdsMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';
import { withSharedDrainBudget } from '../../drain-budget.js';
import { type NoChangeOutputsMerge, keptWholeReasonText } from '../../no-change-outputs-merge.js';
import { mergeResolvedOutputs, settleOutputsMerge } from '../outputs/settle.js';
import { publishStackExports } from '../outputs/publish-index.js';
import { requireOldCopiesApproval, requireOutputsOnlyApproval } from '../../deployment-approval.js';
import {
  conditionVerdictRecordsEqual,
  readRecordedConditionVerdicts,
} from '../../condition-verdicts.js';
import {
  buildDisplayOutputs,
  type OutputsDeps,
  type OutputsPreview,
  resolveOutputs,
} from '../outputs.js';
import { withLogMuted } from '../../../utils/log-mute.js';
import { inRunStackKey } from '../../export-change-guard.js';
import { topLevelStackName } from '../../../state/stack-registry.js';
import { silent } from '../untrimmed-run.js';
import { handMaskedOutputsUp } from '../output-digests.js';
import { withTemplateDependencies } from '../record-shape.js';
import { type LoadedRecordSnapshot, recordRewrittenSinceLoad } from './record-rewrites.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { heldKeyOwnerRecorded } from '../credential-held-superseded.js';
import type { PhaseClock } from '../../../utils/phase-timings.js';
import type { DeployResult } from '../options.js';
import { stampsJournalBeforeCleanup } from '../stamp-before-cleanup.js';
import type { buildConditionVerdictRecord } from '../../condition-verdicts.js';

export async function deployWithoutChanges(
  engine: DeployEngine,
  {
    stackName,
    template,
    currentState,
    currentEtag: loadedEtag,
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
  // Must be computed first: everything below mutates the record.
  const recordRewritten = recordRewrittenSinceLoad(loadedRecord, currentState);
  startProvenanceCapture();

  let currentEtag = loadedEtag;
  let persistedOutputs: Record<string, unknown> = currentState.outputs ?? {};
  const currentEffectiveExports = new Set(importableOutputKeys(currentState));
  const unresolvedMessage = 'No resource changes. Some outputs could not be resolved.';
  const resolve = (preview?: OutputsPreview) =>
    withSharedDrainBudget(() =>
      resolveOutputs(
        engine.outputsRun,
        preview ? previewOutputDeps(engine) : engine.outputsDeps(),
        effectiveTemplate,
        currentState.resources,
        stackName,
        outputsDigestSource,
        parameterValues,
        conditions,
        currentState.outputs,
        preview
      )
    );
  const mergeOutputs = (resolved: Record<string, unknown>) =>
    mergeResolvedOutputs(engine.outputsRun, {
      persisted: persistedOutputs,
      resolved,
      declaredOutputs: effectiveTemplate.Outputs,
      previousExportNames: currentEffectiveExports,
    });
  const compare = (bag: Record<string, unknown>, names: readonly string[] | undefined) => {
    const nextExports = new Set(names ?? []);
    const exportSetChanged =
      names !== undefined &&
      (currentEffectiveExports.size !== nextExports.size ||
        [...nextExports].some((k) => !currentEffectiveExports.has(k)));
    return {
      outputsChanged: !outputMapsEqual(persistedOutputs, bag),
      exportSetChanged,
      // Filling in the missing export set on a pre-v9 record needs no approval.
      changedExports:
        exportSetChanged && currentState.exportNames !== undefined ? nextExports : undefined,
    };
  };
  // Without exportNames every old key was importable. Only genuinely new keys count.
  const reportedExports = (names: readonly string[]) =>
    new Set(
      currentState.exportNames === undefined ? [...currentEffectiveExports, ...names] : names
    );
  const settle = (resolved: Record<string, unknown>, partial: NoChangeOutputsMerge | undefined) => {
    const settled = settleOutputsMerge(
      engine.outputsRun,
      engine.maskingDeps(),
      engine.options.dryRun ? silent : engine.logger,
      partial,
      persistedOutputs,
      resolved
    );
    const delta = compare(settled.outputsToPersist, settled.exportNamesToPersist);
    if (delta.outputsChanged || delta.changedExports || partial) {
      const names = settled.exportNamesToPersist;
      describeOutputChanges(
        engine,
        persistedOutputs,
        settled.outputsToPersist,
        currentEffectiveExports,
        names === undefined ? currentEffectiveExports : reportedExports(names)
      );
      if (partial) engine.logger.info(unresolvedMessage);
    } else {
      engine.logger.info('No changes detected. Stack is up to date.');
    }
    return { ...settled, ...delta };
  };

  if (engine.options.dryRun) {
    // The internal nested-stack planner already reported its own verdict to the parent.
    if (!engine.options.onOutputsPlanned) {
      const preview: OutputsPreview = {
        skipped: bindingSkippedOutputs(outputsDigestSource, currentState.skippedOutputs),
        outputNames: new Set(),
        uncertainNames: new Set(),
        unknownNames: new Set(),
      };
      const resolved = await withLogMuted(() => resolve(preview));
      const redacted = redactOutputs(engine.maskingDeps(), resolved);
      const known = Object.entries(redacted).filter(([, value]) => value !== undefined);
      if (
        known.length === Object.keys(redacted).length &&
        preview.uncertainNames.size === 0 &&
        preview.unknownNames.size === 0
      ) {
        settle(redacted, undefined);
      } else {
        describeOutputChanges(
          engine,
          persistedOutputs,
          Object.fromEntries(known),
          currentEffectiveExports,
          reportedExports(engine.outputsRun.resolvedExportNames),
          preview
        );
        engine.logger.info(unresolvedMessage);
      }
    }
  } else {
    const resolved = await resolve();
    const resolvedOutputs = redactOutputs(engine.maskingDeps(), resolved);
    await handMaskedOutputsUp(engine, {
      stackName,
      template: effectiveTemplate,
      resources: currentState.resources,
      conditions,
      resolved,
      redacted: resolvedOutputs,
    });
    // Drain BEFORE deciding the outputs bag: a secret recorded during this await must be seen by
    // the save-time check.
    const observedRefresh =
      (await engine.observedCapture.drainObservedCaptures(
        currentState.resources,
        currentState.resources,
        { now: currentState }
      )) > 0;

    const asMerged = mergeOutputs(resolvedOutputs);
    // Ask approval from the pre-recheck bag: it may over-name an Outputs change, never miss one.
    // Old copies are deleted only after outputs resolve.
    const asked =
      asMerged === undefined
        ? compare(resolvedOutputs, engine.outputsRun.resolvedExportNames)
        : asMerged.kind === 'merged'
          ? compare(asMerged.outputs, asMerged.exportNames)
          : undefined;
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
        asked !== undefined && (asked.outputsChanged || asked.changedExports !== undefined),
    });
    // Only before a delete, which the approval above covers. A queued cleanup runs after the save
    // below, which stamps too.
    const stampJournal = async (): Promise<boolean> => {
      if (migrationPending || !stampsJournalBeforeCleanup(engine, currentState)) return true;
      await resolveStackInstanceId();
      const stamped = {
        ...currentState,
        ...supersededJournalSegmentsField(engine.journalSegmentsAtStart),
        lastModified: Date.now(),
      };
      const save = currentEtag === undefined ? {} : { expectedEtag: currentEtag };
      try {
        currentEtag = await engine.stateBackend
          .saveState(stackName, engine.stackRegion, engine.withParentInfo(stamped), save)
          .catch(() =>
            retryStateSaveOverOwnWrite(
              engine.stateBackend,
              stackName,
              engine.stackRegion,
              engine.withParentInfo(stamped)
            )
          );
        return true;
      } catch (error) {
        engine.logger.warn(
          safeMsg`The old resources of an earlier deploy were not deleted, because the state could not be saved first (${asIsMessage(describeAwsFailure(error).detail)}). The next deploy retries them.`
        );
        return false;
      }
    };
    const retryOwn = async (): Promise<boolean> => {
      const carried = await carriedNotHeldByConsumers(
        engine,
        stackName,
        supersededResourcesOf(currentState),
        currentState.resources,
        currentState
      );
      if (
        carried.some((e) => supersededHolderOf(e, currentState.resources) === undefined) &&
        !(await stampJournal())
      ) {
        return false;
      }
      return retryCarriedSupersededResources(
        engine,
        currentState,
        carried,
        currentState.resources,
        {
          stackName,
        }
      );
    };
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
          currentState.resources,
          { stackName }
        );
      }
    )
      ? engine.options.parentStackInfo === undefined && unmarked
      : await retryOwn();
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

    const {
      merge,
      outputsToPersist,
      exportNamesToPersist,
      outputsChanged,
      exportSetChanged,
      changedExports,
    } = settle(resolvedOutputs, asMerged);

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
    let priorReads = currentState;
    let readsChanged = false;
    try {
      const normalizeName = engine.crossStackReadKeyNormalizer();
      readsChanged = crossStackReadsAdded(
        currentState,
        engine.recordedImports,
        engine.recordedOutputReads,
        normalizeName
      );
      if (
        engine.journalSegmentsAtStart?.length === 0 &&
        !merge &&
        !engine.outputsRun.skippedOutputs
      ) {
        priorReads = priorReadsForNoChange(
          currentState,
          template,
          engine.stackRegion,
          engine.recordedImports,
          normalizeName
        );
        readsChanged ||= priorReads !== currentState;
      }
    } catch (err) {
      engine.logger.debug(
        safeMsg`Could not compare the record's cross-stack reads with this deploy's: ${err instanceof Error ? err.name : typeof err}`
      );
    }

    const conditionVerdictsChanged = !conditionVerdictRecordsEqual(
      readRecordedConditionVerdicts(currentState),
      conditionVerdicts
    );

    if (!oldCopiesApproved && (outputsChanged || changedExports)) {
      await requireOutputsOnlyApproval({ options: engine.options, stackName });
    }

    const outputProvenance =
      !outputsChanged && engine.provenanceBaseline?.tokenFree === false
        ? engine.outputReferenceProvenanceFor(
            persistedOutputs,
            redactOutputs(engine.maskingDeps(), persistedOutputs)
          )
        : undefined;
    const outputProvenanceChanged =
      outputProvenance !== undefined &&
      (currentState.outputReferenceProvenance === undefined ||
        !sameOutputTrims(currentState.outputReferenceProvenance, outputProvenance));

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
      outputProvenanceChanged ||
      recordRewritten ||
      conditionVerdictsChanged ||
      outputsChanged ||
      exportSetChanged ||
      skippedOutputsChanged ||
      supersededChanged ||
      carriedNoEchoPending ||
      healedAttributesPending ||
      readsChanged ||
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
          outputs: (outputsChanged ? outputsToPersist : persistedOutputs) as Record<string, string>,
          ...(exportNamesToPersist === undefined
            ? exportNamesCarriedFrom(currentState)
            : { exportNames: [...exportNamesToPersist] }),
          // Always this pass's `skippedOutputs`, even when the outputs bag is carried forward.
          ...(engine.outputsRun.skippedOutputs && {
            skippedOutputs: { ...engine.outputsRun.skippedOutputs },
          }),
          // Keep the union for every read we could not prove absent.
          ...crossStackReadsForPartialSave(
            priorReads,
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
        if (outputsChanged || exportSetChanged || outputsHoldCredential) {
          persistedOutputs = refreshedState.outputs;
          if (outputsChanged) {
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
        } else if (readsChanged) {
          engine.logger.debug('Persisted cross-stack reads (no-change path)');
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
  // A nested stack appends a journal segment here too, which reads them.
  engine.deployStateResources = currentState.resources;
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
    ...(!engine.options.dryRun && {
      outputs: buildDisplayOutputs(template, redactOutputs(engine.maskingDeps(), persistedOutputs)),
    }),
    attributeFallbackCount: engine.resolver.getPhysicalIdFallbackCount(),
  };
}

/** An unchanged resource can skip resolution. Only the template can prove a read went away. */
export function priorReadsForNoChange(
  state: StackState,
  template: CloudFormationTemplate,
  region: string,
  recorded: readonly StateImportEntry[],
  normalize: (name: string) => string
): StackState {
  if (!Array.isArray(state.imports) || state.imports.length === 0) return state;

  const keep = new Set(recorded.map((entry) => normalize(entry.exportName)));
  const local = canonicalizeRegion(region);
  // A foreign producer's region also guides secret replay. An obscured name is ambiguous.
  const protectedRead = (entry: StateImportEntry) =>
    canonicalizeRegion(entry.sourceRegion) !== local ||
    entry.exportName.includes('{{resolve:') ||
    entry.exportName.includes('***') ||
    keep.has(normalize(entry.exportName));
  if (state.imports.every(protectedRead)) return state;

  // A refactor can leave a moved resource's only import on its source. Legacy records
  // without an instance id do not track the ids that left.
  if (
    state.stackInstanceId === undefined ||
    state.retiredNameGenerations !== undefined ||
    state.parentStack !== undefined ||
    !isEmptyList(state.pendingMovesOut) ||
    !isEmptyList(state.orphans) ||
    !isEmptyList(state.supersededResources) ||
    recordHoldsNothing(state) ||
    Object.values(state.resources).some((r) => r.resourceType === 'AWS::CloudFormation::Stack') ||
    Object.values(template.Resources).some((r) => r.Type === 'AWS::CloudFormation::Stack')
  )
    return state;

  const { names, unresolved } = importedExportNames({
    template,
    region,
    stackName: state.stackName,
  });
  if (unresolved) return state;
  for (const name of names) keep.add(normalize(name));
  const imports = state.imports.filter(protectedRead);
  return imports.length === state.imports.length ? state : { ...state, imports };
}

function previewOutputDeps(engine: DeployEngine): OutputsDeps {
  const deps = engine.outputsDeps();
  const buildResolverContext: OutputsDeps['buildResolverContext'] = (...args) => {
    const context = deps.buildResolverContext(...args);
    context.skipDynamicReferences = true;
    return context;
  };
  const resolver: OutputsDeps['resolver'] = {
    async resolve(node, context) {
      // Isolate each expression: the resolver deduplicates repeated reads within a bag.
      const recordedImports: StateImportEntry[] = [];
      const recordedOutputReads: StateOutputReadEntry[] = [];
      const result = await deps.resolver.resolve(node, {
        ...context,
        recordedImports,
        recordedOutputReads,
      });
      const inRun = engine.options.inRunStacks;
      if (
        inRun &&
        [...recordedImports, ...recordedOutputReads].some(({ sourceStack, sourceRegion }) =>
          inRun.has(inRunStackKey(topLevelStackName(sourceStack), sourceRegion))
        )
      ) {
        throw new Error('The producer is part of this dry run.');
      }
      return result;
    },
  };
  const raw = engine.untrimmed;
  return {
    options: { ...deps.options, strictGetAtt: false },
    logger: silent,
    resolver,
    noEchoPositionSources: deps.noEchoPositionSources,
    buildResolverContext,
    ...(raw && {
      untrimmed: (node, resources, stackName) =>
        resolver.resolve(
          node,
          buildResolverContext(
            {
              template: raw.template,
              parameters: raw.parameterValues,
              conditions: raw.conditions,
              resources,
            },
            stackName
          )
        ),
    }),
  };
}

function describeOutputChanges(
  engine: DeployEngine,
  previous: Record<string, unknown>,
  desired: Record<string, unknown>,
  before: ReadonlySet<string>,
  after: ReadonlySet<string>,
  preview?: OutputsPreview
): void {
  const isOutput = (key: string): boolean => preview?.outputNames.has(key) === true;
  // A deploy refuses an alias spelled as another output.
  const mayName = (name: string): boolean =>
    preview !== undefined &&
    (preview.uncertainNames.has(name) ||
      (isOutput(name) ? preview.unknownNames.has(name) : preview.unknownNames.size > 0));
  // The save stores a value equal to an unresolved output's secret as that secret's reference.
  const mayStaySecret = (value: unknown): boolean =>
    preview !== undefined && (containsSecretReferenceText(value) || holdsMaskLeaf(value));
  let added = 0;
  let changed = 0;
  let removed = 0;
  for (const [key, value] of Object.entries(desired)) {
    if (!Object.hasOwn(previous, key)) added++;
    else if (!outputMapsEqual({ value: previous[key] }, { value }) && !mayStaySecret(previous[key]))
      changed++;
  }
  for (const key of Object.keys(previous)) {
    if (!Object.hasOwn(desired, key) && !isOutput(key) && !mayName(key)) removed++;
  }
  const exportsAdded = [...after].filter((key) => !before.has(key)).length;
  const exportsRemoved = [...before].filter((key) => !after.has(key) && !mayName(key)).length;
  if (added || changed || removed || exportsAdded || exportsRemoved) {
    const scope = preview ? 'Partial counts, without the unresolved outputs. ' : '';
    engine.logger.info(
      safeMsg`No resource changes. ${asIsMessage(scope)}Output keys (including export aliases): ${added} added, ${changed} changed, ${removed} removed. Exports: ${exportsAdded} added, ${exportsRemoved} removed.`
    );
  }
}
