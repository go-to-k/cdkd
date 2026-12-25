import {
  markUnfinishedChildRuns,
  unionOfRows,
} from '../../../deployment/unfinished-nested-children.js';
import { warnOfRefusal } from '../../../utils/log-warning-sink.js';
import { settleStackTagChildRuns } from '../../../deployment/nested-stack-tags.js';
import { diffScalarConversion } from '../../../deployment/scalar-coerce.js';
import { stripControlChars, stripForDisplay } from '../../../utils/regexp.js';
import { displayStackName, safeMsg } from '../../../utils/display-safe.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceState, StackState } from '../../../types/state.js';
import { DiffCalculator } from '../../../analyzer/diff-calculator.js';
import { IntrinsicFunctionResolver } from '../../../deployment/intrinsic-function-resolver.js';
import { declaresNoEcho } from '../../../deployment/noecho-declared.js';
import {
  computeOutputsDiff,
  resolveTemplateOutputs,
  templateHasSecretDynamicReference,
  type OutputChange,
} from '../../../analyzer/outputs-diff.js';
import {
  isWholeDynamicReferenceValue,
  noEchoParameterValueSeed,
} from '../../../deployment/outputs-export-alias.js';
import { bindingSkippedOutputs } from '../../../analyzer/skipped-outputs.js';
import {
  hasMaskableValues,
  printingCorpusOf,
  recordLogOnlyParameterValue,
  literalSplitDelimitersOf,
  carryLogOnlyValues,
  type RecordedSecretValues,
  readsNoEchoSource,
  noEchoOutputsComparison,
  recordedNoEchoValuesOf,
  unionOfSecretBags,
} from '../../../deployment/secret-redaction.js';
import { isMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import type { ResolverContext } from '../../../deployment/intrinsic-resolver/context.js';
import {
  noEchoComparisonForTemplate,
  noEchoParameterNamesOf,
} from '../../../deployment/deploy-engine/noecho.js';
import {
  type StateNamingSecrets,
  namingSecretsWithRecordedNoEcho,
  stateSecretNameNeedles,
  secretNamedRecordNeedles,
  storedSecretNameNeedles,
} from '../../../deployment/secret-name-needles.js';
import type { MaskerFn } from '../../../provisioning/masked-retry-logger.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import {
  parameterInputsFor,
  publicReferencesOf,
} from '../../../deployment/masked-property-fingerprints.js';
import { referenceTextOfOutput } from '../../../deployment/masked-property-fingerprints/value-text.js';
import { changeChecks } from './allow-change.js';
import { crossStackSupply, nestedOutputSupply } from '../../../deployment/nested-output-supply.js';
import { childTemplateLoader } from '../../../deployment/nested-output-templates.js';
import type { CrossStackRead } from '../../../deployment/intrinsic-resolver/context.js';
import { producerStatesFrom } from './producer-states-from.js';
import type { RedactedAttributeRead } from '../../../deployment/intrinsic-resolver/context/refusals.js';
import { crossStackOutputProvenanceSource } from '../../../deployment/read-provenance-sources.js';
import { logger } from './logger.js';
import { warnLegacySpelling } from '../../../deployment/deploy-engine/deploy-flow/plan-checks.js';
import {
  noteAdoptedSsmNameHeals,
  previewSsmNameHeal,
  previewZonelessDbInstanceHeal,
} from './preview-record-heals.js';
import type { StackDiffResult, ComputeStackDiffOptions } from './types.js';
import { currentLogLineMasker } from '../../../utils/log-line-masker.js';
import { type ConditionScope, conditionSettledIn, deployRefusalWarnings } from './refusals.js';
import { deployRunsPreflight, previewNodeRefusals, underNodeCondition } from './node-refusals.js';
import { classifyPassedSsmTokens } from './passed-ssm-tokens.js';
import {
  standInTokensOf,
  credentialAttributeNeedles,
  diffPrintingSecrets,
  createDiffPrintingMasker,
  maskResourceChangeForDisplay,
  maskOutputChangeForDisplay,
} from './printing.js';
import {
  bindParametersAndConditions,
  unknownConditionNames,
  warnMovedConditions,
} from './parameters-conditions.js';
import { previewOrphanSplice } from './orphan-splice.js';
import { outputChangesAfterResolutionFailure } from './outputs-failure.js';
import { trustedResourceNames } from './trust.js';
import { takenFnIfArms } from '../../../deployment/recreate-target-readers.js';
import { createSecretReaders, readsNewSecret } from './secret-readers.js';
import { healerUnderRecordPrintingBag } from './child-parameters.js';
import { stackIdTailOf } from '../../../state/stack-id-tail.js';
import { previewNoEchoMacChanges } from './noecho-macs.js';
import {
  markProducerTaint,
  type MovedInputs,
  type MovedValueInput,
  movedValueReader,
  namesCondition,
  previewProducerValues,
  readsPreviewedOutput,
  readsUnknownPreviewValue,
  recordProducerPreview,
} from '../../../analyzer/cross-stack-preview.js';
import { producerReadsSecretFedName } from './cross-stack-taint.js';
import { previewReplaceResourcePlan, withoutWarnings } from './replace-resource-preview.js';
import { prefixRenameIdsForPlan } from '../prefix-migration-check.js';
import {
  holdsUnknownSsmWrite,
  NO_SSM_WRITES,
  plannedSsmWrites,
  readsWrittenSsm,
  ssmFedParameters,
  ssmWritersOf,
  ssmWriteLookup,
} from '../../../analyzer/run-ssm-writes.js';
import { templatesMayWriteSsm } from './run-written-ssm.js';
import { heldVersionSources } from '../../../deployment/same-content-versions.js';

const printable = (value: unknown): string =>
  typeof value === 'object' ? JSON.stringify(value) : String(value);

export async function computeStackDiff(
  loadedState: StackState,
  template: CloudFormationTemplate,
  region: string,
  stackName: string,
  stateBackend: S3StateBackend,
  diffCalculator: DiffCalculator,
  options: ComputeStackDiffOptions = {}
): Promise<StackDiffResult> {
  const {
    parameters,
    canonicalizeProperties,
    ccRouteUnavailableReason,
    cfnFallback,
    producerLookup,
    consumerAccount,
    noEchoMacCache,
    macWriteOnlyLookups,
    inheritSecretBearingTemplate,
    inheritedSecrets,
    inheritedSecretTokens,
    inheritedDerivedNames,
    attributeHealer: unboundAttributeHealer,
    readLiveDbInstanceZone,
    parentUnresolvedParameters,
    parentMovedParameters,
    mayWriteSsm,
    ssmWritesBefore = NO_SSM_WRITES,
    inheritedNoEchoParameters,
    inheritedNoEchoParametersAnyVerdict,
    ssmNameHeal = 'apply',
    crossStackPreview,
    recordCrossStackPreview,
    secretFedNames,
  } = options;
  const currentState = previewSsmNameHeal(loadedState, template, stackName, ssmNameHeal);
  let healResources: Readonly<Record<string, ResourceState>> = currentState.resources ?? {};
  let healNamingSecrets:
    | ((resources: Readonly<Record<string, ResourceState>>) => StateNamingSecrets)
    | undefined;
  const attributeHealer =
    unboundAttributeHealer &&
    healerUnderRecordPrintingBag(
      unboundAttributeHealer,
      () => healResources,
      (map) => healNamingSecrets?.(map)
    );
  const noEchoParametersOf = (t: CloudFormationTemplate): Set<string> =>
    new Set([...noEchoParameterNamesOf(t), ...(inheritedNoEchoParameters ?? [])]);
  const inheritedForResolver =
    inheritedSecrets !== undefined && hasMaskableValues(inheritedSecrets)
      ? inheritedSecrets
      : undefined;
  const secretStandInTokens = standInTokensOf(inheritedSecretTokens);
  const previewedSsm = ssmWriteLookup(
    {
      region,
      account: consumerAccount,
      mayWriteItself: templatesMayWriteSsm(() => [ssmWritersOf(template)]),
    },
    ssmWritesBefore
  );
  const removedReads = new Set<string>();
  const intrinsicResolver = new IntrinsicFunctionResolver(region, {
    cfnFallback: cfnFallback ?? true,
    ...(producerLookup && { producerLookup }),
    ...(consumerAccount && { consumerAccount }),
    ...(previewedSsm && { previewedSsm }),
    onRemovedRead: (reason) => removedReads.add(reason),
  });

  // Deep-copy before parameter binding or resolution, matching the deploy engine's snapshot so
  // digests agree.
  const outputsDigestSource: CloudFormationTemplate = structuredClone({
    ...template,
    Resources: {},
  });

  const {
    refusals: bindingRefusals,
    mergedParameters,
    unboundParameterNames,
    effectiveTemplate,
    conditions,
    trustedParameters,
    everyConditionKnown,
    trustedConditions,
    stillUnknown,
    unsettledConditions,
  } = await bindParametersAndConditions({
    template,
    parameters,
    stackName,
    stateBackend,
    currentState,
    intrinsicResolver,
    inheritedForResolver,
    inheritedSecrets,
    parentUnresolvedParameters,
    attributeHealer,
    deployBinds: deployRunsPreflight({ ...options, ssmNameHeal }),
    mayWriteSsm,
  });

  const ssmFed = ssmFedParameters(template, parameters, previewedSsm);
  const movedParameters = new Set([...(parentMovedParameters ?? []), ...ssmFed.unknown]);
  const movedInputs: MovedInputs | undefined =
    movedParameters.size > 0
      ? {
          parameters: movedParameters,
          conditions: unknownConditionNames(template, movedParameters),
        }
      : undefined;
  if (movedInputs !== undefined && Object.keys(currentState.resources ?? {}).length > 0) {
    warnMovedConditions(template, movedInputs.conditions, stackName);
  }

  // `diffSecrets` log-only needles are for printing only and must not drive decisions.
  const diffSecrets: RecordedSecretValues = new Map();
  const splitPieces: RecordedSecretValues = new Map();
  // Separate bags for `splitPieces`/`derivedNames`: the corpus is inherited by nested children and
  // must exclude them.
  const derivedNames: RecordedSecretValues = credentialAttributeNeedles(currentState);
  // The resolver registers the encoded or split form only of a needle its sink already holds.
  if (inheritedDerivedNames) carryLogOnlyValues(inheritedDerivedNames, derivedNames);
  const scalarConversion = diffScalarConversion(
    [diffSecrets, inheritedSecrets, splitPieces, derivedNames],
    template,
    { parameters, conditions, unknown: stillUnknown }
  );
  const splitDelimiters = literalSplitDelimitersOf(
    template,
    new Set(
      Object.entries(template.Parameters ?? {})
        .filter(([, definition]) => declaresNoEcho(definition))
        .map(([name]) => name)
    )
  );
  for (const [name, definition] of Object.entries(template.Parameters ?? {})) {
    if (
      declaresNoEcho(definition) &&
      mergedParameters !== undefined &&
      Object.prototype.hasOwnProperty.call(mergedParameters, name) &&
      !isWholeDynamicReferenceValue(mergedParameters[name])
    ) {
      recordLogOnlyParameterValue(diffSecrets, mergedParameters[name]);
      recordLogOnlyParameterValue(splitPieces, mergedParameters[name], splitDelimiters);
    }
  }
  // Judge with this pre-walk copy: the resolver later adds `Fn::Split` fragments to `diffSecrets`,
  // which would over-mask.
  const noEchoJudgeValues: RecordedSecretValues = new Map(diffSecrets);
  carryLogOnlyValues(diffSecrets, noEchoJudgeValues);
  const namingNoEchoParameters = noEchoParametersOf(effectiveTemplate);
  const namingConditions =
    conditions === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(conditions).filter(([name]) => !stillUnknown.includes(name))
        );
  const namingTemplateResources = (effectiveTemplate.Resources ?? {}) as Record<
    string,
    { Type?: unknown; Properties?: unknown } | undefined
  >;
  const recordedNamingValues = (
    resources: Readonly<Record<string, ResourceState>>,
    logicalId: string
  ): RecordedSecretValues | undefined => {
    const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
    const templateResource = Object.hasOwn(namingTemplateResources, logicalId)
      ? namingTemplateResources[logicalId]
      : undefined;
    const bag = recordedNoEchoValuesOf(
      templateResource?.Type === record?.resourceType ? templateResource?.Properties : undefined,
      record,
      namingNoEchoParameters,
      namingConditions
    );
    return hasMaskableValues(bag) ? bag : undefined;
  };
  const noEchoJudge = (
    resources: Readonly<Record<string, ResourceState>>
  ): ((logicalId: string) => RecordedSecretValues | undefined) =>
    namingSecretsWithRecordedNoEcho(noEchoJudgeValues, (logicalId) =>
      recordedNamingValues(resources, logicalId)
    );
  // `diffSecrets` grows mid-walk, so memoize only the record's stored values and take the union
  // per call.
  const liveNamingJudge = (
    resources: Readonly<Record<string, ResourceState>>
  ): ((logicalId: string) => RecordedSecretValues | undefined) => {
    const memo = new Map<string, { record: unknown; bag: RecordedSecretValues | undefined }>();
    return (logicalId) => {
      const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
      let hit = memo.get(logicalId);
      if (hit === undefined || hit.record !== record) {
        hit = { record, bag: recordedNamingValues(resources, logicalId) };
        memo.set(logicalId, hit);
      }
      const stored = hit.bag;
      return stored === undefined ? diffSecrets : unionOfSecretBags([diffSecrets, stored]);
    };
  };
  healNamingSecrets = noEchoJudge;
  const stateNames = storedSecretNameNeedles(
    currentState.resources ?? {},
    noEchoJudge(currentState.resources ?? {}),
    new Map(),
    currentState.outputs
  );
  const outputsPassSecrets: RecordedSecretValues = new Map();
  const printing = createDiffPrintingMasker(
    [diffSecrets, inheritedForResolver, outputsPassSecrets],
    [
      splitPieces,
      derivedNames,
      stateNames,
      ...(inheritedDerivedNames ? [inheritedDerivedNames] : []),
    ]
  );
  const maskForLog: MaskerFn = printing.mask;
  const readsMovedInput =
    movedInputs && movedValueReader({ changes: new Map(), template, movedInputs });
  const unmovedConditions = Object.fromEntries(
    Object.entries(conditions ?? {}).filter(
      ([name]) =>
        !stillUnknown.includes(name) &&
        !unsettledConditions.has(name) &&
        movedInputs?.conditions.has(name) !== true
    )
  );
  const readsSsmFedParameter = movedValueReader({
    changes: new Map(),
    template,
    movedInputs: {
      parameters: ssmFed.previewed,
      conditions: unknownConditionNames(template, ssmFed.previewed),
    },
  });
  const readsSsmFed = (value: unknown): boolean =>
    readsWrittenSsm(value, previewedSsm) || readsSsmFedParameter(value);
  const readsUnknownSsm = (value: unknown): boolean =>
    holdsUnknownSsmWrite(ssmWritesBefore) &&
    readsWrittenSsm(value, previewedSsm, (write) => write.kind !== 'known');
  const readsUnknownRunValue = (value: unknown): boolean =>
    (crossStackPreview !== undefined &&
      readsUnknownPreviewValue(crossStackPreview, region, value)) ||
    readsUnknownSsm(value);
  const secretReaders = createSecretReaders(
    new IntrinsicFunctionResolver(region, {
      cfnFallback: false,
      quiet: true,
      ...(producerLookup && { producerLookup }),
      ...(consumerAccount && { consumerAccount }),
    }),
    printing.mask,
    (value) => takenFnIfArms(value, unmovedConditions),
    options.parentSecretParameters
  );

  // A plain `ssm` token names its parameter's type only once this run looked it up.
  const secretTokens = new Set(secretStandInTokens);
  const resolveRecordingInto =
    (
      bag: RecordedSecretValues,
      printingSecrets?: RecordedSecretValues,
      crossStackReads?: Map<string, CrossStackRead>,
      redactedAttributeReads?: RedactedAttributeRead[],
      backend: S3StateBackend = stateBackend
    ) =>
    async (value: unknown): Promise<unknown> => {
      const context: ResolverContext = {
        recordedSecretValues: bag,
        ...(redactedAttributeReads && { redactedAttributeReads }),
        ...(printingSecrets && { printingSecrets }),
        ...(crossStackReads && { crossStackReads }),
        secretNameNeedles: stateSecretNameNeedles(
          currentState.resources,
          liveNamingJudge(currentState.resources)
        ),
        secretNameSink: derivedNames,
        producerCredentialSink: derivedNames,
        ...(inheritedForResolver && { inheritedSecrets: inheritedForResolver }),
        ...(secretStandInTokens && { secretStandInTokens }),
        template: effectiveTemplate,
        resources: currentState.resources,
        stateBackend: backend,
        stackName,
        ...(crossStackPreview && { crossStackPreview }),
        ...(movedInputs && { movedInputs }),
        stackIdTail: () => stackIdTailOf(currentState, stackName),
        stackIdOverride: () => currentState?.signalReceiverStackId,
        bestEffort: true,
        // Pass parameters and defaults as the deploy does, or `Ref`s to them diff as spurious
        // UPDATEs.
        ...(mergedParameters && { parameters: mergedParameters }),
        ...(conditions && { conditions }),
        // Secret `{{resolve:...}}` refs stay unresolved: state stores the expression, and
        // resolving would print plaintext.
        skipDynamicReferences: true,
        skippedSecretReferences: secretTokens,
        ...(attributeHealer && { attributeHealer }),
      };
      try {
        const resolved = await intrinsicResolver.resolve(value, context);
        await classifyPassedSsmTokens(resolved, secretTokens, (token) =>
          intrinsicResolver.resolve(token, context)
        );
        return resolved;
      } catch (error) {
        const {
          movedInputs: _moved,
          crossStackPreview: _preview,
          crossStackReads: _reads,
          redactedAttributeReads: _redacted,
          attributeHealer: _healer,
          ...recorded
        } = context;
        await secretReaders.note(
          value,
          { ...recorded, ...(crossStackPreview && { crossStackTaint: crossStackPreview }) },
          readsMovedInput?.(value) === true ||
            crossStackPreview?.holdsAnyUnknown() === true ||
            holdsUnknownSsmWrite(ssmWritesBefore)
        );
        throw error;
      }
    };
  const crossStackReads = new Map<string, CrossStackRead>();
  const resolveFn = resolveRecordingInto(diffSecrets, undefined, crossStackReads);
  const conditionScope: ConditionScope = { template: effectiveTemplate, conditions, stillUnknown };
  const orphanSplice = await previewOrphanSplice({
    currentState,
    options,
    effectiveTemplate,
    stackName,
    region,
    noEchoJudge,
    stateNames,
    setHealResources: (resources) => {
      healResources = resources;
    },
    scope: conditionScope,
  });
  const { adoptedOrphans, adoptedRecords, deployRefusals, unreadableOrphans } = orphanSplice;
  const stateForDiff = await previewZonelessDbInstanceHeal(
    orphanSplice.stateForDiff,
    effectiveTemplate,
    resolveFn,
    readLiveDbInstanceZone
  );
  noteAdoptedSsmNameHeals(currentState, adoptedRecords, template, stackName);
  let { blocking } = orphanSplice;
  for (const warning of orphanSplice.refusalWarnings)
    warnOfRefusal(logger, stackName, printing.mask(warning));

  const maskedInputs: NonNullable<Parameters<DiffCalculator['calculateDiff']>[8]> = {
    members: { conditions: unmovedConditions, lookUpAfterFailure: true },
    readsMovedOutput: async (value) =>
      readsSsmFed(value) ||
      (crossStackPreview !== undefined &&
        readsPreviewedOutput(crossStackPreview, region, stackName, value, {
          conditions: unmovedConditions,
          resolve: resolveFn,
        })),
  };
  if (options.previewMaskedInputs === true) {
    const classified = parameterInputsFor({
      template,
      values: mergedParameters,
      unbound: unboundParameterNames,
    });
    const resourcesForInputs = stateForDiff.resources;
    Object.assign(maskedInputs, {
      sources: {
        template: effectiveTemplate,
        parameterInput: classified.parameterInput,
        conditions,
        childTemplate: childTemplateLoader(options.nestedTemplates),
        resolve: async (node: unknown) => {
          const secrets: RecordedSecretValues = new Map();
          const value = await intrinsicResolver.resolve(structuredClone(node), {
            recordedSecretValues: secrets,
            secretNameNeedles: stateSecretNameNeedles(
              resourcesForInputs,
              liveNamingJudge(resourcesForInputs)
            ),
            secretNameSink: derivedNames,
            template: effectiveTemplate,
            resources: resourcesForInputs,
            stateBackend,
            stackName,
            stackIdTail: () => stackIdTailOf(currentState, stackName),
            stackIdOverride: () => currentState?.signalReceiverStackId,
            bestEffort: true,
            ...(Object.keys(classified.bound).length > 0 && { parameters: classified.bound }),
            ...(conditions && Object.keys(conditions).length > 0 && { conditions }),
            skipDynamicReferences: true,
            ...(crossStackPreview && { crossStackPreview }),
            staleAttributeHeal: { phase: 'probe' },
          });
          return { value, secrets };
        },
      },
      publicReferences: publicReferencesOf(diffSecrets, [
        diffSecrets,
        noEchoParameterValueSeed(
          effectiveTemplate.Parameters,
          mergedParameters,
          inheritedForResolver,
          parameters
        ),
        inheritedSecrets,
      ]),
    } satisfies Partial<typeof maskedInputs>);
  }
  const diffWith = (forcedReplacements: ReadonlySet<string> | undefined, quiet?: boolean) =>
    (quiet === true ? withoutWarnings(diffCalculator) : diffCalculator).calculateDiff(
      stateForDiff,
      effectiveTemplate,
      resolveFn,
      canonicalizeProperties,
      undefined,
      undefined,
      maskForLog,
      forcedReplacements,
      maskedInputs,
      options.refusalRecovery,
      noEchoComparisonForTemplate(
        effectiveTemplate,
        namingConditions,
        mergedParameters,
        stateForDiff.resources,
        new Set([region, stackName]),
        inheritedNoEchoParameters
      ),
      {
        ...(options.inheritedReferenceProvenance && {
          inherited: options.inheritedReferenceProvenance,
        }),
        crossStackOutputs: crossStackOutputProvenanceSource(
          crossStackReads,
          crossStackReads,
          stateBackend
        ),
      },
      unionOfRows(options.forcedNestedChildRuns, options.unfinishedChildren),
      options.updatePolicy === true,
      prefixRenameIdsForPlan(stackName, stateForDiff),
      scalarConversion,
      inheritedNoEchoParameters
    );
  const planned = await previewReplaceResourcePlan({
    diff: diffWith,
    settle: (rows) =>
      settleStackTagChildRuns({
        changes: rows,
        template: effectiveTemplate,
        stackTags: options.stackTags,
        state: stateForDiff,
        resolve: resolveFn,
        secrets: diffSecrets,
      }),
    targetIds: options.replaceResources,
    stackName,
    state: stateForDiff,
    template: effectiveTemplate,
    conditions: namingConditions ?? {},
    scope: conditionScope,
    warn: (message) => warnOfRefusal(logger, stackName, printing.mask(message)),
  });
  const { changes, settled: childStackTags } = planned;
  markUnfinishedChildRuns(changes, options.unfinishedChildren);
  blocking = [...blocking, ...planned.blocking];
  warnLegacySpelling(changes, effectiveTemplate, stackName, logger);
  const macConditions =
    conditions === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(conditions).filter(([name]) => !stillUnknown.includes(name))
        );
  const macMoved = await previewNoEchoMacChanges({
    changes,
    template: effectiveTemplate,
    resources: stateForDiff.resources,
    parameterValues: mergedParameters,
    sources: {
      parameters: noEchoParametersOf(effectiveTemplate),
      ...(macConditions !== undefined && { conditions: macConditions }),
    },
    nestedChild: inheritedSecrets !== undefined || inheritedNoEchoParameters !== undefined,
    stackName,
    region,
    stackInstanceId: stateForDiff.stackInstanceId,
    logger,
    ...(noEchoMacCache !== undefined && { cache: noEchoMacCache }),
    ...(macWriteOnlyLookups !== undefined && { writeOnlyLookups: macWriteOnlyLookups }),
    ...(maskedInputs.sources !== undefined && { inputSources: maskedInputs.sources }),
  });
  if (macMoved.length > 0) {
    logger.info(
      safeMsg`Stack ${displayStackName(stackName)}: ${macMoved.sort().join(', ')} read a NoEcho parameter whose value changed since the last deploy (its recorded MAC differs): the deploy sends it.`
    );
  }
  const knownConditions =
    conditions === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(conditions).filter(([name]) => !stillUnknown.includes(name))
        );
  const undecidedConditions = new Set([
    ...unsettledConditions,
    ...(options.preflight?.withoutFlags ? (movedInputs?.conditions ?? []) : []),
  ]);
  const settledConditions =
    knownConditions &&
    Object.fromEntries(
      Object.entries(knownConditions).filter(([name]) => !undecidedConditions.has(name))
    );
  const noEchoReaders = Object.keys(effectiveTemplate.Resources ?? {}).filter(
    (logicalId) =>
      changes.get(logicalId)?.changeType === 'NO_CHANGE' &&
      readsNoEchoSource(effectiveTemplate.Resources?.[logicalId]?.Properties, {
        parameters: noEchoParametersOf(effectiveTemplate),
        ...(knownConditions !== undefined && { conditions: knownConditions }),
      })
  );
  if (noEchoReaders.length > 0) {
    logger.info(
      safeMsg`Stack ${displayStackName(stackName)}: ${String(noEchoReaders.length)} unchanged resource(s) read a NoEcho parameter, whose value state holds only as ***: the deploy compares it with AWS, and updates a resource whose value changed.`
    );
  }

  const refused = await previewNodeRefusals({
    changes,
    stateResources: stateForDiff.resources,
    stackHasInstanceId: stateForDiff.stackInstanceId !== undefined,
    template: effectiveTemplate,
    knownConditions: settledConditions,
    maskForLog,
    scope: { ...conditionScope, stillUnknown: [...undecidedConditions] },
    options: { ...options, ssmNameHeal },
  });
  const binding = underNodeCondition(bindingRefusals, options.preflight);
  blocking = [...binding.blocking, ...blocking, ...refused.blocking];
  for (const warning of [...binding.warnings, ...refused.warnings]) {
    if (refused.notes.includes(warning)) logger.warn(printing.mask(warning));
    else warnOfRefusal(logger, stackName, printing.mask(warning));
  }

  const flagRefusalsBlock =
    options.preflight?.withoutFlags === true && deployRunsPreflight({ ...options, ssmNameHeal });
  const uncertainRefusals = new Set<string>();
  const resolveForRedactedReads = (
    node: unknown,
    reads: RedactedAttributeRead[]
  ): Promise<unknown> =>
    resolveRecordingInto(
      new Map(),
      undefined,
      undefined,
      reads,
      producerStatesFrom(crossStackReads, stateBackend)
    )(node);
  for (const reason of await deployRefusalWarnings(changes, stateForDiff.resources, {
    ...(flagRefusalsBlock && {
      uncertain: uncertainRefusals,
      unsettledConditions: undecidedConditions,
    }),
    createRouteOf: options.createRouteOf,
    template: effectiveTemplate,
    ccRouteUnavailableReason,
    conditionSettled: conditionSettledIn(conditions, stillUnknown),
    scalarConversion,
    stackRegion: region,
    ...(options.replaceResources !== undefined && { replaceResources: options.replaceResources }),
    knownConditions,
    parameters: mergedParameters,
    outputSupply: nestedOutputSupply({
      referenceText: (row, attribute) =>
        maskedInputs.sources && referenceTextOfOutput(row, attribute, maskedInputs.sources),
      stackName,
      region,
      template: effectiveTemplate,
      resources: stateForDiff.resources,
      loader: childTemplateLoader(options.nestedTemplates),
      changes,
      conditions: knownConditions,
      crossStack: crossStackSupply(resolveForRedactedReads),
      readRecord: async (name, childRegion) =>
        (await stateBackend.getState(name, childRegion, { readOnly: true }))?.state,
    }),
    resolveForRedactedReads,
  })) {
    const certain = flagRefusalsBlock && !uncertainRefusals.has(reason);
    const flagged = certain
      ? underNodeCondition([reason], options.preflight)
      : { blocking: [], warnings: [reason] };
    blocking = [...blocking, ...flagged.blocking];
    for (const warning of flagged.warnings)
      warnOfRefusal(logger, stackName, printing.mask(warning));
  }

  // Must be decided after `changes`: an output referencing a resource being changed must not bind
  // to the skipped record.
  const changedLogicalIds = new Set(
    [...changes.values()].filter((c) => c.changeType !== 'NO_CHANGE').map((c) => c.logicalId)
  );
  const bindingSkipped = bindingSkippedOutputs(
    outputsDigestSource,
    currentState.skippedOutputs,
    changedLogicalIds
  );
  const noEchoSeed = noEchoParameterValueSeed(
    effectiveTemplate.Parameters,
    mergedParameters,
    inheritedForResolver,
    parameters
  );
  const recordDeclaresNoEchoAttribute = (logicalId: string, attribute: string): boolean => {
    const record = Object.hasOwn(stateForDiff.resources, logicalId)
      ? stateForDiff.resources[logicalId]
      : undefined;
    const names = record?.noEchoAttributeNames as unknown;
    return Array.isArray(names) && names.includes(attribute);
  };
  const resolved = await resolveTemplateOutputs(
    effectiveTemplate,
    resolveFn,
    conditions,
    currentState.outputs,
    bindingSkipped,
    {
      resolveInto: (bag) => resolveRecordingInto(bag, diffSecrets),
      secrets: outputsPassSecrets,
      noEchoParameterValues: noEchoSeed,
      noEchoNameSources: {
        parameters: noEchoParametersOf(effectiveTemplate),
        ...(knownConditions !== undefined && { conditions: knownConditions }),
      },
      ...(inheritedNoEchoParametersAnyVerdict !== undefined && {
        noEchoNameParametersAnyVerdict: inheritedNoEchoParametersAnyVerdict,
      }),
      noEchoAttributeIsNoEcho: recordDeclaresNoEchoAttribute,
    },
    heldVersionSources(stateForDiff.resources)
  );
  const templateHasSecretReference =
    resolved.templateHasSecretReference ||
    inheritSecretBearingTemplate === true ||
    (!everyConditionKnown && templateHasSecretDynamicReference(template));
  // An output served by a `NoEcho` source persists as `***`, so compare it as `***` on both sides;
  // an unchanged one is no change.
  const outputTemplateValues: Record<string, unknown> = Object.create(null) as Record<
    string,
    unknown
  >;
  for (const [name, definition] of Object.entries(effectiveTemplate.Outputs ?? {})) {
    outputTemplateValues[name] = (definition as { Value?: unknown } | undefined)?.Value;
  }
  const compareNoEchoOutputs = noEchoOutputsComparison(outputTemplateValues, {
    parameters: noEchoParametersOf(effectiveTemplate),
    attributeIsNoEcho: recordDeclaresNoEchoAttribute,
    ...(knownConditions !== undefined && { conditions: knownConditions }),
  });
  const diffOutputsAgainst = (
    rawDesired: Record<string, unknown>,
    exportNames: ReadonlySet<string>,
    forceLegacyRecord = false
  ): OutputChange[] => {
    const { current: storedOutputs, desired } = compareNoEchoOutputs(
      currentState.outputs,
      rawDesired
    );
    return computeOutputsDiff(storedOutputs, desired, exportNames, resolved.secretSourceKeys, {
      declaredKeys: resolved.declaredKeys,
      templateHasSecretReference,
      forceLegacyRecord,
      secretBearingExportNames: resolved.secretBearingExportNames,
      refusedNoEchoExportNames: resolved.refusedNoEchoExportNames,
      exportNameReadsNoEcho: resolved.exportNameReadsNoEcho,
      storedExportNames: Array.isArray(currentState.exportNames)
        ? currentState.exportNames.filter((name): name is string => typeof name === 'string')
        : undefined,
    });
  };

  // Merge partial outputs only when the deploy takes the no-change path and failures mirror it;
  // else report no delta.
  let outputChanges: OutputChange[] = [];
  if (!resolved.resolutionFailed) {
    outputChanges = diffOutputsAgainst(resolved.outputs, resolved.exportNames);
  } else {
    outputChanges = outputChangesAfterResolutionFailure({
      diffCalculator,
      changes,
      resolved,
      everyConditionKnown,
      template,
      currentState,
      effectiveTemplate,
      outputsPassSecrets,
      noEchoSeed,
      diffOutputsAgainst,
      stackName,
    });
  }

  const plannedMoves: MovedValueInput = {
    changes,
    template: effectiveTemplate,
    state: stateForDiff,
    ...(knownConditions !== undefined && { conditions: knownConditions }),
    ...(settledConditions !== undefined && { settledConditions }),
    ...(movedInputs && { movedInputs }),
  };
  const holdsSecret = (text: string): boolean => printing.mask(text) !== text;
  const noEchoOutputs = new Set(
    compareNoEchoOutputs(currentState.outputs, resolved.outputs).masked
  );
  const movedOutputs: StackDiffResult['movedOutputs'] = (nestedOutputs, parentRow) => {
    const moved = new Set(
      previewProducerValues({
        ...plannedMoves,
        nestedOutputs,
        stackName,
        desiredOutputs: resolved.outputs,
        storedOutputs: currentState.outputs,
        exportNameOf: new Map(),
        holdsSecret,
        noEchoOutputs,
        readsUnknownPreview: readsUnknownRunValue,
      }).outputs.keys()
    );
    const readsChangedParameter = movedValueReader({
      changes: new Map(),
      template: effectiveTemplate,
      ...(settledConditions !== undefined && { settledConditions }),
      movedInputs: {
        parameters: parentRow.changedParameters,
        conditions: unknownConditionNames(template, parentRow.changedParameters),
      },
    });
    for (const [name, value] of Object.entries(outputTemplateValues)) {
      const stored = currentState.outputs?.[name];
      // A masked output cannot be compared, so ask whether what feeds it changes.
      if (isMaskLeaf(stored) && readsChangedParameter(value)) moved.add(name);
      // A killed deploy can leave the nested stack's record ahead of the parent's.
      const recorded = parentRow.recordedAttributes?.[`Outputs.${name}`];
      if (
        stored !== undefined &&
        recorded !== undefined &&
        !isMaskLeaf(stored) &&
        !isMaskLeaf(recorded) &&
        printable(stored) !== printable(recorded)
      ) {
        moved.add(name);
      }
    }
    return moved;
  };

  const readsSecretFed = producerReadsSecretFedName(secretFedNames);
  const producer = {
    stackName,
    template: effectiveTemplate,
    desiredOutputs: resolved.outputs,
    storedOutputs: currentState.outputs,
    ...(readsSecretFed && { readsSecretFedName: readsSecretFed }),
  };
  if (crossStackPreview && recordCrossStackPreview) {
    await recordProducerPreview(crossStackPreview, region, resolveFn, {
      ...producer,
      changes,
      state: stateForDiff,
      ...(knownConditions !== undefined && { conditions: knownConditions }),
      ...(settledConditions !== undefined && { settledConditions }),
      ...(movedInputs && { movedInputs }),
      holdsSecret,
      noEchoOutputs,
      readsUnknownPreview: readsUnknownRunValue,
      storedExportNames: currentState.exportNames,
    });
  } else if (crossStackPreview && readsSecretFed) {
    await markProducerTaint(crossStackPreview, resolveFn, producer);
  }

  // Asked again for every nested stack, and a failed read is not cached.
  const ssmWriteValues = new Map<string, Promise<unknown>>();
  const resolveSsmWriteOnce = (value: unknown): Promise<unknown> => {
    const text = JSON.stringify(value);
    const held = ssmWriteValues.get(text) ?? resolveFn(value);
    ssmWriteValues.set(text, held);
    return held;
  };

  for (const reason of removedReads) warnOfRefusal(logger, stackName, printing.mask(reason));

  const printingSecrets = printing.corpus();
  let shownBlocking = blocking;
  let shownDeployRefusals = deployRefusals;
  // The logger would mask the refusals that otherwise warn; its needles are gone once they print.
  const maskLine = options.preflight?.withoutFlags ? currentLogLineMasker() : undefined;
  // Before the sanitizing below, which can break a needle, and again after it.
  if (maskLine) shownBlocking = shownBlocking.map(maskLine);
  const mask: MaskerFn = printing.mask;
  const readsSecured = readsNewSecret(changes, secretTokens);
  // Always: a record can hold a secret in the clear that this diff never looked up.
  const shownChanges = new Map(
    [...changes].map(([logicalId, change]) => [
      logicalId,
      maskResourceChangeForDisplay(
        change,
        mask,
        secretTokens,
        (value) => secretReaders.holds(value) || readsSecured(value)
      ),
    ])
  );
  const nameCorpus = printingCorpusOf(printing.maskCorpus());
  const shownOutputChanges = outputChanges.map((change) =>
    maskOutputChangeForDisplay(change, mask, nameCorpus, secretTokens)
  );
  if (hasMaskableValues(printing.maskCorpus())) {
    // Mask after each sanitizing step: stripping can assemble a secret that was not matchable
    // before.
    const maskReason = (reason: string): string =>
      mask(stripForDisplay(mask(stripControlChars(mask(reason)))));
    shownBlocking = shownBlocking.map(maskReason);
    shownDeployRefusals = deployRefusals.map(maskReason);
  }

  if (maskLine) shownBlocking = shownBlocking.map(maskLine);

  return {
    changes: shownChanges,
    childStackTags,
    readsMoved: (nestedOutputs) => {
      const readsMoved = movedValueReader({ ...plannedMoves, nestedOutputs });
      return (value) => readsMoved(value) || readsUnknownSsm(value);
    },
    ssmWrites: (nestedOutputs) => {
      const readsMoved = movedValueReader({ ...plannedMoves, nestedOutputs });
      return plannedSsmWrites({
        stackName,
        region,
        changes,
        template: effectiveTemplate,
        resources: stateForDiff.resources,
        resolve: resolveSsmWriteOnce,
        readsUnknown: (value) => readsMoved(value) || readsUnknownRunValue(value),
        holdsSecret,
        mayWriteFrom: (rows) => templatesMayWriteSsm(() => [rows]),
      });
    },
    movedOutputs,
    readsSecret: secretReaders.holds,
    ...changeChecks(
      stackName,
      changes,
      stateForDiff,
      effectiveTemplate,
      printing.mask,
      resolved,
      knownConditions,
      options.replaceResources,
      movedInputs && ((value) => namesCondition(value, movedInputs.conditions)),
      secretReaders.holds
    ),
    outputChanges: shownOutputChanges,
    adoptedOrphans,
    adoptedRecords,
    blocking: shownBlocking,
    unreadableOrphans,
    deployRefusals: shownDeployRefusals,
    effectiveTemplate,
    printingSecrets,
    derivedNames: diffPrintingSecrets([derivedNames, inheritedDerivedNames]),
    secretNamedRecords: secretNamedRecordNeedles(
      stateForDiff.resources,
      noEchoJudge(stateForDiff.resources)
    ),
    namingSecretsFor: noEchoJudge,
    resolvedParameters: mergedParameters,
    conditions,
    knownConditions,
    settledConditions,
    trust: {
      parameters: trustedParameters,
      conditions: trustedConditions,
      resources: trustedResourceNames(
        effectiveTemplate,
        stateForDiff,
        changes,
        trustedParameters,
        trustedConditions,
        conditions
      ),
    },
  };
}
