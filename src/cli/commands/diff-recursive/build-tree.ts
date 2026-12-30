import { comparingQuietly } from '../../../deployment/earlier-comparison.js';
import {
  unfinishedChildNote,
  unfinishedNestedChildrenInBackend,
} from '../../../deployment/unfinished-nested-children.js';
import {
  mergeSsmWrites,
  NO_SSM_WRITES,
  precedingLogicalIds,
  type SsmWrites,
  ssmWriteLookup,
  withoutSsmRemovals,
} from '../../../analyzer/run-ssm-writes.js';
import { ownNameHolderWarnings } from '../../../deployment/own-name-holder.js';
import { prepareStackTags } from '../../../provisioning/stack-tag-targets.js';
import { deletedRowRecordTainted, maskDeletedSubtree } from './deleted-subtree-taint.js';
import { childStackTags } from '../../../provisioning/stack-tags.js';
import { previewResentUpdates } from './preview-resent-updates.js';
import { hintSidesOf, rollbackOrphanIds } from '../../../analyzer/refactor-hints.js';
import type { CreateRouteOf } from '../../../deployment/deploy-engine/update-policy.js';
import { displayIdent, displayStackName } from '../../../utils/display-safe.js';
import { displayAssemblyPath } from '../../../utils/assembly-path.js';
import {
  findNestedTemplateTreeDefect,
  renderNestedTemplateTreeDefect,
  templateIdentity,
} from '../../../utils/nested-template-cycle.js';
import * as path from 'node:path';
import type { CloudFormationTemplate, TemplateResource } from '../../../types/resource.js';
import type { ResourceState, StackState } from '../../../types/state.js';
import { DiffCalculator } from '../../../analyzer/diff-calculator.js';
import type { CanonicalizePropertiesFn } from '../../../analyzer/diff-calculator.js';
import type { ProducerLookup } from '../../../deployment/intrinsic-resolver/cdk-cross-account-ref.js';
import { templateHasSecretDynamicReference } from '../../../analyzer/outputs-diff.js';
import {
  hasMaskableValues,
  isSecretExpressionByVerdictOrSpelling,
  recordLogOnlyValue,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import { noEchoParameterNamesOf } from '../../../deployment/deploy-engine/noecho.js';
import {
  checkNestedSsmNames,
  nestedSsmNameDeferredNote,
  nestedSsmNameRowNote,
} from '../../../deployment/nested-ssm-name-check.js';
import { logger } from './logger.js';
import { secretNamedRecordNeedles } from '../../../deployment/secret-name-needles.js';
import { withPrintingSecrets } from '../../../deployment/resource-secrets-scope.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { StaleAttributeHealer } from '../../../deployment/stale-attribute-heal.js';
import type { LiveDbInstanceZoneReader } from '../../../deployment/zoneless-db-instance-heal.js';
import {
  rewriteTemplateAssetReferences,
  type AssetRedirectMap,
} from '../../../assets/asset-redirect.js';
import {
  prefetchCreateOnlyPropertyPaths,
  templateResourceTypes,
} from '../../../provisioning/create-only-properties.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../retire-cfn-stack.js';
import {
  findDestructiveChanges,
  keptOldCopies,
  pendingOldCopyDeletes,
  type OldCopiesKeptForConsumers,
} from '../../../analyzer/destructive-changes.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import type { ReferenceProvenance } from '../../../types/state.js';
import { inheritedProvenanceForChildDiff } from '../../../deployment/read-provenance-sources.js';
import { referenceTokensIn } from '../../../deployment/reference-provenance-record.js';
import {
  nestedRowsHoldingSentText,
  nestedSentTextNote,
} from '../../../deployment/nested-unsent-references.js';
import {
  nestedOutsideReadDeferredNote,
  nestedOutsideReadUnprovenNote,
  nestedRowsWithMovedOutsideReads,
  outsideReadResolver,
} from '../../../deployment/nested-outside-reads.js';
import { withLogMuted } from '../../../utils/log-mute.js';
import { withTokensThroughParameter } from '../../../deployment/unsent-reference-heal.js';
import type {
  DiffTreeNode,
  ParentRowInputs,
  PassedInputs,
  CcRouteUnavailableReason,
  StackDiffResult,
  BoundForChildren,
  EarlierInputs,
  SecretTokensByParameter,
  NodePreflight,
} from './types.js';
import {
  EMPTY_TEMPLATE,
  readNestedTemplate,
  indexNestedChildTemplates,
} from './nested-template.js';
import { loadStateOrEmpty } from './load-state.js';
import { diffPrintingSecrets } from './printing.js';
import {
  calculatorMaskingPassedSecretLines,
  maskPassedSecretChanges,
  maskPassedSecretOutputs,
  maskPassedSecretReasons,
  mixedSecretRowKeys,
  mixedSecretTagKeys,
  recordedValuesOf,
  securityDiffWithPassedSecretWithheld,
  taintedNamesOf,
} from './passed-secret-display.js';
import { subtreeTaintedNames } from './cross-stack-taint.js';
import { computeStackDiff } from './compute-stack-diff.js';
import type { SettledRead } from '../../../analyzer/moved-grants.js';
import {
  type CrossStackPreview,
  orderProducersFirst,
  templatesMayExport,
} from '../../../analyzer/cross-stack-preview.js';
import {
  noEchoFedChildParameters,
  changedChildParameters,
  childParametersReading,
  passedParameter,
  resolveChildStackParameters,
  recordedTemplateResources,
  healerUnderRecordPrintingBag,
} from './child-parameters.js';
import { collectCcApiRoutes } from './routes.js';
import { outputRowsAfterWalk, planMaskedReadRuns } from './moved-outputs.js';
import {
  cutParametersFedBy,
  inOuterCutScope,
  withCutParameters,
} from '../../../deployment/secret-redaction/cut-parameter-scope.js';
import type { UnsettledSuspectReader } from './unsettled-suspects.js';
import { childPreflight, childRowRunsEngine } from './node-refusals.js';
import { nestedTemplatesUnder, templatesMayWriteSsm, type MayWriteSsm } from './run-written-ssm.js';

export async function buildDiffTree(args: {
  stackName: string;
  displayName: string;
  region: string;
  previewOrphanAdoption?: (
    state: StackState,
    effectiveTemplate: CloudFormationTemplate,
    stackName: string,
    region: string
  ) => Promise<{ adopted: Record<string, ResourceState>; refusals: string[] }>;
  attributeHealerFor?: (stackName: string, region: string) => StaleAttributeHealer;
  liveDbInstanceZoneReaderFor?: (region: string) => LiveDbInstanceZoneReader;
  readUnsettledSuspects?: UnsettledSuspectReader;
  template: CloudFormationTemplate;
  nestedTemplates: Record<string, string>;
  recursive: boolean;
  stateBackend: S3StateBackend;
  diffCalculator: DiffCalculator;
  parameters?: Record<string, unknown>;
  parentUnresolvedParameters?: ReadonlySet<string>;
  parentMovedParameters?: ReadonlySet<string>;
  settledParentParameter?: (name: string) => Promise<SettledRead>;
  parentSecretParameters?: ReadonlySet<string>;
  /** Receives the names of the outputs this stack's deploy moves, once its subtree is walked. */
  onMovedOutputs?: (names: ReadonlySet<string>) => void;
  parentRow?: ParentRowInputs;
  mayWriteSsm?: MayWriteSsm;
  ssmWritesBefore?: SsmWrites;
  /** Receives what this stack's deploy writes to SSM, once its subtree is walked. */
  onSsmWrites?: (writes: SsmWrites) => void;
  canonicalizeProperties?: CanonicalizePropertiesFn;
  ccRouteUnavailableReason?: CcRouteUnavailableReason;
  /**
   * The caller must already have applied the asset rewrite to the ROOT template; this walker
   * rewrites only nested ones.
   */
  assetRedirect?: AssetRedirectMap;
  cfnFallback?: boolean;
  updatePolicy?: boolean;
  /** Root only, never passed to a child: a logical id names a resource in one template. */
  replaceResources?: ReadonlySet<string>;
  createRouteOf?: CreateRouteOf;
  preflight?: NodePreflight;
  producerLookup?: ProducerLookup;
  crossStackPreview?: CrossStackPreview;
  consumerAccount?: string;
  /**
   * OR-accumulated down the walk: a deleted grandchild relies on the nearest live ancestor that
   * holds a secret reference.
   */
  parentHasSecretReference?: boolean;
  /**
   * The ancestor chain only, not a global visited set: sibling rows may name the same child
   * template.
   */
  ancestorTemplatePaths?: ReadonlySet<string>;
  /**
   * Required, and not inferable from `~` in stackName (prebuilt assemblies allow it) or from
   * ancestorTemplatePaths.
   */
  isNestedChild: boolean;
  ssmNameHeal?: 'apply' | 'pending';
  inheritedSecrets?: RecordedSecretValues;
  inheritedDerivedNames?: RecordedSecretValues;
  inheritedNoEchoParameters?: ReadonlySet<string>;
  inheritedNoEchoParametersAnyVerdict?: ReadonlySet<string>;
  refusalRecovery?: LockRecoveryContext;
  inheritedReferenceProvenance?: ReadonlyMap<string, ReferenceProvenance>;
  earlier?: EarlierInputs;
  untrimmed?: { parameters: Record<string, unknown> };
  inheritedInputs?: PassedInputs | undefined;
  inheritedSecretTokens?: SecretTokensByParameter;
  stackTags?: Readonly<Record<string, string>>;
  inheritedMixedSecretParameters?: ReadonlySet<string>;
  inheritedMixedSecretTagKeys?: ReadonlySet<string>;
  keptOldCopiesFor?: (state: StackState) => Promise<OldCopiesKeptForConsumers>;
}): Promise<DiffTreeNode> {
  const {
    stackName,
    displayName,
    region,
    template: synthTemplate,
    nestedTemplates,
    recursive,
    stateBackend,
    diffCalculator,
    parentHasSecretReference,
    parameters,
    parentUnresolvedParameters,
    parentMovedParameters,
    settledParentParameter,
    parentSecretParameters,
    onMovedOutputs,
    parentRow,
    mayWriteSsm,
    ssmWritesBefore = NO_SSM_WRITES,
    onSsmWrites,
    canonicalizeProperties,
    ccRouteUnavailableReason,
    assetRedirect,
    cfnFallback,
    updatePolicy,
    replaceResources,
    createRouteOf,
    preflight,
    producerLookup,
    crossStackPreview,
    consumerAccount,
    previewOrphanAdoption,
    attributeHealerFor,
    liveDbInstanceZoneReaderFor,
    readUnsettledSuspects,
    ancestorTemplatePaths,
    isNestedChild,
    ssmNameHeal,
    inheritedSecrets,
    inheritedDerivedNames,
    inheritedNoEchoParameters,
    inheritedNoEchoParametersAnyVerdict,
    refusalRecovery,
    inheritedReferenceProvenance,
    earlier,
    untrimmed,
    inheritedInputs,
    inheritedSecretTokens,
    stackTags,
    inheritedMixedSecretParameters,
    inheritedMixedSecretTagKeys,
    keptOldCopiesFor,
  } = args;
  const handedDownTokens = isNestedChild ? referenceTokensIn(parameters) : undefined;
  const unboundHealer = attributeHealerFor?.(stackName, region);
  const settleStackTags = prepareStackTags(synthTemplate, stackTags, (line) => logger.warn(line));

  const { state, unreadable, unreadableContainers, deployRefusals, found } = await loadStateOrEmpty(
    stackName,
    region,
    stateBackend,
    refusalRecovery
  );
  const template = await settleStackTags(state.resources);
  const unsettledRefusal = await readUnsettledSuspects?.(stackName, region, state, template);
  if (unsettledRefusal !== undefined) deployRefusals.push(unsettledRefusal);
  const attributeHealer = unboundHealer;
  const createOnlyPrefetch = prefetchCreateOnlyPropertyPaths(
    templateResourceTypes(recordedTemplateResources(template, state))
  );
  const secretBearingAbove =
    parentHasSecretReference === true || templateHasSecretDynamicReference(template);
  const unfinishedRead =
    ssmNameHeal === 'pending'
      ? undefined
      : unfinishedNestedChildrenInBackend({
          state,
          template,
          stackName,
          region,
          loadJournal: async (name, childRegion) =>
            await stateBackend.loadRollbackJournal(name, childRegion),
        });
  const nestedSsmCheck =
    ssmNameHeal === 'pending'
      ? undefined
      : await checkNestedSsmNames({
          state,
          template,
          stackName,
          region,
          nestedTemplates,
          readRecord: async (name, childRegion) =>
            (await stateBackend.getState(name, childRegion, { readOnly: true }))?.state,
        });
  for (const row of nestedSsmCheck?.forcedRows ?? []) logger.info(nestedSsmNameRowNote(row));
  for (const row of nestedSsmCheck?.deferredRows ?? []) logger.info(nestedSsmNameDeferredNote(row));
  const sentTextRows = await nestedRowsHoldingSentText({
    template,
    resources: state.resources ?? {},
    stackName,
    region,
    nestedTemplates,
    readRecord: async (name, childRegion) =>
      (await stateBackend.getState(name, childRegion, { readOnly: true }))?.state,
    withoutMacs: false,
    compareProperties: comparingQuietly(diffCalculator),
  });
  for (const row of sentTextRows) logger.info(nestedSentTextNote(row));
  const outsideReads = await nestedRowsWithMovedOutsideReads({
    template,
    resources: state.resources ?? {},
    stackName,
    region,
    nestedTemplates,
    stackTags,
    assetRedirect,
    stateBackend,
    readRecord: async (name, childRegion) =>
      (await stateBackend.getState(name, childRegion, { readOnly: true }))?.state,
    resolver: outsideReadResolver({
      region,
      cfnFallback,
      producerLookup,
      consumerAccount,
      previewedSsm: ssmWriteLookup({ region, account: consumerAccount }, ssmWritesBefore),
    }),
    crossStack: crossStackPreview ? { crossStackPreview } : {},
    calculator: diffCalculator,
    canonicalizeProperties,
  });
  const unfinishedChildren = await unfinishedRead;
  const ownSecretNames = taintedNamesOf(template, inheritedMixedSecretParameters);
  const passedSecretNames = crossStackPreview?.anyTainted()
    ? subtreeTaintedNames(
        template,
        nestedTemplates,
        inheritedMixedSecretParameters ?? [],
        crossStackPreview,
        ancestorTemplatePaths ? { ancestors: ancestorTemplatePaths } : {}
      )
    : ownSecretNames;
  const readsTaintedCrossStack = passedSecretNames.size > ownSecretNames.size;
  const passedSecretRecordNeedles = recordedValuesOf(state.resources ?? {}, passedSecretNames);
  for (const value of readsTaintedCrossStack ? (crossStackPreview?.taintedValues() ?? []) : []) {
    recordLogOnlyValue(passedSecretRecordNeedles, value);
  }
  // The deploy skips an unchanged row's stack, so its template publishes and writes nothing.
  const nodeRuns = !isNestedChild || ssmNameHeal === 'apply';
  const underPassedSecretNeedles = <T>(run: () => Promise<T>): Promise<T> =>
    hasMaskableValues(passedSecretRecordNeedles)
      ? withPrintingSecrets(passedSecretRecordNeedles, run)
      : run();
  const runComputeStackDiff = underPassedSecretNeedles<StackDiffResult>;
  const planResent = found
    ? previewResentUpdates(stateBackend, stackName, region, state)
    : undefined;
  let stackDiff: StackDiffResult;
  try {
    stackDiff = await runComputeStackDiff(() =>
      computeStackDiff(
        state,
        template,
        region,
        stackName,
        stateBackend,
        calculatorMaskingPassedSecretLines(diffCalculator, template, passedSecretNames),
        {
          nestedStacksWalked: recursive,
          ...(parameters && { parameters }),
          ...(parentUnresolvedParameters && { parentUnresolvedParameters }),
          ...(parentMovedParameters && { parentMovedParameters }),
          ...(settledParentParameter && { settledParentParameter }),
          ...(parentSecretParameters && { parentSecretParameters }),
          ...(mayWriteSsm && { mayWriteSsm }),
          ssmWritesBefore,
          ...(canonicalizeProperties && { canonicalizeProperties }),
          ...(ccRouteUnavailableReason && { ccRouteUnavailableReason }),
          ...(cfnFallback !== undefined && { cfnFallback }),
          ...(updatePolicy === true && { updatePolicy }),
          ...(replaceResources !== undefined && !isNestedChild && { replaceResources }),
          ...(createRouteOf && { createRouteOf }),
          ...(preflight && { preflight }),
          ...(producerLookup && { producerLookup }),
          ...(consumerAccount && { consumerAccount }),
          ...(crossStackPreview && {
            crossStackPreview,
            recordCrossStackPreview: nodeRuns,
            secretFedNames: passedSecretNames,
          }),
          ...(previewOrphanAdoption && { previewOrphanAdoption }),
          ...(inheritedSecrets && { inheritedSecrets }),
          ...(inheritedDerivedNames && { inheritedDerivedNames }),
          ...(inheritedNoEchoParameters && { inheritedNoEchoParameters }),
          ...(inheritedNoEchoParametersAnyVerdict && { inheritedNoEchoParametersAnyVerdict }),
          ...(inheritedReferenceProvenance && { inheritedReferenceProvenance }),
          ...(handedDownTokens && {
            // Only a secret: the parent's deploy resolves that, and leaves other text as it is.
            handedDownTokens: new Set(
              [...handedDownTokens].filter(isSecretExpressionByVerdictOrSpelling)
            ),
          }),
          ...(earlier && { earlier }),
          ...(untrimmed && { untrimmed }),
          ...(inheritedInputs && { inheritedInputs }),
          ...(inheritedSecretTokens && { inheritedSecretTokens }),
          ...(attributeHealer && { attributeHealer }),
          ...(liveDbInstanceZoneReaderFor && {
            readLiveDbInstanceZone: liveDbInstanceZoneReaderFor(region),
          }),
          ...(refusalRecovery && { refusalRecovery }),
          inheritSecretBearingTemplate: false,
          previewMaskedInputs: !isNestedChild,
          ...(ssmNameHeal && { ssmNameHeal }),
          forcedNestedChildRuns: new Set([...(nestedSsmCheck?.forcedRows ?? []), ...sentTextRows]),
          outsideReadChildRuns: outsideReads.forcedRows,
          ...(unfinishedChildren && { unfinishedChildren }),
          ...(stackTags && { stackTags }),
          nestedTemplates,
        }
      )
    );
  } finally {
    createOnlyPrefetch.cancel();
  }
  const {
    changes,
    securityDiff,
    adoptedOrphans,
    adoptedRecords,
    blocking,
    unreadableOrphans,
    deployRefusals: adoptedDeployRefusals,
    effectiveTemplate,
    printingSecrets,
    derivedNames: nodeDerivedNames,
    secretNamedRecords: nodeStateNames,
    namingSecretsFor,
    resolvedParameters,
    numberText,
    conditions,
    knownConditions,
    settledConditions,
    trust,
  } = stackDiff;
  await planResent?.(changes, effectiveTemplate);
  const left = (row: string): boolean => changes.get(row)?.changeType === 'NO_CHANGE';
  for (const row of [...outsideReads.deferredRows].filter(left))
    logger.info(nestedOutsideReadDeferredNote(row));
  for (const row of [...outsideReads.unprovenRows].filter(left))
    logger.info(nestedOutsideReadUnprovenNote(row));
  for (const row of unfinishedChildren ?? []) {
    if (changes.get(row)?.nestedChildUnfinished === true) logger.info(unfinishedChildNote(row));
  }
  const stateAfterAdoption =
    Object.keys(adoptedRecords).length > 0
      ? { ...state, resources: { ...state.resources, ...adoptedRecords } }
      : state;
  if (nodeRuns) planMaskedReadRuns(stackDiff, stateAfterAdoption, isNestedChild, logger);
  const ccApiRoutes = collectCcApiRoutes(
    effectiveTemplate,
    stateAfterAdoption,
    changes,
    ccRouteUnavailableReason ?? (() => undefined)
  );
  const kept =
    ssmNameHeal === 'pending' || isNestedChild
      ? undefined
      : await keptOldCopiesFor?.(stateAfterAdoption);
  const ownNameHolders =
    ssmNameHeal === 'pending'
      ? []
      : ownNameHolderWarnings(stackName, changes.values(), stateAfterAdoption);
  const settleOutputRows = outputRowsAfterWalk(stackDiff, template, passedSecretNames);
  const node: DiffTreeNode = {
    stackName,
    displayName,
    region,
    constructPath: stackDiff.constructPath,
    // Called after the walk, outside this stack's scope: bound to it here.
    checkChanges: stackDiff.checkChanges && inOuterCutScope(stackDiff.checkChanges),
    settledOutput: stackDiff.settledOutput && inOuterCutScope(stackDiff.settledOutput),
    changes: maskPassedSecretChanges(
      changes,
      template,
      passedSecretNames,
      inheritedMixedSecretTagKeys
    ),
    securityDiff: securityDiffWithPassedSecretWithheld(
      securityDiff && inOuterCutScope(securityDiff),
      changes,
      template,
      passedSecretNames
    ),
    ccApiRoutes,
    outputChanges: maskPassedSecretOutputs(stackDiff.outputChanges, template, passedSecretNames),
    adoptedOrphans,
    blocking: maskPassedSecretReasons(
      isNestedChild ? blocking : [...deployRefusals, ...adoptedDeployRefusals, ...blocking],
      template,
      passedSecretNames,
      state.orphans
    ),
    unreadable,
    unreadableContainers,
    unreadableOrphans,
    destructiveChanges: [
      ...findDestructiveChanges(
        stackName,
        changes.values(),
        stateAfterAdoption.resources,
        effectiveTemplate
      ),
      ...(ssmNameHeal === 'pending'
        ? []
        : pendingOldCopyDeletes(stackName, stateAfterAdoption, kept)),
    ],
    ...(kept !== undefined && {
      keptOldCopies: keptOldCopies(stackName, stateAfterAdoption, kept),
    }),
    ...(ownNameHolders.length > 0 && { ownNameHolders }),
    children: [],
  };
  if (found && !isNestedChild && node.blocking.length === 0) {
    node.refactorSides = hintSidesOf(
      changes.values(),
      effectiveTemplate,
      rollbackOrphanIds(state.orphans),
      stateAfterAdoption.resources
    );
  }
  if (!recursive) {
    if (onSsmWrites) {
      const unwalked = Object.entries(nestedTemplates)
        .filter(([logicalId]) => childRowRunsEngine(changes.get(logicalId)))
        .map(([logicalId, file]) => nestedTemplatesUnder({ [logicalId]: file }));
      const templates = unwalked.flatMap((under) => [...under]);
      const own = mergeSsmWrites((await stackDiff.ssmWrites(new Map())).values());
      onSsmWrites(
        withoutSsmRemovals(
          own,
          templatesMayWriteSsm(() => templates)
        )
      );
      crossStackPreview?.dropRemovedExports(stackName, templatesMayExport(templates));
    }
    return node;
  }

  const templateRows = Object.entries(effectiveTemplate.Resources ?? {}).filter(
    ([, resource]) => resource?.Type === NESTED_STACK_RESOURCE_TYPE
  );
  const templateChildIds = new Set(templateRows.map(([logicalId]) => logicalId));
  const childNodes = new Map<string, DiffTreeNode>();
  const movedNestedOutputs = new Map<string, ReadonlySet<string>>();
  const nestedSsmWrites = new Map<string, SsmWrites>();
  for (const [logicalId, resource] of producersFirst(templateRows, effectiveTemplate)) {
    const childTemplatePath = nestedTemplates[logicalId];
    if (!childTemplatePath) {
      throw new Error(
        `Nested template file not found for ${NESTED_STACK_RESOURCE_TYPE} ${displayIdent(logicalId)} under ` +
          `stack ${displayStackName(stackName)}. Verify the synth output emits Metadata['aws:asset:path'] on ` +
          `this resource (CDK 2.x cdk.NestedStack does so by default), then re-run synth.`
      );
    }
    const childStackName = `${stackName}~${logicalId}`;
    // Cycle check keys on templateIdentity (real directory, so symlinks resolve), matching the
    // deploy-side walk.
    const resolvedChildPath = path.resolve(childTemplatePath);
    const childIdentity = templateIdentity(childTemplatePath);
    if (ancestorTemplatePaths?.has(childIdentity) === true) {
      // Sanitize every interpolation: a hand-modified assembly controls all of them.
      throw new Error(
        `Nested stack ${displayIdent(logicalId)} under stack ${displayStackName(stackName)} ` +
          `resolves to nested template ${displayAssemblyPath(resolvedChildPath)}, which is already ` +
          `being diffed higher up the same nesting chain. Its Metadata['aws:asset:path'] ` +
          `closes a cycle; CDK emits an acyclic nested template tree, so this indicates the ` +
          `synth output was hand-modified or generated by a non-CDK toolchain. ` +
          `Refusing to diff.`
      );
    }
    const childAncestorTemplatePaths = new Set(ancestorTemplatePaths ?? []).add(childIdentity);
    const childTemplate = readNestedTemplate(childTemplatePath);
    // Index before the asset rewrite, as the deploy does: the rewrite also changes
    // `aws:asset:path` strings.
    const grandchildTemplates = indexNestedChildTemplates(childTemplate, childTemplatePath);
    if (assetRedirect) {
      rewriteTemplateAssetReferences(childTemplate, assetRedirect);
    }
    // Use stateAfterAdoption, not state: a child parameter may reference a just-adopted resource.
    const childUnresolvedParameters = new Set<string>();
    const childNoEchoParameters = noEchoFedChildParameters(
      resource,
      new Set([...noEchoParameterNamesOf(effectiveTemplate), ...(inheritedNoEchoParameters ?? [])]),
      knownConditions,
      stateAfterAdoption.resources
    );
    const noEchoHeld = new Set([
      ...noEchoParameterNamesOf(effectiveTemplate),
      ...(inheritedNoEchoParameters ?? []),
      ...(inheritedNoEchoParametersAnyVerdict ?? []),
    ]);
    const childNoEchoParametersAnyVerdict = noEchoFedChildParameters(
      resource,
      noEchoHeld,
      undefined,
      stateAfterAdoption.resources
    );
    const childMovedParameters = childParametersReading(
      resource,
      stackDiff.readsMoved(movedNestedOutputs)
    );
    // Mask-only needles: never add them to the child's `inheritedSecrets`.
    const rowDerivedNames: RecordedSecretValues = new Map();
    const childSecretTokens = new Map<string, ReadonlySet<string>>();
    const previewedSsm = ssmWriteLookup({ region, account: consumerAccount }, ssmWritesBefore);
    const childParameters = await underPassedSecretNeedles(() =>
      resolveChildStackParameters(
        resource,
        effectiveTemplate,
        stateAfterAdoption,
        region,
        stackName,
        stateBackend,
        resolvedParameters,
        conditions,
        cfnFallback,
        printingSecrets,
        // The healers share one in-flight read per record, run in the first caller's context, so
        // bind the printing bag here too.
        attributeHealer &&
          healerUnderRecordPrintingBag(
            attributeHealer,
            () => stateAfterAdoption.resources ?? {},
            namingSecretsFor
          ),
        childUnresolvedParameters,
        trust,
        rowDerivedNames,
        producerLookup,
        consumerAccount,
        { inherited: inheritedSecretTokens, child: childSecretTokens },
        crossStackPreview,
        childMovedParameters,
        undefined,
        previewedSsm,
        numberText,
        noEchoHeld,
        stackDiff.givenTexts
      )
    );
    const childMixedSecretParameters = mixedSecretRowKeys(
      resource.Properties,
      childParameters,
      passedSecretNames
    );
    const childMixedSecretTagKeys = mixedSecretTagKeys(
      resource.Properties,
      stackDiff.childStackTags?.get(logicalId),
      passedSecretNames,
      inheritedMixedSecretTagKeys
    );
    const passedSecretNeedles: RecordedSecretValues = new Map();
    for (const key of childMixedSecretParameters) {
      const value = Object.hasOwn(childParameters, key) ? childParameters[key] : undefined;
      if (typeof value === 'string' && value.length > 0) {
        recordLogOnlyValue(passedSecretNeedles, value);
      }
    }
    const childDerivedNames = diffPrintingSecrets([
      nodeDerivedNames,
      rowDerivedNames,
      nodeStateNames,
      passedSecretNeedles,
    ]);
    const recordedRowProvenance = inheritedProvenanceForChildDiff({
      row: resource,
      rowRecord: Object.hasOwn(stateAfterAdoption.resources, logicalId)
        ? stateAfterAdoption.resources[logicalId]
        : undefined,
      rowProvisioned: changes.get(logicalId)?.changeType === 'UPDATE',
      parentRecords: stateAfterAdoption.resources,
      parentTemplate: effectiveTemplate,
    });
    const childReferenceProvenance = withTokensThroughParameter(
      recordedRowProvenance,
      resource.Properties?.['Parameters'],
      childSecretTokens,
      {
        template: effectiveTemplate,
        conditions: settledConditions,
        isInheritedSecret: (token) => handedDownTokens?.has(token) === true,
        inheritedProvenance: inheritedReferenceProvenance,
      }
    );
    const childPassFor = (bind: () => Promise<BoundForChildren>, asEarlier?: true) =>
      withLogMuted(async (): Promise<EarlierInputs> => {
        const bound = await bind();
        const unresolved = new Set<string>();
        const tokens = new Map<string, ReadonlySet<string>>();
        const passed = await underPassedSecretNeedles(() =>
          resolveChildStackParameters(
            resource,
            bound.effectiveTemplate,
            stateAfterAdoption,
            region,
            stackName,
            stateBackend,
            bound.mergedParameters,
            bound.conditions,
            cfnFallback,
            printingSecrets,
            undefined,
            unresolved,
            trust,
            new Map(),
            producerLookup,
            consumerAccount,
            { inherited: earlier?.inheritedSecretTokens ?? inheritedSecretTokens, child: tokens },
            crossStackPreview,
            undefined,
            asEarlier,
            previewedSsm,
            // An untrimmed deploy hands a nested stack no Number: the child keeps today's text.
            asEarlier ? bound.numberText : numberText,
            noEchoHeld,
            bound.givenTexts
          )
        );
        return {
          parameters: passed,
          parentUnresolvedParameters: unresolved,
          inheritedSecretTokens: tokens,
          ...(recordedRowProvenance && { inheritedReferenceProvenance: recordedRowProvenance }),
        };
      });
    const childEarlier = stackDiff.earlier && (await childPassFor(stackDiff.earlier, true));
    const childUntrimmed = stackDiff.untrimmed && {
      parameters: (await childPassFor(stackDiff.untrimmed)).parameters,
    };
    const childInputs = await stackDiff.passedInputs?.(resource.Properties?.['Parameters']);
    // Unpruned: a condition this diff settles as false may hold on deploy.
    const rowsBesideMayWriteSsm = templatesMayWriteSsm(() => [
      template,
      ...nestedTemplatesUnder(nestedTemplates, logicalId),
    ]);
    const childRuns = childRowRunsEngine(changes.get(logicalId));
    const preceding = childRuns
      ? precedingLogicalIds(effectiveTemplate, logicalId)
      : new Set<string>();
    const writtenBefore = (writes: ReadonlyMap<string, SsmWrites>): SsmWrites[] =>
      [...writes].filter(([id]) => preceding.has(id)).map(([, write]) => write);
    const ownSsmWrites =
      childRuns && preceding.size > 0
        ? await stackDiff.ssmWrites(movedNestedOutputs)
        : new Map<string, SsmWrites>();
    const precedingStacks = [...preceding].map((id) => `${stackName}~${id}`);
    const childPreview = crossStackPreview?.seenAfter(precedingStacks);
    const movedByParent = childMovedParameters.size > 0 && {
      parentMovedParameters: childMovedParameters,
      settledParentParameter: inOuterCutScope((name: string) =>
        stackDiff.settledValue(passedParameter(resource, name))
      ),
    };
    const buildChild = (): Promise<DiffTreeNode> =>
      buildDiffTree({
        stackName: childStackName,
        displayName: childStackName,
        region,
        template: childTemplate,
        nestedTemplates: grandchildTemplates,
        recursive: true,
        stateBackend,
        diffCalculator,
        parameters: childParameters,
        parentUnresolvedParameters: childUnresolvedParameters,
        ...movedByParent,
        parentSecretParameters: childParametersReading(resource, stackDiff.readsSecret),
        onMovedOutputs: (names) => movedNestedOutputs.set(logicalId, names),
        parentRow: {
          changedParameters: changedChildParameters(changes.get(logicalId)),
          record: stateAfterAdoption.resources[logicalId],
          recordedAttributes: stateAfterAdoption.resources[logicalId]?.attributes,
        },
        mayWriteSsm: (path) => mayWriteSsm?.(path) === true || rowsBesideMayWriteSsm(path),
        ...(canonicalizeProperties && { canonicalizeProperties }),
        ...(ccRouteUnavailableReason && { ccRouteUnavailableReason }),
        ...(assetRedirect && { assetRedirect }),
        ...(cfnFallback !== undefined && { cfnFallback }),
        ...(updatePolicy === true && { updatePolicy }),
        ...(createRouteOf && { createRouteOf }),
        ...(preflight && {
          preflight: childPreflight(preflight, effectiveTemplate, logicalId, settledConditions),
        }),
        ...(childRuns && {
          ssmWritesBefore: mergeSsmWrites([
            ssmWritesBefore,
            ...writtenBefore(ownSsmWrites).map((writes) => withoutSsmRemovals(writes)),
            ...writtenBefore(nestedSsmWrites),
          ]),
          onSsmWrites: (writes: SsmWrites) => nestedSsmWrites.set(logicalId, writes),
        }),
        ...(producerLookup && { producerLookup }),
        ...(consumerAccount && { consumerAccount }),
        ...(childPreview && { crossStackPreview: childPreview }),
        ...(previewOrphanAdoption && { previewOrphanAdoption }),
        ...(attributeHealerFor && { attributeHealerFor }),
        ...(liveDbInstanceZoneReaderFor && { liveDbInstanceZoneReaderFor }),
        ...(readUnsettledSuspects && { readUnsettledSuspects }),
        ancestorTemplatePaths: childAncestorTemplatePaths,
        isNestedChild: true,
        ssmNameHeal:
          ssmNameHeal !== 'pending' && childRowRunsEngine(changes.get(logicalId))
            ? 'apply'
            : 'pending',
        parentHasSecretReference: secretBearingAbove,
        inheritedSecrets: printingSecrets,
        ...(hasMaskableValues(childDerivedNames) && { inheritedDerivedNames: childDerivedNames }),
        ...(childNoEchoParameters.size > 0 && {
          inheritedNoEchoParameters: childNoEchoParameters,
        }),
        ...(childNoEchoParametersAnyVerdict.size > 0 && {
          inheritedNoEchoParametersAnyVerdict: childNoEchoParametersAnyVerdict,
        }),
        ...(refusalRecovery && { refusalRecovery }),
        ...(childReferenceProvenance && { inheritedReferenceProvenance: childReferenceProvenance }),
        ...(childEarlier && { earlier: childEarlier }),
        ...(childUntrimmed && { untrimmed: childUntrimmed }),
        inheritedInputs: childInputs,
        ...(childSecretTokens.size > 0 && { inheritedSecretTokens: childSecretTokens }),
        stackTags: stackDiff.childStackTags?.get(logicalId) ?? childStackTags(stackTags, {}),
        ...(childMixedSecretParameters.size > 0 && {
          inheritedMixedSecretParameters: childMixedSecretParameters,
        }),
        ...(childMixedSecretTagKeys.size > 0 && {
          inheritedMixedSecretTagKeys: childMixedSecretTagKeys,
        }),
      });
    const childNode = await withCutParameters(
      cutParametersFedBy(resource.Properties?.['Parameters'], Object.keys(childParameters)),
      () =>
        hasMaskableValues(childDerivedNames)
          ? withPrintingSecrets(childDerivedNames, buildChild)
          : buildChild()
    );
    childNodes.set(logicalId, childNode);
    if (childNode.settledOutput) stackDiff.noteNestedOutputs(logicalId, childNode.settledOutput);
  }
  for (const logicalId of templateChildIds) node.children.push(childNodes.get(logicalId)!);
  settleOutputRows(node, movedNestedOutputs);
  onMovedOutputs?.(
    stackDiff.movedOutputs(movedNestedOutputs, parentRow ?? { changedParameters: new Set() })
  );

  // This raw-row walk catches cycles through condition-false rows; keep it after the loop so the
  // per-row check reports first.
  if (!isNestedChild) {
    const defect = findNestedTemplateTreeDefect(nestedTemplates);
    if (defect) throw new Error(renderNestedTemplateTreeDefect(defect, stackName, 'diff'));
  }

  for (const [logicalId, resource] of Object.entries(state.resources ?? {})) {
    if (resource.resourceType !== NESTED_STACK_RESOURCE_TYPE) continue;
    if (templateChildIds.has(logicalId)) continue;
    const deleted = await buildDeletedSubtree(
      `${stackName}~${logicalId}`,
      region,
      stateBackend,
      diffCalculator,
      secretBearingAbove,
      printingSecrets,
      refusalRecovery,
      diffPrintingSecrets([nodeDerivedNames, nodeStateNames]),
      nodeRuns && !(resource.deletionPolicy ?? '').startsWith('Retain')
        ? {
            ...(crossStackPreview && { crossStackPreview }),
            onSsmWrites: (writes) => nestedSsmWrites.set(`${logicalId}~`, writes),
          }
        : undefined
    );
    if (deletedRowRecordTainted(resource, crossStackPreview)) maskDeletedSubtree(deleted);
    node.children.push(deleted);
  }
  if (onSsmWrites) {
    const own = await stackDiff.ssmWrites(movedNestedOutputs);
    onSsmWrites(mergeSsmWrites([...nestedSsmWrites.values(), ...own.values()]));
  }

  return node;
}

/** A nested stack is previewed after each one the deploy finishes before it. */
function producersFirst(
  rows: ReadonlyArray<[string, TemplateResource]>,
  template: CloudFormationTemplate
): Array<[string, TemplateResource]> {
  return orderProducersFirst(rows, ([logicalId]) => {
    const preceding = precedingLogicalIds(template, logicalId);
    return rows.filter(([id]) => preceding.has(id));
  });
}

async function buildDeletedSubtree(
  stackName: string,
  region: string,
  stateBackend: S3StateBackend,
  diffCalculator: DiffCalculator,
  parentHasSecretReference: boolean,
  inheritedSecrets: RecordedSecretValues,
  refusalRecovery: LockRecoveryContext | undefined,
  inheritedDerivedNames: RecordedSecretValues,
  removals:
    | { crossStackPreview?: CrossStackPreview; onSsmWrites: (writes: SsmWrites) => void }
    | undefined
): Promise<DiffTreeNode> {
  const { state, unreadable, unreadableContainers } = await loadStateOrEmpty(
    stackName,
    region,
    stateBackend,
    refusalRecovery
  );
  const derivedNames = diffPrintingSecrets([
    inheritedDerivedNames,
    stateDerivedNames(state.resources ?? {}),
  ]);
  const { changes, securityDiff, outputChanges, constructPath, checkChanges, ssmWrites } =
    await computeStackDiff(state, EMPTY_TEMPLATE, region, stackName, stateBackend, diffCalculator, {
      inheritSecretBearingTemplate: parentHasSecretReference,
      inheritedSecrets,
      ...(hasMaskableValues(derivedNames) && { inheritedDerivedNames: derivedNames }),
      ...(refusalRecovery && { refusalRecovery }),
      ...(removals?.crossStackPreview && {
        crossStackPreview: removals.crossStackPreview,
        recordCrossStackPreview: true,
      }),
    });
  const removed = removals ? [...(await ssmWrites(new Map())).values()] : [];
  const node: DiffTreeNode = {
    stackName,
    displayName: stackName,
    region,
    changes,
    securityDiff,
    constructPath,
    checkChanges,
    ccApiRoutes: new Map(),
    adoptedOrphans: [],
    blocking: [],
    unreadable,
    unreadableContainers,
    unreadableOrphans: [],
    outputChanges,
    destructiveChanges: [
      ...findDestructiveChanges(stackName, changes.values(), state.resources),
      ...pendingOldCopyDeletes(stackName, state),
    ],
    children: [],
  };
  for (const [logicalId, resource] of Object.entries(state.resources ?? {})) {
    if (resource.resourceType !== NESTED_STACK_RESOURCE_TYPE) continue;
    node.children.push(
      await buildDeletedSubtree(
        `${stackName}~${logicalId}`,
        region,
        stateBackend,
        diffCalculator,
        parentHasSecretReference,
        inheritedSecrets,
        refusalRecovery,
        derivedNames,
        removals && !(resource.deletionPolicy ?? '').startsWith('Retain')
          ? { ...removals, onSsmWrites: (writes) => removed.push(writes) }
          : undefined
      )
    );
  }
  removals?.onSsmWrites(mergeSsmWrites(removed));
  return node;
}

function stateDerivedNames(resources: Record<string, ResourceState>): RecordedSecretValues {
  return secretNamedRecordNeedles(resources, undefined);
}
