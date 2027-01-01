import { conditionSectionRefusal } from '../../../deployment/intrinsic-resolver/condition-section-refusals.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { getLogger } from '../../../utils/logger.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { LockManager } from '../../../state/lock-manager.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import type {
  IntrinsicFunctionResolver,
  ResolverContext,
} from '../../../deployment/intrinsic-function-resolver.js';
import {
  maskSecretsInError,
  carryLogOnlyValues,
  carriesInheritedRedaction,
  maskSecretsInText,
  MIN_NEEDLE_LENGTH,
  inheritNestedStackParameterAssociations,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import { noEchoParameterNamesOf } from '../../../deployment/deploy-engine/noecho.js';
import { producerRegionsFromState } from '../../../deployment/rollback-executor.js';
import { displayIdent, displayStackName, safeMsg } from '../../../utils/display-safe.js';
import type { StackState } from '../../../types/state.js';
import type { TemplateOutput, TemplateResource } from '../../../types/resource.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import {
  noEchoParameterValueSeed,
  collectDeclaredOutputNames,
  secretSafeKeyDisplay,
} from '../../../deployment/outputs-export-alias.js';
import {
  STATE_RESOURCES_MALFORMED,
  hasReadableOutputs,
  hasReadableResources,
  malformedOutputsRefusalMessage,
  hasReadableOrphans,
  malformedOrphansRefusalMessage,
  malformedOrphansWarning,
  malformedOutputsWarning,
  malformedResourcesWarning,
  malformedResourceEntriesWarning,
  malformedScrubResourceEntriesRefusalMessage,
  malformedStateRefusalMessage,
  malformedOrphanRecordsRefusalMessage,
  malformedOrphanRecordsWarning,
  repairMalformedOrphanRecordsForReadOnly,
  repairMalformedOrphansForReadOnly,
  unreadableOrphanRecords,
  unreadableResourceEntries,
  repairMalformedOutputsForReadOnly,
  repairMalformedResourceEntriesForReadOnly,
  repairMalformedResourcesForReadOnly,
} from '../../../state/malformed-resources-bag.js';
import { stateSecretNameNeedles } from '../../../deployment/secret-name-needles.js';
import { poisonRenderedSpellingsCollidingIn } from '../../../deployment/intrinsic-resolver/parameter-secrets.js';
import { ScrubRefusalError } from './errors.js';
import { SCRUBBED_STATE_OBJECT_DESCRIPTION, stateHistoryKeys } from './save-state.js';
import type { NestedChildScrubInput, NestedChildScrubTarget } from './nested.js';
import { allRecordedSecrets, type ConsumerRecord } from './outputs.js';
import { ScrubResolvers } from './cross-region.js';
import { memoizeCrossStackStateReads } from './cross-stack-refusals.js';
import type { CrossStackPrePassFindings } from './cross-stack-findings.js';
import { producerTemplatesOf } from './producer-expression.js';
import { makeCrossStackPrePass, bindDefaultedParametersOneByOne } from './cross-stack-pre-pass.js';
import { type ScrubStackResult, exportNameDisplayOver } from './stack-result.js';
import { scrubStackResolvePass } from './stack-resolve.js';
import { scrubStackRewritePass } from './stack-rewrite.js';
import { copiesOfParentRow } from './noecho.js';
import { stackIdTailOf } from '../../../state/stack-id-tail.js';
import { stackNameResolverFor, stateRecordReader } from '../../../state/nested-stack-name.js';
import { givenNumberTexts } from '../../../deployment/scalar-spelling.js';

export async function scrubStack(
  stack: StackInfo,
  region: string,
  stateBackend: S3StateBackend,
  lockManager: LockManager,
  opts: {
    dryRun: boolean;
    purgeHistory?: boolean | undefined;
    maskUnpositioned?: boolean | undefined;
    roleArn?: string | undefined;
    logger: ReturnType<typeof getLogger>;
    appStacks?: readonly StackInfo[] | undefined;
    nestedChild?: NestedChildScrubTarget | undefined;
    readConsumerRecords?: (() => Promise<ConsumerRecord[]>) | undefined;
    refusalRecovery?: LockRecoveryContext | undefined;
  }
): Promise<ScrubStackResult> {
  const { logger } = opts;
  const shownStack = displayStackName(stack.stackName);
  const nestedInput = opts.nestedChild?.input;
  const inheritedSecrets =
    nestedInput && carriesInheritedRedaction(nestedInput.inheritedSecrets)
      ? nestedInput.inheritedSecrets
      : undefined;
  const newBag = (): Map<string, string> => {
    const bag = new Map<string, string>();
    if (inheritedSecrets) inheritNestedStackParameterAssociations(bag, inheritedSecrets);
    return bag;
  };
  const refusal = opts.nestedChild?.refusal;
  if (refusal !== undefined) {
    const existing = await stateBackend.getState(stack.stackName, region);
    if (existing) throw new ScrubRefusalError(refusal, 'SCRUB_NESTED_CHILD_UNRESOLVABLE');
    logger.debug(safeMsg`No state for ${shownStack} (${displayIdent(region)}) — skipping`);
    return {
      recordsChanged: 0,
      secretsFound: 0,
      secretBearingKeys: 0,
      unverifiableReads: 0,
      unverifiableProducerRecords: 0,
      unverifiableLeaves: 0,
      unrepairedReadNames: 0,
      exportNameDisplay: (name) => secretSafeKeyDisplay(name, new Map()),
      resolveRecordedExpressions: (value) => value,
      holdsRecordedPlaintext: () => false,
      nestedChildren: [],
      noRecord: true,
    };
  }
  const acquired = !opts.dryRun;
  if (acquired) {
    await lockManager.acquireLockWithRetry(stack.stackName, region, undefined, 'scrub');
  }
  // Per-resource maps, so one resource's secret cannot rewrite another's coinciding literal.
  const perResourceSecrets = new Map<string, Map<string, string>>();
  const outputSecrets = newBag();
  /**
   * Keyed by the row's index in `orphans`, not logicalId: duplicate ids would overwrite each
   * other's needles.
   */
  const orphanSecrets = new Map<string, Map<string, string>>();
  const prePassFindings: CrossStackPrePassFindings = {
    unverifiable: [],
    damagedProducerRecords: [],
    performedReads: { imports: [], outputReads: [] },
  };
  // Never call on a refusal: a refused record's history may be the only copy of the evidence. Call
  // under the lock.
  const purgeExaminedHistory = async (
    migrationPending: boolean | undefined
  ): Promise<{ historyPurged?: true }> => {
    if (opts.dryRun || !opts.purgeHistory) return {};
    await stateBackend.purgeNoncurrentVersions(
      stateHistoryKeys(stateBackend, stack.stackName, region, migrationPending),
      { objectDescription: SCRUBBED_STATE_OBJECT_DESCRIPTION }
    );
    return { historyPurged: true };
  };
  try {
    const loaded = await stateBackend.getState(stack.stackName, region);
    if (!loaded) {
      logger.debug(`No state for ${shownStack} (${displayIdent(region)}) — skipping`);
      return {
        recordsChanged: 0,
        secretsFound: 0,
        secretBearingKeys: 0,
        unverifiableReads: 0,
        unverifiableProducerRecords: 0,
        unverifiableLeaves: 0,
        unrepairedReadNames: 0,
        exportNameDisplay: exportNameDisplayOver(outputSecrets),
        resolveRecordedExpressions: (value) => value,
        holdsRecordedPlaintext: () => false,
        nestedChildren: [],
        noRecord: true,
      };
    }
    const state = loaded.state;
    // A real run refuses: saving would replace the unreadable map with an empty one. --dry-run
    // cannot write, so it repairs and reports.
    let malformedResources: true | undefined;
    if (opts.dryRun) {
      if (repairMalformedResourcesForReadOnly(state)) {
        malformedResources = true;
        logger.warn(malformedResourcesWarning(stack.stackName, region, opts.refusalRecovery));
      }
    } else if (!hasReadableResources(state)) {
      // Not exit 1, which here means --fail found plaintext.
      throw new ScrubRefusalError(
        malformedStateRefusalMessage(stack.stackName, region, opts.refusalRecovery),
        STATE_RESOURCES_MALFORMED
      );
    }
    let malformedResourceRows: true | undefined;
    if (opts.dryRun) {
      const droppedRows = repairMalformedResourceEntriesForReadOnly(state);
      if (droppedRows.length > 0) {
        malformedResourceRows = true;
        logger.warn(
          malformedResourceEntriesWarning(
            stack.stackName,
            region,
            droppedRows,
            opts.refusalRecovery
          )
        );
      }
    } else {
      const unreadableRows = unreadableResourceEntries(state);
      if (unreadableRows.length > 0) {
        throw new ScrubRefusalError(
          malformedScrubResourceEntriesRefusalMessage(
            stack.stackName,
            region,
            unreadableRows,
            opts.refusalRecovery
          ),
          STATE_RESOURCES_MALFORMED
        );
      }
    }
    let malformedOutputs: true | undefined;
    if (opts.dryRun) {
      if (repairMalformedOutputsForReadOnly(state)) {
        malformedOutputs = true;
        logger.warn(malformedOutputsWarning(stack.stackName, region, opts.refusalRecovery));
      }
    } else if (!hasReadableOutputs(state)) {
      throw new ScrubRefusalError(
        malformedOutputsRefusalMessage(stack.stackName, region, opts.refusalRecovery),
        STATE_RESOURCES_MALFORMED
      );
    }

    let malformedOrphans: true | undefined;
    let malformedOrphanRows: true | undefined;
    if (opts.dryRun) {
      if (repairMalformedOrphansForReadOnly(state)) {
        malformedOrphans = true;
        logger.warn(malformedOrphansWarning(stack.stackName, region, opts.refusalRecovery));
      }
      const droppedRows = repairMalformedOrphanRecordsForReadOnly(state);
      if (droppedRows.length > 0) {
        malformedOrphanRows = true;
        logger.warn(
          malformedOrphanRecordsWarning(
            stack.stackName,
            region,
            droppedRows,
            true,
            opts.refusalRecovery
          )
        );
      }
    } else if (!hasReadableOrphans(state)) {
      throw new ScrubRefusalError(
        malformedOrphansRefusalMessage(stack.stackName, region, opts.refusalRecovery),
        STATE_RESOURCES_MALFORMED
      );
    } else {
      const unreadableRows = unreadableOrphanRecords(state);
      if (unreadableRows.length > 0) {
        throw new ScrubRefusalError(
          malformedOrphanRecordsRefusalMessage(
            stack.stackName,
            region,
            unreadableRows,
            opts.refusalRecovery
          ),
          STATE_RESOURCES_MALFORMED
        );
      }
    }

    const perResourceTemplateProps = new Map<string, Record<string, unknown>>();
    const perResourceResolvedProps = new Map<string, unknown>();
    const outputsTemplateSource: Record<string, unknown> = {};
    const resolvers = new ScrubResolvers(region);
    const resolver = resolvers.primary;
    const producerRegions = producerRegionsFromState(state);
    let parameters: Record<string, unknown> = {};
    let conditions: Record<string, boolean> = {};
    try {
      parameters = await resolver.resolveParameters(stack.template, nestedInput?.parameters, {
        asDeployed: true,
        ...(inheritedSecrets && { inheritedSecrets }),
      });
      // Must run before any resource resolves, as in the deploy, or scrub writes spellings the
      // next deploy diffs against.
      poisonRenderedSpellingsCollidingIn(stack.template, parameters, inheritedSecrets);
    } catch (err) {
      if (opts.nestedChild) {
        const reason = maskSecretsInText(
          describeAwsFailure(err).detail,
          inheritedSecrets ?? outputSecrets
        );
        throw new ScrubRefusalError(
          `Nested stack ${shownStack}: its Parameters could not be resolved against its own ` +
            `template (${reason}), so its secrets cannot be identified. Its record was NOT ` +
            `examined and may still hold plaintext.`,
          'SCRUB_NESTED_CHILD_UNRESOLVABLE'
        );
      }
      logger.debug(
        `Parameter resolution skipped for ${shownStack}: ${maskSecretsInText(describeAwsFailure(err).detail, outputSecrets)}`
      );
      parameters = await bindDefaultedParametersOneByOne(
        resolver,
        stack.template,
        shownStack,
        logger
      );
    }
    const resolverStateBackend = memoizeCrossStackStateReads(stateBackend);
    const resolvedStackName = stackNameResolverFor(
      stack.stackName,
      state,
      stateRecordReader(stateBackend, region)
    );
    // Print-only: masks a resource name built from a secret in resolver lines. Keep it out of each
    // resource's own bag, which positions what is persisted.
    const secretNameSink: RecordedSecretValues = new Map();
    const secretNameNeedles = stateSecretNameNeedles(state.resources);
    const numberTexts = givenNumberTexts(stack.template, parameters, nestedInput?.parameters, {
      names: new Set(nestedInput?.noEchoParameters ?? []),
      secrets: nestedInput?.inheritedSecrets,
    });
    // exportIndex is omitted on purpose: resolution would patch the index, even under --dry-run.
    const resolverContext = (recordedSecretValues?: RecordedSecretValues): ResolverContext => ({
      template: stack.template,
      resources: state.resources,
      secretNameNeedles,
      secretNameSink,
      ...(Object.keys(parameters).length > 0 && { parameters }),
      ...(nestedInput && { suppliedParameterTexts: nestedInput.parameters }),
      ...(numberTexts.size > 0 && { givenNumberTexts: numberTexts }),
      ...(Object.keys(conditions).length > 0 && { conditions }),
      stackName: stack.stackName,
      stackIdTail: () => stackIdTailOf(state, stack.stackName),
      resolvedStackName,
      stackIdOverride: () => state?.signalReceiverStackId,
      stateBackend: resolverStateBackend,
      ...(recordedSecretValues && { recordedSecretValues }),
      producerRegions,
      bestEffort: true,
      ...(inheritedSecrets && { inheritedSecrets }),
      ...(nestedInput && copiesOfParentRow(nestedInput.inheritedSecrets)),
    });
    const resolveCrossStackReads = makeCrossStackPrePass({
      stackName: stack.stackName,
      resolver,
      producerTemplates: producerTemplatesOf(opts.appStacks ?? []),
      findings: prePassFindings,
      logger,
    });
    // No cross-stack pre-pass over conditions: it needs `conditions` and could refuse the stack
    // over an untaken Fn::If branch.
    // Scrub reads what an earlier deploy recorded, so it evaluates a refused section as before.
    const sectionRefusal = conditionSectionRefusal(stack.template);
    if (sectionRefusal !== undefined) {
      logger.warn(
        safeMsg`Stack ${shownStack}: ${sectionRefusal.message} cdkd deploy refuses this template.`
      );
    }
    try {
      const conditionContext: ResolverContext = {
        ...resolverContext(outputSecrets),
        recordedImports: [],
        recordedOutputReads: [],
        evaluateRefusedConditionSection: true,
      };
      try {
        conditions = await resolver.evaluateConditions(conditionContext);
      } finally {
        for (const entry of conditionContext.recordedImports ?? []) {
          prePassFindings.performedReads.imports.push({ entry, canRefuse: false });
        }
        for (const entry of conditionContext.recordedOutputReads ?? []) {
          prePassFindings.performedReads.outputReads.push({ entry, canRefuse: false });
        }
      }
    } catch (err) {
      logger.debug(
        `Condition evaluation skipped for ${shownStack}: ${maskSecretsInText(describeAwsFailure(err).detail, outputSecrets)}`
      );
    }

    const templateResources = stack.template.Resources ?? {};
    const templateOutputs = stack.template.Outputs ?? {};
    const declaredOutputNames = collectDeclaredOutputNames(templateOutputs);
    const accountedOutputKeys = new Set<string>(declaredOutputNames);
    const ambiguousKeys = new Set<string>();
    const collisions: Array<[outputKey: string, exportName: string]> = [];
    const conditionalNameParameters = new Set(nestedInput?.noEchoConditionalParameters ?? []);
    const noEchoNameParameters = new Set([
      ...noEchoParameterNamesOf(stack.template),
      ...(nestedInput?.noEchoParameters ?? []).filter(
        (name) => !conditionalNameParameters.has(name)
      ),
    ]);
    const declaredAliasOf = new Map<string, string>();
    const noEchoNameSeed = noEchoParameterValueSeed(
      stack.template.Parameters,
      parameters,
      inheritedSecrets
    );
    const {
      unverifiableLeaves,
      emitAbandonedScanNotes,
      outputsSourceUntrusted,
      everyExportAliasReproduced,
      nestedRowParameters,
    } = await scrubStackResolvePass({
      stack,
      region,
      logger,
      newBag,
      perResourceSecrets,
      outputSecrets,
      orphanSecrets,
      state,
      perResourceTemplateProps,
      perResourceResolvedProps,
      outputsTemplateSource,
      resolvers,
      resolver,
      producerRegions,
      conditions,
      resolverContext,
      resolveCrossStackReads,
      templateResources,
      templateOutputs,
      declaredOutputNames,
      accountedOutputKeys,
      ambiguousKeys,
      collisions,
      noEchoNameParameters,
      declaredAliasOf,
      noEchoNameSeed,
    });

    return await scrubStackRewritePass({
      stack,
      region,
      stateBackend,
      opts,
      logger,
      shownStack,
      nestedInput,
      perResourceSecrets,
      outputSecrets,
      orphanSecrets,
      prePassFindings,
      unverifiableLeaves,
      emitAbandonedScanNotes,
      purgeExaminedHistory,
      loaded,
      state,
      malformedResources,
      malformedResourceRows,
      malformedOutputs,
      malformedOrphans,
      malformedOrphanRows,
      perResourceTemplateProps,
      perResourceResolvedProps,
      outputsTemplateSource,
      conditions,
      templateResources,
      accountedOutputKeys,
      collisions,
      outputsSourceUntrusted,
      everyExportAliasReproduced,
      declaredAliasOf,
      nestedRowParameters,
    });
  } catch (err) {
    // Masking boundary for escaping errors: callers print the whole cause chain and cannot mask
    // it.
    const boundaryNeedles = allRecordedSecrets(outputSecrets, perResourceSecrets, orphanSecrets);
    for (const [value, expression] of inheritedSecrets ?? []) {
      if (value.length >= MIN_NEEDLE_LENGTH && !boundaryNeedles.has(value)) {
        boundaryNeedles.set(value, expression);
      }
    }
    if (inheritedSecrets) carryLogOnlyValues(inheritedSecrets, boundaryNeedles);
    throw maskSecretsInError(err, boundaryNeedles);
  } finally {
    if (acquired) {
      await lockManager.releaseLock(stack.stackName, region).catch((err) => {
        logger.warn(`Failed to release lock for ${shownStack}: ${describeAwsFailure(err).detail}`);
      });
    }
  }
}

export interface ScrubStackResolveInput {
  stack: StackInfo;
  region: string;
  logger: ReturnType<typeof getLogger>;
  newBag: () => Map<string, string>;
  perResourceSecrets: Map<string, Map<string, string>>;
  outputSecrets: Map<string, string>;
  orphanSecrets: Map<string, Map<string, string>>;
  state: StackState;
  perResourceTemplateProps: Map<string, Record<string, unknown>>;
  perResourceResolvedProps: Map<string, unknown>;
  outputsTemplateSource: Record<string, unknown>;
  resolvers: ScrubResolvers;
  resolver: IntrinsicFunctionResolver;
  producerRegions: string[];
  conditions: Record<string, boolean>;
  resolverContext: (recordedSecretValues?: RecordedSecretValues) => ResolverContext;
  resolveCrossStackReads: ReturnType<typeof makeCrossStackPrePass>;
  templateResources: Record<string, TemplateResource>;
  templateOutputs: Record<string, TemplateOutput>;
  declaredOutputNames: Set<string>;
  accountedOutputKeys: Set<string>;
  ambiguousKeys: Set<string>;
  collisions: Array<[outputKey: string, exportName: string]>;
  noEchoNameParameters: Set<string>;
  declaredAliasOf: Map<string, string>;
  noEchoNameSeed: RecordedSecretValues;
}

export interface ScrubStackResolveOutput {
  unverifiableLeaves: number;
  emitAbandonedScanNotes: () => void;
  outputsSourceUntrusted: boolean;
  everyExportAliasReproduced: boolean;
  nestedRowParameters: Map<string, { value: unknown; complete: boolean }>;
}

export interface ScrubStackRewriteInput {
  stack: StackInfo;
  region: string;
  stateBackend: S3StateBackend;
  opts: Parameters<typeof scrubStack>[4];
  logger: ReturnType<typeof getLogger>;
  shownStack: string;
  nestedInput: NestedChildScrubInput | undefined;
  perResourceSecrets: Map<string, Map<string, string>>;
  outputSecrets: Map<string, string>;
  orphanSecrets: Map<string, Map<string, string>>;
  prePassFindings: CrossStackPrePassFindings;
  unverifiableLeaves: number;
  emitAbandonedScanNotes: () => void;
  purgeExaminedHistory: (
    migrationPending: boolean | undefined
  ) => Promise<{ historyPurged?: true }>;
  loaded: NonNullable<Awaited<ReturnType<S3StateBackend['getState']>>>;
  state: StackState;
  malformedResources: true | undefined;
  malformedResourceRows: true | undefined;
  malformedOutputs: true | undefined;
  malformedOrphans: true | undefined;
  malformedOrphanRows: true | undefined;
  perResourceTemplateProps: Map<string, Record<string, unknown>>;
  perResourceResolvedProps: Map<string, unknown>;
  outputsTemplateSource: Record<string, unknown>;
  conditions: Record<string, boolean>;
  templateResources: Record<string, TemplateResource>;
  accountedOutputKeys: Set<string>;
  collisions: Array<[outputKey: string, exportName: string]>;
  outputsSourceUntrusted: boolean;
  everyExportAliasReproduced: boolean;
  declaredAliasOf: Map<string, string>;
  nestedRowParameters: Map<string, { value: unknown; complete: boolean }>;
}
