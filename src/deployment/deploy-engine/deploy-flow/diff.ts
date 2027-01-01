import { withLogMuted } from '../../../utils/log-mute.js';
import { isMarkedChildRow } from '../../../state/nested-child-record.js';
import { withoutRevertedMark } from '../../masked-property-fingerprints/spelled-references.js';
import {
  heldBackMarks,
  maskedReadRunNote,
  runStacksForMaskedReads,
  type MaskedReadScope,
  withoutHeldBackMarks,
} from '../../masked-read-runs.js';
import { noEchoParametersSettled } from '../update/noecho-macs.js';
import { unknownConditionNames } from '../../unknown-conditions.js';
import { planResentUpdates } from '../../resent-updates.js';
import { markUnfinishedChildRuns, unionOfRows } from '../../unfinished-nested-children.js';
import { markSsmKeyChildRuns } from '../../nested-ssm-key-rows.js';
import { markOutsideReadChildRuns } from '../../nested-outside-reads.js';
import { settleStackTagChildRuns } from '../../nested-stack-tags.js';
import { numberParameterText } from '../../scalar-coerce.js';
import { deploySecretCorpora } from '../coerce-resolved.js';
import { healLegacyLiteralSpellings } from '../legacy-literal-heal.js';
import { healZonelessDbInstanceRecords } from '../../zoneless-db-instance-heal.js';
import { healUnsentReferences } from '../../unsent-reference-heal.js';
import { settleEarlierInputs } from '../../earlier-masked-inputs.js';
import { standsForInheritedSecret } from '../../secret-redaction/nested-stack/reread.js';
import { healMovedCcIdentifiers } from '../../../provisioning/cloud-control/moved-identifier.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { readDbInstanceAvailabilityZone } from '../../../provisioning/providers/rds/live-zone.js';
import {
  freshNoEchoParametersWithDeclared,
  noEchoDiffComparison,
  noEchoPositionSources,
} from '../noecho.js';
import { diffLogMasker, redactParametersForDiff } from '../masking.js';
import {
  deployCalculatorMaskingSubFloorLines,
  subFloorDisplayTainted,
} from '../sub-floor-display.js';
import { makeCanonicalizePropertiesFn } from '../../../provisioning/canonicalize-properties.js';
import { recreateTargetIdsFor } from '../../recreate-target-promotion.js';
import { replaceResourceIdsFor } from '../../replace-resource-targets.js';
import { prefixRenameIdsForPlan } from '../../../cli/commands/prefix-migration-check.js';
import { crossStackOutputProvenanceSource } from '../../read-provenance-sources.js';
import { heldNoEchoReadBy } from '../../held-noecho-references.js';
import {
  changesSinceEarlier,
  comparingQuietly,
  settle,
  warnOfHiddenText,
} from '../../earlier-comparison.js';
import type { DiffCalculator } from '../../../analyzer/diff-calculator.js';
import { type EarlierRun, earlierValueOf, savedValueOf } from '../earlier-run.js';
import { untrimmedDiffResolveOf } from '../untrimmed-run.js';
import {
  changesAroundPadding,
  paddedRows,
  paddingBetween,
  UNTRIMMED_COMPARISON_FAILED,
  withoutPaddedRows,
} from '../../padded-comparison.js';
import type { CrossStackRead } from '../../intrinsic-resolver/context.js';
import { buildResolverContext, maskedInputSources } from '../resolver-context.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../../rollback-executor/types.js';
import { publicReferencesOf } from '../../masked-property-fingerprints.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { ResourceChange, ResourceState, StackState } from '../../../types/state.js';
import type { PassedSecretMacsMember } from '../../noecho-value-macs.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import {
  numberSpellingReplacementRefusal,
  numberSpellingsOf,
} from '../../number-spelling-refusal.js';
import { withChildSpellings } from '../../child-number-spellings.js';
import { givenNumberTexts } from '../../scalar-spelling.js';
import type { PhaseClock } from '../../../utils/phase-timings.js';
import { crossStackReadNodes } from '../../create-only-credential-reads.js';
import type { RedactedAttributeRead, ResolverContext } from '../../intrinsic-resolver/context.js';

/** The row of a nested stack that holds a property a rollback left has its own warning. */
const hasOwnWarning = (record: ResourceState): boolean =>
  record.resourceType === NESTED_STACK_RESOURCE_TYPE && isMarkedChildRow(record);

const SAME_IN_EVERY_STACK = new Set<unknown>(['AWS::Region', 'AWS::AccountId', 'AWS::Partition']);

/** Whether the operand of a cross-stack read says the same in each stack of this region. */
function readsOnlyByLiterals(read: unknown): boolean {
  const literal = (value: unknown): boolean => {
    if (value === null || typeof value !== 'object') return true;
    if (Array.isArray(value)) return value.every(literal);
    return Object.entries(value).every(([key, held]) =>
      key === 'Ref' ? SAME_IN_EVERY_STACK.has(held) : !key.startsWith('Fn::') && literal(held)
    );
  };
  return Object.values(read as Record<string, unknown>).every(literal);
}

export function maskedReadScopeOf(
  engine: DeployEngine,
  {
    stackName,
    currentState,
    effectiveTemplate,
    context,
  }: {
    stackName: string;
    currentState: StackState;
    effectiveTemplate: CloudFormationTemplate;
    context: ResolverContext;
  }
): MaskedReadScope {
  const readsMasked = async (nodes: readonly unknown[]): Promise<boolean> => {
    const reads: RedactedAttributeRead[] = [];
    for (const read of nodes) {
      await engine.resolver.resolve(read, {
        ...context,
        redactedAttributeReads: reads,
        servesHeldOutputs: true,
        recordedSecretValues: new Map(),
        // Its own: the plan compares by what the reads of the deploy recorded.
        recordedImports: [],
        recordedOutputReads: [],
        crossStackReads: new Map(),
        subFloorNoEchoReads: new Set(context.subFloorNoEchoReads),
      });
    }
    return reads.length > 0;
  };
  const readsIn = (node: unknown) => crossStackReadNodes(node, undefined).map((read) => read.node);
  return {
    stackName,
    template: effectiveTemplate,
    resources: currentState.resources,
    childTemplate: engine.secretsRun.fingerprintChildTemplates,
    lacksImport: async (node) => {
      const nodes = readsIn(node);
      // The nested stack can give a parameter of the same name another value.
      return !nodes.every(readsOnlyByLiterals) || readsMasked(nodes).catch(() => true);
    },
    lacksOwnImport: (node) => readsMasked(readsIn(node)).catch(() => undefined),
    stateOf: async (child) =>
      (await engine.stateBackend.getState(child, engine.stackRegion))?.state,
  };
}

export async function calculateDeployDiff(
  engine: DeployEngine,
  {
    stackName,
    currentState,
    effectiveTemplate,
    parameterValues,
    conditions,
    clock,
    forcedNestedChildRuns,
    ssmKeyChildRuns,
    outsideReadChildRuns,
    unfinishedChildren,
    notRun,
    healed,
    heldBack: heldBackByNow,
  }: {
    stackName: string;
    currentState: StackState;
    effectiveTemplate: CloudFormationTemplate;
    parameterValues: Record<string, unknown>;
    conditions: Record<string, boolean>;
    clock: Pick<PhaseClock, 'lap'>;
    forcedNestedChildRuns?: ReadonlySet<string> | undefined;
    ssmKeyChildRuns?: ReadonlySet<string> | undefined;
    outsideReadChildRuns?: ReadonlySet<string> | undefined;
    unfinishedChildren?: ReadonlySet<string> | undefined;
    /** Unfinished nested stacks that this deploy leaves as they are. */
    notRun?: ReadonlySet<string> | undefined;
    /** For a run that only compares: what this deploy's heal of the records found. */
    healed?: Awaited<ReturnType<typeof healUnsentReferences>> | undefined;
    /** For a run that only compares: the marks this deploy leaves out of its own comparison. */
    heldBack?: Awaited<ReturnType<typeof heldBackMarks>> | undefined;
  }
) {
  if (!engine.asEarlier && !engine.comparesOnly) {
    await healLegacyLiteralSpellings(engine, currentState, effectiveTemplate);
  }
  const diffParameters = redactParametersForDiff(engine.maskingDeps(), parameterValues);
  const diffResolverContext = buildResolverContext(
    engine.resolverContextDeps(),
    {
      template: effectiveTemplate,
      resources: currentState.resources,
      // The diff binds REDACTED parameters; provisioning and conditions need the real values
      // (redaction would flip Fn::Equals).
      parameters: diffParameters,
      conditions,
    },
    stackName
  );
  diffResolverContext.bestEffort = true;
  // Leave secret dynamic references unresolved: state stores the expression, so resolving would
  // diff forever and fetch plaintext.
  diffResolverContext.skipDynamicReferences = true;
  const crossStackReads = new Map<string, CrossStackRead>();
  diffResolverContext.crossStackReads = crossStackReads;
  const diffResolveFn = (value: unknown) => engine.resolver.resolve(value, diffResolverContext);
  if (!engine.asEarlier && !engine.comparesOnly) {
    await healZonelessDbInstanceRecords({
      resources: currentState.resources,
      template: effectiveTemplate,
      resolve: diffResolveFn,
      readLiveZone: (identifier) => readDbInstanceAvailabilityZone(identifier, engine.stackRegion),
      log: (line, level) => engine.logger[level](line),
    });
  }
  const loaded = engine.earlier && structuredClone(currentState.resources);
  const unsent = engine.comparesOnly
    ? healed
    : engine.asEarlier
      ? undefined
      : await healUnsentReferences({
          resources: currentState.resources,
          stateVersion: currentState.version,
          template: effectiveTemplate,
          parameters: diffParameters,
          conditions,
          resolve: diffResolveFn,
          // What an earlier cdkd sent was built from the untrimmed texts.
          ...(engine.untrimmed && {
            untrimmed: {
              resolve: untrimmedDiffResolveOf(engine.untrimmed, currentState.resources, stackName)!,
            },
          }),
          compareProperties: comparingQuietly(engine.diffCalculator),
          isInheritedSecret: (token) =>
            standsForInheritedSecret(engine.options.inheritedSecrets, token),
          handedDownParameters: new Set(
            engine.options.inheritedSecrets ? Object.keys(engine.options.parameters ?? {}) : []
          ),
          inheritedProvenance: engine.options.inheritedReferenceProvenance,
          region: engine.stackRegion,
          warn: (line) => engine.logger.warn(line),
        });
  for (const logicalId of healMovedCcIdentifiers(currentState.resources)) {
    engine.logger.debug(
      safeMsg`${logicalId}: its record now names the identifier its properties form`
    );
  }
  const maskedInputSourcesForDiff = maskedInputSources(
    engine.resolverContextDeps(),
    effectiveTemplate,
    currentState.resources,
    conditions,
    stackName
  );
  if (!engine.asEarlier && !engine.comparesOnly) {
    await settleEarlierInputs({
      resources: currentState.resources,
      template: effectiveTemplate,
      sources: maskedInputSourcesForDiff,
      ...(engine.noEchoRun.passedTextMacs && { textMacs: engine.noEchoRun.passedTextMacs }),
      warn: (line) => engine.logger.warn(line),
    });
  }
  const maskedInputsFor = () =>
    maskedInputSourcesForDiff && {
      sources: maskedInputSourcesForDiff,
      members: { conditions, lookUpAfterFailure: false },
      rebaselined: new Map<string, Record<string, string>>(),
      ...(unsent && { reportedKeys: unsent.reported }),
      pendingNotes: engine.secretsRun.unrecordedReferences,
      spelledBackfills: new Map<string, Record<string, string>>(),
      ...(engine.options.dryRun !== true && {
        passedSecretBackfills: new Map<string, Record<string, PassedSecretMacsMember>>(),
      }),
      publicReferences: publicReferencesOf(diffResolverContext.recordedSecretValues, [
        diffResolverContext.recordedSecretValues,
        engine.secretsRun.fingerprintNoEchoValues,
        engine.options.inheritedSecrets,
      ]),
    };
  let maskedInputs: ReturnType<typeof maskedInputsFor>;
  clock.lap('journal, parameters, conditions, DAG build');
  const subFloorTainted = subFloorDisplayTainted(
    effectiveTemplate,
    diffParameters,
    engine.options.inheritedSecrets
  );
  engine.secretsRun.subFloorTainted = subFloorTainted;
  const diffCalculator = deployCalculatorMaskingSubFloorLines(
    engine.diffCalculator,
    effectiveTemplate,
    subFloorTainted
  );
  const readScope = () =>
    maskedReadScopeOf(engine, {
      stackName,
      currentState,
      effectiveTemplate,
      context: diffResolverContext,
    });
  const journaled = engine.replacementRun.ccCreateSegments;
  const failedBefore = (logicalId: string): boolean =>
    journaled === null ||
    (journaled ?? []).some(
      ({ failedOperations = [], supersededLogicalIds = [] }) =>
        !supersededLogicalIds.includes(logicalId) &&
        failedOperations.some((op) => op.logicalId === logicalId)
    );
  const heldBack = heldBackByNow ?? (await heldBackMarks(readScope(), conditions, failedBefore));
  const compare = (calculator: DiffCalculator) => {
    engine.secretsRun.unrecordedReferences.clear();
    maskedInputs = maskedInputsFor();
    return calculator.calculateDiff(
      { ...currentState, resources: withoutHeldBackMarks(currentState.resources, heldBack) },
      effectiveTemplate,
      diffResolveFn,
      makeCanonicalizePropertiesFn(engine.providerRegistry),
      engine.providerRegistry.getAllowedUnsupportedProperties?.(),
      freshNoEchoParametersWithDeclared(
        engine.noEchoRun.inheritedNoEchoParameters,
        effectiveTemplate
      ),
      diffLogMasker(
        engine.secretsRun,
        engine.maskingDeps(),
        diffResolverContext.recordedSecretValues,
        effectiveTemplate,
        parameterValues,
        currentState.resources,
        numberParameterText(effectiveTemplate, engine.options.parameters)
      ),
      forcedReplacementIds(
        recreateTargetIdsFor(engine.options.recreateTargets, stackName),
        replaceResourceIdsFor(engine.options.replaceResources, stackName)
      ),
      maskedInputs,
      engine.options.refusalRecovery,
      noEchoDiffComparison(
        engine.noEchoRun,
        engine.noEchoDeps(),
        currentState.resources,
        effectiveTemplate,
        conditions,
        parameterValues,
        stackName
      ),
      {
        ...(engine.options.inheritedReferenceProvenance && {
          inherited: engine.options.inheritedReferenceProvenance,
        }),
        crossStackOutputs: crossStackOutputProvenanceSource(
          crossStackReads,
          engine.recordedImports,
          engine.stateBackend
        ),
      },
      unionOfRows(
        unionOfRows(forcedNestedChildRuns, ssmKeyChildRuns),
        unionOfRows(outsideReadChildRuns, unfinishedChildren)
      ),
      engine.options.updatePolicy === true,
      prefixRenameIdsForPlan(stackName, currentState),
      {
        secretCorpora: deploySecretCorpora(engine, diffResolverContext.recordedSecretValues),
        parameterText: numberParameterText(
          effectiveTemplate,
          engine.options.parameters,
          engine.comparesOnly === true || engine.asEarlier !== undefined
        ),
        given: diffResolverContext.givenNumberTexts,
        ...(engine.noEchoRun.noEchoConditions !== undefined && {
          conditions: engine.noEchoRun.noEchoConditions,
        }),
      },
      undefined,
      engine.options.pinCcApi?.stackName === stackName
        ? engine.options.pinCcApi.logicalIds
        : undefined
    );
  };
  const { earlier } = engine;
  const said = new Set<string>(unsent?.reported);
  const settling = (resources: Record<string, ResourceState>) => ({
    resources,
    template: effectiveTemplate,
    conditions,
    resolve: diffResolveFn,
    asSent: (node: unknown) => earlierValueOf(earlier!, resources, stackName, node),
    ...(engine.options.dryRun !== true && {
      saved: (key: string, node: unknown) =>
        savedValueOf(engine, {
          stackName,
          template: effectiveTemplate,
          parameterValues,
          conditions,
          resources,
          key,
          node,
        }),
    }),
    sources: maskedInputSourcesForDiff,
    noEcho: noEchoPositionSources(engine.noEchoRun, resources, effectiveTemplate, conditions),
    publicReferences: () => maskedInputs?.publicReferences,
    region: engine.stackRegion,
    said,
    warn: (line: string) => engine.logger.warn(line),
  });
  if (earlier !== undefined) {
    Object.assign(earlier, {
      loaded: loaded!,
      settle: (resources, logicalId, key, value) =>
        settle(settling(resources), logicalId, key, value),
      ...(engine.options.dryRun !== true && {
        warnOfHiddenText: (resources, logicalId) =>
          warnOfHiddenText(
            { ...settling(resources), calculator: diffCalculator },
            logicalId,
            loaded![logicalId],
            (node) =>
              heldNoEchoReadBy(node, engine.noEchoRun.heldReferences.texts, conditions).length > 0
          ),
      }),
    } satisfies Partial<EarlierRun>);
  }
  const { untrimmed } = engine;
  const comparing =
    untrimmed === undefined
      ? compare
      : (calculator: DiffCalculator) =>
          changesAroundPadding({
            now: () => compare(calculator),
            untrimmed: () =>
              withLogMuted(() =>
                calculateDeployDiff(untrimmed.engine, {
                  stackName,
                  currentState: {
                    ...currentState,
                    resources: structuredClone(currentState.resources),
                  },
                  effectiveTemplate: untrimmed.template,
                  parameterValues: untrimmed.parameterValues,
                  conditions: untrimmed.conditions,
                  clock: { lap: () => undefined },
                  forcedNestedChildRuns,
                  ssmKeyChildRuns,
                  outsideReadChildRuns,
                  unfinishedChildren,
                  healed: unsent,
                  heldBack,
                })
              ).then(
                ({ changes: planned }) => planned,
                () => undefined
              ),
            settle: (logicalId, key) =>
              settle(settling(currentState.resources), logicalId, key, undefined, true),
            padding: paddingBetween(untrimmed.parameterValues, parameterValues),
            unavailable: () => engine.logger.warn(UNTRIMMED_COMPARISON_FAILED),
          });
  const changes: Map<string, ResourceChange> =
    earlier === undefined
      ? await comparing(diffCalculator)
      : await changesSinceEarlier({
          ...settling(currentState.resources),
          earlier: async () => {
            const plan = (run: DeployEngine, values: Record<string, unknown>) =>
              withLogMuted(() =>
                calculateDeployDiff(run, {
                  stackName,
                  currentState: { ...currentState, resources: structuredClone(loaded!) },
                  effectiveTemplate: earlier.template,
                  parameterValues: values,
                  conditions: earlier.conditions,
                  clock: { lap: () => undefined },
                  heldBack,
                })
              ).then(({ changes: planned }) => planned);
            let planned = await plan(earlier.engine, earlier.parameterValues);
            // Around the padding: a row only one of the two bindings finds is none.
            if (earlier.trimmed !== undefined) {
              const other = await plan(
                earlier.trimmed.engine,
                earlier.trimmed.parameterValues
              ).catch(() => undefined);
              if (other !== undefined) {
                const padding = paddingBetween(
                  earlier.parameterValues,
                  earlier.trimmed.parameterValues
                );
                planned = withoutPaddedRows(planned, paddedRows(planned, other, padding));
              }
            }
            earlier.changes = planned;
            return planned;
          },
          calculator: diffCalculator,
          now: comparing,
        });
  for (const [logicalId, { changeType }] of changes) {
    if (changeType === 'NO_CHANGE')
      await earlier?.warnOfHiddenText?.(currentState.resources, logicalId);
  }
  engine.replacementRun.numberSpellings = withChildSpellings(
    numberSpellingsOf(
      givenNumberTexts(effectiveTemplate, parameterValues, engine.options.parameters),
      engine.options.inheritedNumberRespellings,
      Object.keys(effectiveTemplate.Parameters ?? {})
    ),
    effectiveTemplate,
    engine.secretsRun.fingerprintChildTemplates,
    currentState.resources
  );
  const respelled = numberSpellingReplacementRefusal(
    stackName,
    changes,
    effectiveTemplate.Resources ?? {},
    engine.replacementRun.numberSpellings
  );
  if (respelled !== undefined) throw respelled;
  planResentUpdates(changes, effectiveTemplate, engine.replacementRun.resentUpdates);
  engine.replacementRun.unfinishedChildren = unfinishedChildren ?? new Set();
  markUnfinishedChildRuns(changes, unfinishedChildren);
  const otherwiseForced = unionOfRows(forcedNestedChildRuns, unfinishedChildren);
  markSsmKeyChildRuns(changes, ssmKeyChildRuns, otherwiseForced);
  markOutsideReadChildRuns(changes, outsideReadChildRuns, otherwiseForced);
  const expectedChildTags = await settleStackTagChildRuns({
    changes,
    template: effectiveTemplate,
    stackTags: engine.options.stackTags,
    state: currentState,
    resolve: diffResolveFn,
    secrets: diffResolverContext.recordedSecretValues,
  });
  if (!engine.asEarlier && !engine.comparesOnly) {
    const sources = noEchoPositionSources(
      engine.noEchoRun,
      currentState.resources,
      effectiveTemplate,
      conditions
    );
    const hidden = unknownConditionNames(effectiveTemplate, sources?.parameters ?? new Set());
    const runs = await runStacksForMaskedReads(
      changes,
      {
        ...readScope(),
        unfinished: unfinishedChildren,
        notRun,
      },
      {
        conditions,
        nestedChild: engine.options.parentStackInfo !== undefined,
        marksPlanned: true,
        sentAnyway: new Set([
          ...engine.replacementRun.resentUpdates.keys(),
          ...(recreateTargetIdsFor(engine.options.recreateTargets, stackName) ?? []),
          ...(replaceResourceIdsFor(engine.options.replaceResources, stackName) ?? []),
        ]),
        recreated: recreateTargetIdsFor(engine.options.recreateTargets, stackName),
        settled: (logicalId, row) =>
          noEchoParametersSettled(
            currentState.resources[logicalId],
            row.path,
            effectiveTemplate.Resources?.[logicalId]?.Properties?.[row.path],
            sources,
            hidden,
            async () => engine.noEchoRun.noEchoMacs?.macs({ createKey: false })
          ),
        heldBack,
        onHeldBack: (logicalId, note) => {
          if (!hasOwnWarning(currentState.resources[logicalId]!)) engine.logger.warn(note);
        },
        onUnsendable: (logicalId, path, note) => {
          const record = currentState.resources[logicalId]!;
          if (!hasOwnWarning(record)) engine.logger.warn(note);
          if (engine.options.dryRun === true) return;
          currentState.resources[logicalId] = withoutRevertedMark(record, path);
        },
      }
    );
    for (const row of runs) {
      engine.logger.info(maskedReadRunNote(row));
    }
  }
  return {
    diffResolverContext,
    maskedInputs,
    changes,
    expectedChildTags,
  };
}

export function forcedReplacementIds(
  a: ReadonlySet<string> | undefined,
  b: ReadonlySet<string> | undefined
): ReadonlySet<string> | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return new Set([...a, ...b]);
}
