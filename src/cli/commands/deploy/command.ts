import { parseContextOptions, validateResourceTimeouts, applyWaitFlagEnv } from '../../options.js';
import { inRunStackKey } from '../../../deployment/export-change-guard.js';
import { getLogger } from '../../../utils/logger.js';
import { PhaseClock, renderPhaseTimings, timePhase } from '../../../utils/phase-timings.js';
import { forwardSigtermToSigint } from '../../../utils/interrupt-signals.js';
import { bold, cyan, gray } from '../../../utils/colors.js';
import { DeployCancelledError, PartialFailureError } from '../../../utils/error-handler.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import {
  refuseMalformedNestedTemplateTrees,
  refuseRemoteNestedStackRows,
} from '../nested-template-preflight.js';
import { createApprovalPrompter, resolveRequireApproval } from '../require-approval.js';
import { resolveAllowChange } from '../allow-change.js';
import {
  resolveOutputsFile,
  writeStackOutputsFile,
  type StackOutputsByStack,
} from '../outputs-file.js';
import {
  Synthesizer,
  synthesisStatusMessage,
  type SynthesisOptions,
} from '../../../synthesis/synthesizer.js';
import { refuseFailedLookups } from '../../../synthesis/failed-lookups.js';
import { processStackMessages } from '../../../synthesis/stack-messages.js';
import { AssetPublisher } from '../../../assets/asset-publisher.js';
import { AssetModeResolver, type AssetStorageRead } from '../../../assets/asset-storage.js';
import type { AssetRedirectMap } from '../../../assets/asset-redirect.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { DagBuilder } from '../../../analyzer/dag-builder.js';
import { DiffCalculator } from '../../../analyzer/diff-calculator.js';
import { inferCrossStackDepsByStack } from '../../../analyzer/cross-stack-deps.js';
import {
  type RoleArnReference,
  producerLookupOver,
  refuseUnreadableCdkCrossAccountRefs,
} from '../../../deployment/intrinsic-resolver/cdk-cross-account-ref.js';
import { loadProviderClasses } from '../../../provisioning/register-providers.js';
import { setResolvedResourceTimeouts } from '../../../provisioning/resource-timeout-registry.js';
import { WorkGraph } from '../../../deployment/work-graph.js';
import { setAwsClients, AwsClients, runWithStackAwsClients } from '../../../utils/aws-clients.js';
import { applyRoleArnIfSet } from '../../../utils/role-arn.js';
import {
  exportInferredRegionForSdk,
  foldRegionOption,
  namedCliRegion,
  rawCliRegion,
  regionNeedsReconciliation,
  resolveEffectiveRegion,
  stackRegionResolver,
} from '../../region-options.js';
import { runStackBuffered } from '../../../utils/stack-context.js';
import { ConsumerCleanupHold } from './consumer-cleanup-hold.js';
import { withSkipPrefix } from '../../../provisioning/resource-name.js';
import {
  resolveApp,
  resolveAutoAssetStorage,
  resolveSkipPrefix,
  resolveUpdatePolicy,
  resolveUseCdkBootstrapAssets,
  warnDeprecatedNoPrefixCliFlag,
} from '../../config-loader.js';
import {
  matchStacks,
  describeStack,
  partitionTopLevel,
  renderAllLeftOutStageStacks,
  renderStacksNoLongerSelected,
  stacksNoLongerSelected,
  renderAllNoTopLevelStacks,
  renderNoStackMatch,
  refuseStackNameRegionCollisions,
} from '../../stack-matcher.js';
import { deployStackRegion } from '../cross-prefix-gate.js';
import { printNoEchoMacKeyNotices } from './noecho-mac-key-notice.js';
import { CrossPrefixGuard } from '../../../state/stack-registry.js';
import type { DeployCommandOptions } from './types.js';
import { refuseInvalidStackTags, resolveStackTagsOverride } from '../../options/stack-tags.js';
import { prepareStateInfra, fetchCallerIdentity } from './prep.js';
import { addStacksToWorkGraph, dryRunPredictsAutoCreatedStorage } from './work-graph.js';
import {
  AppStackRecords,
  savedStackRefs,
  withAppStackRecords,
} from '../../../deployment/app-stack-records.js';
import { deployStackInScope, type DeployStackContext } from './stack-deploy.js';
import { checkPinCcApiOptions } from './pin-cc-api-checks.js';
import { checkReplaceResourceOptions } from './replace-resource-checks.js';
import { planRecreateTargets } from './recreate-plan.js';
import { checkRecreateTargetOptions } from './recreate-target-checks.js';
import { selectDeployStacks } from './cfn-managed-dependencies.js';
import { dependenciesInPool, deployRunConsumers, importedFromInRun } from './dependency-closure.js';
import { startReadAhead } from './read-ahead.js';
import { warnDeprecatedReplacementFlags } from '../../deprecated-replacement-flags.js';
import { confirmAutoAssetStorageCreate, createDeploySigintHandler } from './helpers.js';
import { writeStdout } from '../../../utils/terminal-write.js';

export async function deployCommand(
  stacks: string[],
  options: DeployCommandOptions
): Promise<void> {
  const runClock = new PhaseClock('run', { fromProcessStart: true });
  runClock.lap('node startup + module load');
  // Load first so provider construction stays synchronous once the stack client scope is set.
  const providerClasses = await loadProviderClasses();
  runClock.lap('provider load');
  const logger = getLogger();

  if (options.verbose) {
    logger.setLevel('debug');
    process.env['CDKD_NO_LIVE'] = '1';
  }

  warnDeprecatedReplacementFlags(options);
  validateResourceTimeouts(options);
  setResolvedResourceTimeouts(options.resourceTimeout, options.resourceWarnAfter);

  // Must precede applyRoleArnIfSet, which calls STS: flag conflicts are rejected before any AWS
  // call.
  applyWaitFlagEnv(options);

  const requireApproval = resolveRequireApproval(options.requireApproval);
  const allowChange = resolveAllowChange(options.allowChange);
  const approveDeployment =
    requireApproval !== 'never' && !options.dryRun
      ? createApprovalPrompter({ yes: options.yes ?? false })
      : undefined;
  const resolvedOutputsFile = resolveOutputsFile(options.outputsFile);
  const outputsFile = options.dryRun ? undefined : resolvedOutputsFile;
  const stackTagsOverride = resolveStackTagsOverride(options.tags, (line) => logger.warn(line));

  // Fold --region before any AWS call (S3/STS reject uppercase); capture the raw spelling first
  // for the marker probe.
  const rawNamedRegion = rawCliRegion(options.region);
  foldRegionOption(options);

  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  warnDeprecatedNoPrefixCliFlag();
  const skipPrefix = resolveSkipPrefix({
    prefixUserSuppliedNames: options.prefixUserSuppliedNames,
  });
  if (skipPrefix) {
    logger.debug(
      'Skipping stack-name prefix on user-supplied physical names (default since v0.94.0)'
    );
  } else {
    logger.debug(
      'Keeping legacy stack-name prefix on user-supplied physical names ' +
        '(--prefix-user-supplied-names / CDKD_PREFIX_USER_SUPPLIED_NAMES / ' +
        'cdk.json context.cdkd.prefixUserSuppliedNames)'
    );
  }

  const app = resolveApp(options.app);
  if (!app) {
    throw new Error(
      'No app command specified. Use --app, set CDKD_APP env var, or add "app" to cdk.json'
    );
  }
  options.app = app;

  const effectiveRegion = await resolveEffectiveRegion(options);
  exportInferredRegionForSdk(effectiveRegion);
  const region = effectiveRegion.region;

  logger.debug('Starting deployment...');
  logger.debug('Options:', options);

  if (options.region) {
    process.env['AWS_REGION'] = options.region;
    process.env['AWS_DEFAULT_REGION'] = options.region;
  }
  // Pass the region explicitly: the SDK chain never reads AWS_DEFAULT_REGION.
  const awsClients = new AwsClients({
    region: effectiveRegion.region,
    ...(options.profile && { profile: options.profile }),
  });
  setAwsClients(awsClients);

  const statePrepPromise = prepareStateInfra({
    options,
    region,
    effectiveRegion,
    awsClients,
    logger,
  });

  const callerIdentityPromise = fetchCallerIdentity(region);
  callerIdentityPromise.catch(() => undefined);

  let deployInterrupted = false;
  const topLevelSigintHandler = createDeploySigintHandler({
    onFirst: () => {
      deployInterrupted = true;
    },
  });
  process.on('SIGINT', topLevelSigintHandler);
  process.on('SIGHUP', topLevelSigintHandler.hangup);
  const unforwardSigterm = forwardSigtermToSigint();

  // The preflight backend may replace its S3 client, which awsClients.destroy() does not reach.
  let preflightBackendForCleanup: S3StateBackend | undefined;
  try {
    logger.info(cyan(synthesisStatusMessage(app, 'Synthesizing CDK app...')));
    const synthesizer = new Synthesizer();
    const context = parseContextOptions(options.context);
    const synthOptions: SynthesisOptions = {
      app: options.app,
      output: options.output,
      ...(options.region && { region: options.region }),
      ...(options.profile && { profile: options.profile }),
      ...(Object.keys(context).length > 0 && { context }),
      ...(options.lookups !== undefined && { lookups: options.lookups }),
      ...(options.profile && { macroExpandS3ClientOpts: { profile: options.profile } }),
      deferMacroExpansion: true,
      failedLookupsCheckedByCaller: true,
    };
    runClock.lap('config, region, credentials');
    const [result, statePrep] = await Promise.all([
      timePhase('run', 'synth (beside the state bucket prep)', () =>
        synthesizer.synthesize(synthOptions)
      ),
      timePhase('run', 'state bucket prep (beside synth)', () => statePrepPromise),
    ]);
    runClock.lap('synth + state bucket prep');
    const { stateBucket, preflightStateBackend, exportIndexStore } = statePrep;
    preflightBackendForCleanup = preflightStateBackend;
    synthOptions.stateBucket = stateBucket;
    const refusalRecovery: LockRecoveryContext = {
      profile: options.profile,
      stateBucket,
      statePrefix: options.statePrefix,
    };

    const { stacks: allStacks } = result;

    logger.debug(`Found ${allStacks.length} stack(s) in assembly`);

    const stackPatterns = stacks.length > 0 ? stacks : options.stack ? [options.stack] : [];
    let targetStacks;
    let allLeftOutStageStacks: typeof allStacks = [];

    if (allStacks.length === 0) {
      throw new Error(renderNoStackMatch(stackPatterns, allStacks));
    }

    if (options.all) {
      const { topLevel, inStages } = partitionTopLevel(allStacks);
      if (topLevel.length === 0) throw new Error(renderAllNoTopLevelStacks(inStages));
      allLeftOutStageStacks = inStages;
      targetStacks = topLevel;
    } else if (stackPatterns.length > 0) {
      targetStacks = matchStacks(allStacks, stackPatterns, { dedupe: 'identity' });
    } else if (allStacks.length === 1) {
      targetStacks = allStacks;
    } else {
      throw new Error(
        `Multiple stacks found: ${allStacks.map(describeStack).join(', ')}. ` +
          `Specify stack name(s) or use --all (top-level stacks; '**' for every stack)`
      );
    }

    if (targetStacks.length === 0) {
      const gone = stacksNoLongerSelected(allStacks, stackPatterns, new Set());
      throw new Error(
        renderNoStackMatch(stackPatterns, allStacks) +
          (gone.stacks.length > 0
            ? `\n${renderStacksNoLongerSelected(gone.patterns, gone.stacks)}`
            : '')
      );
    }

    const roleArnReferences: RoleArnReference[] = [];
    // Keyed by stack object: two Stages can share stack names.
    const inferredCrossStackDeps = inferCrossStackDepsByStack(allStacks, {
      onRoleArnReference: (consumer, args) => roleArnReferences.push({ consumer, args }),
    });
    const producerLookup = producerLookupOver(allStacks);
    const regionForStack = stackRegionResolver({
      effective: effectiveRegion,
      probe: preflightStateBackend,
      logger,
      siblings: allStacks.filter((s) => !s.region).map((s) => s.stackName),
    });
    const storageReads = new Map<string, AssetStorageRead>();
    const leftOutStacks = new Set<(typeof allStacks)[number]>();
    const requestedStacks = new Set(targetStacks);
    if (!options.exclusively) {
      const { stacks: deployStacks, leftToCloudFormation } = await selectDeployStacks({
        selected: targetStacks,
        allStacks,
        stateBackend: preflightStateBackend,
        regionFor: regionForStack,
        cfnFallback: options.cfnFallback !== false,
        profile: options.profile,
        logger,
        whileAsking: (stacks) =>
          startReadAhead({
            stacks,
            regionFor: regionForStack,
            stateBackend: preflightStateBackend,
            rawNamedRegion,
            accountId: async () => (await callerIdentityPromise).Account!,
            profile: options.profile,
            readAssetStorage: !resolveUseCdkBootstrapAssets(options.useCdkBootstrapAssets),
            storageReads,
          }),
      });
      targetStacks.splice(0, targetStacks.length, ...deployStacks);
      for (const stack of leftToCloudFormation) leftOutStacks.add(stack);
    }
    const selectedNames = new Set(targetStacks.map((s) => s.stackName));
    const selectedSet = new Set(targetStacks);
    const sameNamedAppStacks = allStacks.filter(
      (s) => selectedSet.has(s) || (selectedNames.has(s.stackName) && s.region !== undefined)
    );
    refuseStackNameRegionCollisions(sameNamedAppStacks, (s) => s.region, selectedSet);
    const deployedStacks = new Set(targetStacks);
    const deployedNames = new Set(targetStacks.map((s) => s.stackName));
    const leftOut = allLeftOutStageStacks.filter((s) => !deployedStacks.has(s));
    if (leftOut.length > 0) logger.warn(renderAllLeftOutStageStacks(leftOut));
    if (!options.all && stackPatterns.length > 0) {
      const gone = stacksNoLongerSelected(allStacks, stackPatterns, deployedNames);
      if (gone.stacks.length > 0) {
        logger.warn(renderStacksNoLongerSelected(gone.patterns, gone.stacks));
      }
    }

    processStackMessages(targetStacks, logger, {
      strict: options.strict === true,
      ignoreErrors: options.ignoreErrors === true,
    });
    refuseFailedLookups([], allStacks, result.failedLookups);

    refuseMalformedNestedTemplateTrees(targetStacks);
    refuseInvalidStackTags(targetStacks, stackTagsOverride);

    if (roleArnReferences.length > 0) {
      const stackByName = new Map(allStacks.map((s) => [s.stackName, s]));
      refuseUnreadableCdkCrossAccountRefs(
        roleArnReferences,
        new Set(targetStacks.map((s) => s.stackName)),
        (name) => ({
          // Named region only: an inferred one may not be where the producer is held (us-east-1).
          region:
            stackByName.get(name)?.region ??
            (regionNeedsReconciliation(effectiveRegion)
              ? undefined
              : namedCliRegion(options.region)),
          account: stackByName.get(name)?.account,
        }),
        producerLookup
      );
    }

    const baseRegion = region;
    // Resolve each stack's region once so assets and resources never go to different regions.
    const stackRegions = new Map(
      await Promise.all(
        targetStacks.map(async (s) => [s, await regionForStack(s.stackName, s.region)] as const)
      )
    );
    refuseStackNameRegionCollisions(
      sameNamedAppStacks,
      (s) => stackRegions.get(s) ?? s.region,
      selectedSet
    );
    const crossPrefixGuard = new CrossPrefixGuard(preflightStateBackend, {
      readOnly: options.dryRun === true,
    });

    runClock.lap('stack selection, stack regions');
    await synthesizer.expandMacrosForStacks(targetStacks, synthOptions);
    runClock.lap('macro expansion');
    // Must run after macro expansion: HostedRotation's nested-stack row only exists once expanded.
    refuseRemoteNestedStackRows(targetStacks, (message) => logger.info(message));

    checkPinCcApiOptions(options, targetStacks, logger);
    checkReplaceResourceOptions(options, targetStacks);
    checkRecreateTargetOptions(options, targetStacks, (stack) => requestedStacks.has(stack));

    const accountId = (await callerIdentityPromise).Account!;
    runClock.lap('caller identity');

    const assetPublisher = new AssetPublisher();
    const useCdkBootstrapAssets = resolveUseCdkBootstrapAssets(options.useCdkBootstrapAssets);
    const autoAssetStorage = resolveAutoAssetStorage(options.autoAssetStorage);
    const confirmAutoAssetStorage = (assetRegion: string): Promise<boolean> =>
      confirmAutoAssetStorageCreate({ assetRegion, accountId, yes: options.yes === true });
    const assetModeResolver = new AssetModeResolver(preflightStateBackend, accountId, {
      ...(options.profile && { profile: options.profile }),
      ...(useCdkBootstrapAssets && { useCdkBootstrapAssets: true }),
      storageReads,
      // Never under --skip-assets: assets would be redirected to new empty storage with nothing
      // publishing them.
      ...(autoAssetStorage &&
        !options.dryRun &&
        !options.skipAssets && {
          autoCreate: { confirm: confirmAutoAssetStorage },
        }),
    });
    const stateConfig = {
      bucket: stateBucket,
      prefix: options.statePrefix,
    };
    const dagBuilder = new DagBuilder({
      relaxCdkVpcDefensiveDeps: !!options.aggressiveVpcParallel,
      ...(resolveUpdatePolicy(options.updatePolicy) === true && { updatePolicyReferences: true }),
    });
    const diffCalculator = new DiffCalculator();

    const workGraph = new WorkGraph();
    const sharedNames = new Set(
      targetStacks.map((s) => s.stackName).filter((name, i, names) => names.indexOf(name) !== i)
    );
    const graphKey = (s: (typeof targetStacks)[number]): string =>
      sharedNames.has(s.stackName)
        ? `${s.stackName}@${stackRegions.get(s) ?? deployStackRegion(s, baseRegion)}`
        : s.stackName;
    const stackRedirects = new Map<(typeof targetStacks)[number], AssetRedirectMap>();

    const regionOf = (s: (typeof targetStacks)[number]): string =>
      stackRegions.get(s) ?? deployStackRegion(s, baseRegion);
    const inRunConsumers = deployRunConsumers({
      targetStacks,
      allStacks,
      inferred: inferredCrossStackDeps,
      leftOut: leftOutStacks,
      keyOf: (s) => inRunStackKey(s.stackName, regionOf(s)),
    });
    const recreateTargets = await planRecreateTargets({
      targetStacks,
      regionOf,
      labelOf: graphKey,
      options,
      providerClasses,
      stateBackend: preflightStateBackend,
      stateBucket,
      baseRegion,
      skipPrefix,
      refusalRecovery,
      inRunConsumers,
    });
    if (recreateTargets === undefined) {
      if (outputsFile !== undefined) {
        writeStackOutputsFile(outputsFile, {}, { deployFailed: false });
      }
      return;
    }

    await addStacksToWorkGraph({
      targetStacks,
      graphKey,
      stackRegions,
      baseRegion,
      assetModeResolver,
      rawNamedRegion,
      logger,
      accountId,
      stackRedirects,
      options,
      assetPublisher,
      workGraph,
      dependencyStacks: (stack, inferred, pool) =>
        dependenciesInPool(stack, inferred, pool, allStacks, leftOutStacks),
      inferredCrossStackDeps,
      dryRunPredictsAutoCreatedStorage: dryRunPredictsAutoCreatedStorage({
        dryRun: options.dryRun,
        autoAssetStorage,
        skipAssets: options.skipAssets,
        useCdkBootstrapAssets,
      }),
    });

    const summary = workGraph.summary();
    logger.debug(`Work graph: ${summary['asset-publish']} asset(s), ${summary['stack']} stack(s)`);

    const bufferStackOutput = targetStacks.length > 1;

    let totalUnaddressed = 0;
    let totalCrossPrefixKept = 0;
    let cancelledStacks = 0;
    const stackOutputs: StackOutputsByStack = {};

    const consumerHold = options.dryRun
      ? undefined
      : ConsumerCleanupHold.build(targetStacks, (s) =>
          importedFromInRun(s, inferredCrossStackDeps, (from) =>
            dependenciesInPool(from, inferredCrossStackDeps, targetStacks, allStacks, leftOutStacks)
          )
        );
    const heldStacks: Promise<StackRunOutcome>[] = [];
    const flushStackRun = (outcome: StackRunOutcome): void => {
      if (outcome.lines.length > 0) {
        writeStdout(outcome.lines.join('\n') + '\n');
      }
      if (!outcome.ok) throw outcome.error;
    };

    const runStack = async (stackInfo: (typeof targetStacks)[0]): Promise<void> => {
      return withSkipPrefix(skipPrefix, () => runStackInner(stackInfo));
    };

    const runStackInner = async (stackInfo: (typeof targetStacks)[0]): Promise<void> => {
      if (deployInterrupted) {
        throw new DeployCancelledError(
          `Deploy interrupted before stack '${stackInfo.stackName}' started — not starting it.`
        );
      }
      const stackRegion = stackRegions.get(stackInfo) ?? deployStackRegion(stackInfo, baseRegion);

      logger.info(
        `\n${cyan('Deploying stack:')} ${bold(cyan(stackInfo.stackName))}${stackRegion !== baseRegion ? gray(` (region: ${stackRegion})`) : ''}`
      );

      // Use a stack AWS scope, not setAwsClients/AWS_REGION: concurrent stacks would overwrite
      // those globals.
      const stackAwsClients = new AwsClients({
        region: stackRegion,
        ...(options.profile && { profile: options.profile }),
      });
      return withAppStackRecords(appStackRecords, () =>
        runWithStackAwsClients(stackAwsClients, () =>
          deployStackInScope(stackDeployContext, stackInfo, stackRegion, stackAwsClients)
        )
      );
    };

    const appStackRecords = new AppStackRecords(async () => {
      const ours = allStacks.filter((s) => s.account === undefined || s.account === accountId);
      return savedStackRefs(
        await preflightStateBackend.listStacks(),
        new Set(ours.map((s) => s.stackName))
      );
    }, preflightStateBackend);

    const stackDeployContext: DeployStackContext = {
      appStackRecords,
      providerClasses,
      logger,
      options,
      baseRegion,
      stateConfig,
      stateBucket,
      skipPrefix,
      refusalRecovery,
      crossPrefixGuard,
      preflightStateBackend,
      stackRedirects,
      producerLookup,
      approveDeployment,
      requireApproval,
      allowChange,
      dagBuilder,
      diffCalculator,
      exportIndexStore,
      accountId,
      outputsFile,
      stackTagsOverride,
      stackOutputs,
      addUnaddressed: (stackUnaddressed, crossPrefixKept) => {
        totalUnaddressed += stackUnaddressed;
        totalCrossPrefixKept += crossPrefixKept;
      },
      addCancelledStack: () => {
        cancelledStacks++;
      },
      inRunStacks: new Set(
        targetStacks.map((s) =>
          inRunStackKey(s.stackName, stackRegions.get(s) ?? deployStackRegion(s, baseRegion))
        )
      ),
      inRunConsumers,
      recreateTargets,
      ...(consumerHold !== undefined && { consumerHold }),
    };

    runClock.lap('work graph build, recreate checks');
    let workGraphCompleted = false;
    let heldFailure: unknown;
    try {
      await workGraph.execute(
        {
          'asset-build': options.imageBuildConcurrency,
          'asset-publish': options.assetPublishConcurrency,
          stack: options.stackConcurrency,
        },
        async (node) => {
          if (node.type === 'asset-build' || node.type === 'asset-publish') {
            await timePhase('run', node.type, () => assetPublisher.executeNode(node), node.id);
          } else {
            const { stack: stackInfo } = node.data as { stack: (typeof targetStacks)[0] };

            if (!bufferStackOutput) {
              await runStack(stackInfo);
              return;
            }

            const run = runStackBuffered(() => runStack(stackInfo)).then((outcome) => {
              consumerHold?.settle(stackInfo, false);
              return outcome;
            });
            if (
              consumerHold?.hasConsumers(stackInfo) === true &&
              (await Promise.race([
                run.then(() => false),
                consumerHold.released(stackInfo).then(() => true),
              ]))
            ) {
              heldStacks.push(run);
              return;
            }
            flushStackRun(await run);
          }
        }
      );
      workGraphCompleted = true;
    } finally {
      consumerHold?.settleRest();
      for (const held of heldStacks) {
        try {
          flushStackRun(await held);
        } catch (error) {
          workGraphCompleted = false;
          heldFailure ??= error;
        }
      }
      if (outputsFile !== undefined) {
        writeStackOutputsFile(outputsFile, stackOutputs, { deployFailed: !workGraphCompleted });
      }
    }
    if (heldFailure !== undefined) throw heldFailure;
    if (workGraphCompleted && !options.dryRun) {
      await printNoEchoMacKeyNotices({
        regions: new Set(
          targetStacks
            .filter((s) => s.account === undefined || s.account === accountId)
            .map((s) => stackRegions.get(s) ?? deployStackRegion(s, baseRegion))
        ),
        assetMode: (region) => assetModeResolver.resolved(region),
        bucket: stateBucket,
        prefix: options.statePrefix,
        stateBackend: preflightStateBackend,
        profile: options.profile,
        logger,
      });
    }

    if (totalUnaddressed > 0 && !options.allowUnaddressed) {
      throw new PartialFailureError(
        `Deploy left ${totalUnaddressed} resource(s) unaddressed, so they may still exist in ` +
          `AWS. The two cases differ in what happens next: a DELETE the provider could not ` +
          `issue KEEPS its state record, so the next 'cdkd deploy' re-attempts it, while a ` +
          `replacement's surviving predecessor is NOT tracked and will never be retried — ` +
          `delete it by hand. ` +
          (totalCrossPrefixKept > 0
            ? `A replacement kept because another state prefix records the stack, or the ` +
              `check could not run, keeps its old resource and applies no new value — ` +
              `resolve the pair, or let the check run, and re-deploy. `
            : '') +
          `The per-stack summaries above give the breakdown, and each ` +
          `resource's own warning names its cause and remedy. ` +
          (cancelledStacks > 0
            ? `Note ${cancelledStacks} stack(s) were also cancelled and never deployed, so the ` +
              `template is not fully applied beyond the resources named above. `
            : '') +
          `Pass --allow-unaddressed to exit 0 instead.`
      );
    }
  } finally {
    runClock.lap('assets + stacks, summary');
    unforwardSigterm();
    process.removeListener('SIGINT', topLevelSigintHandler);
    process.removeListener('SIGHUP', topLevelSigintHandler.hangup);
    awsClients.destroy();
    preflightBackendForCleanup?.destroyClient();
    for (const line of renderPhaseTimings()) logger.info(line);
  }
}

type StackRunOutcome = Awaited<ReturnType<typeof runStackBuffered<void>>>;
