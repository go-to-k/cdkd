import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import { usedAssetLedgerOf } from '../../../assets/used-assets.js';
import { replaceResourcesForStack } from './replace-resource-checks.js';
import { bold, cyan, gray, green, red, yellow } from '../../../utils/colors.js';
import { CdkdError, DeployCancelledError } from '../../../utils/error-handler.js';
import {
  validateRecreateTargets,
  renderRecreateTargetsErrors,
  probeAndRevalidateStateful,
} from '../../../deployment/recreate-targets.js';
import { findReplacedReadersOfRecreateTargets } from '../../../deployment/recreate-target-readers.js';
import { promptRecreateConfirm } from '../recreate-confirm-prompt.js';
import {
  refuseMalformedResourceEntriesForDeploy,
  refuseMalformedResourcesForDeploy,
} from '../../../state/malformed-resources-bag.js';
import { toOutputValueString } from '../outputs-file.js';
import { findDownstreamConsumers } from '../recreate-downstream-consumers.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { DeploymentRunResult } from '../../../types/deployment-events.js';
import { startRunRecorder, recordRunOutcome, recordRunFailed } from '../deployment-events-run.js';
import { LockManager } from '../../../state/lock-manager.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import { registerAllProviders } from '../../../provisioning/register-providers.js';
import { withNestedStackContext } from '../../../provisioning/nested-stack-context.js';
import { DeployEngine, type DeployEngineOptions } from '../../../deployment/deploy-engine.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { AwsClients } from '../../../utils/aws-clients.js';
import { resolveCaptureObservedState, resolveUpdatePolicy } from '../../config-loader.js';
import { createPrefixMigrationGate } from '../prefix-migration-check.js';
import {
  composeDestructivePlanHooks,
  composeStateLoadedGates,
  crossPrefixEngineOptions,
} from '../cross-prefix-gate.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../types/state.js';
import { splitUpdatePartial } from './helpers.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import type { ProviderClasses } from '../../../provisioning/register-providers.js';
import type { ProducerLookup } from '../../../deployment/intrinsic-resolver/cdk-cross-account-ref.js';
import type {
  DeploymentApprover,
  RequireApprovalLevel,
} from '../../../deployment/deploy-engine/options.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import type { CrossPrefixGuard } from '../../../state/stack-registry.js';
import type { AssetRedirectMap } from '../../../assets/asset-redirect.js';
import type { DagBuilder } from '../../../analyzer/dag-builder.js';
import type { DiffCalculator } from '../../../analyzer/diff-calculator.js';
import type { ExportIndexStore } from '../../../state/export-index-store.js';
import type { StackOutputsByStack } from '../outputs-file.js';
import type { DeployCommandOptions } from './types.js';
import type { InRunConsumers } from '../../../deployment/in-run-consumers.js';
import { type ConsumerCleanupHold, runHeldProducerCleanup } from './consumer-cleanup-hold.js';

export interface DeployStackContext {
  providerClasses: ProviderClasses;
  logger: ConsoleLogger;
  options: DeployCommandOptions;
  baseRegion: string;
  stateConfig: { bucket: string; prefix: string };
  stateBucket: string;
  skipPrefix: boolean;
  refusalRecovery: LockRecoveryContext;
  crossPrefixGuard: CrossPrefixGuard;
  preflightStateBackend: S3StateBackend;
  stackRedirects: Map<StackInfo, AssetRedirectMap>;
  producerLookup: ProducerLookup;
  approveDeployment: DeploymentApprover | undefined;
  requireApproval: RequireApprovalLevel;
  allowChange: DeployEngineOptions['allowChange'];
  dagBuilder: DagBuilder;
  diffCalculator: DiffCalculator;
  exportIndexStore: ExportIndexStore;
  accountId: string;
  outputsFile: string | undefined;
  stackTagsOverride: Readonly<Record<string, string>> | undefined;
  stackOutputs: StackOutputsByStack;
  addUnaddressed: (stackUnaddressed: number, crossPrefixKept: number) => void;
  addCancelledStack: () => void;
  inRunStacks: ReadonlySet<string>;
  inRunConsumers: (stack: StackInfo) => InRunConsumers;
  consumerHold?: ConsumerCleanupHold<StackInfo>;
}

export async function deployStackInScope(
  ctx: DeployStackContext,
  stackInfo: StackInfo,
  stackRegion: string,
  stackAwsClients: AwsClients
): Promise<void> {
  const {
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
    dagBuilder,
    diffCalculator,
    exportIndexStore,
    accountId,
    outputsFile,
    stackOutputs,
    addUnaddressed,
    addCancelledStack,
  } = ctx;
  const stateS3Client = new AwsClients({
    region: baseRegion,
    ...(options.profile && { profile: options.profile }),
  });
  const stackStateBackend = new S3StateBackend(stateS3Client.s3, stateConfig, {
    region: baseRegion,
    ...(options.profile && { profile: options.profile }),
  });
  // Release purge is deferred so it overlaps the events flush instead of adding a round trip to
  // every deploy.
  const stackLockManager = new LockManager(stateS3Client.s3, stateConfig, {
    deferReleasePurge: true,
  });
  const stackProviderRegistry = new ProviderRegistry();
  registerAllProviders(stackProviderRegistry, providerClasses);
  stackProviderRegistry.setCustomResourceResponseBucket(stateBucket);
  if (options.allowUnsupportedTypes?.length) {
    stackProviderRegistry.allowUnsupportedTypes(options.allowUnsupportedTypes);
  }
  // Merge both, never either-or: Commander puts `--prefer-sdk-route` and its deprecated alias on
  // two different properties.
  const preferSdkRoute = [
    ...(options.preferSdkRoute ?? []),
    ...(options.allowUnsupportedProperties ?? []),
  ];
  if (preferSdkRoute.length) {
    stackProviderRegistry.allowUnsupportedProperties(preferSdkRoute);
  }

  const eventRecorder = startRunRecorder({
    backend: stackStateBackend,
    stackName: stackInfo.stackName,
    region: stackRegion,
    command: 'deploy',
    dryRun: options.dryRun,
  });
  let runResult: DeploymentRunResult = 'SUCCEEDED';
  const consumerCleanupQueue = ctx.consumerHold?.queueFor(stackInfo);
  let nestedStackLeftBehind = false;

  try {
    const migrationGate = createPrefixMigrationGate({
      stackName: stackInfo.stackName,
      skipPrefix,
      yes: options.yes,
    });
    const crossPrefix = crossPrefixEngineOptions({
      stackName: stackInfo.stackName,
      region: stackRegion,
      bucket: stateBucket,
      recovery: refusalRecovery,
      guard: crossPrefixGuard,
      backend: preflightStateBackend,
    });

    const replaceResources = replaceResourcesForStack(
      options.replaceResource,
      stackInfo.stackName,
      stackInfo.template
    );
    // The ids must travel with the stack name: options spread into nested child engines, where
    // logical ids can collide.
    let recreateTargets: DeployEngineOptions['recreateTargets'];
    if (options.recreateViaCcApi?.length || options.recreateViaSdkProvider?.length) {
      const stateForRecreateCheck = await stackStateBackend.getState(
        stackInfo.stackName,
        stackRegion
      );
      // Refuse malformed state here too, resource bag first: target validation reads rows before
      // the engine's own load check.
      if (stateForRecreateCheck) {
        refuseMalformedResourcesForDeploy(
          stateForRecreateCheck.state,
          stackInfo.stackName,
          stackRegion,
          refusalRecovery
        );
        refuseMalformedResourceEntriesForDeploy(
          stateForRecreateCheck.state,
          stackInfo.stackName,
          stackRegion,
          refusalRecovery
        );
      }
      const syncValidation = validateRecreateTargets({
        template: stackInfo.template,
        state: stateForRecreateCheck?.state ?? {
          version: STATE_SCHEMA_VERSION_CURRENT,
          stackName: stackInfo.stackName,
          region: stackRegion,
          resources: {},
          outputs: {},
          lastModified: Date.now(),
        },
        recreateViaCcApi: options.recreateViaCcApi ?? [],
        recreateViaSdkProvider: options.recreateViaSdkProvider ?? [],
        allowUnsupportedProperties: new Set([
          ...(options.preferSdkRoute ?? []),
          ...(options.allowUnsupportedProperties ?? []),
        ]),
        forceStatefulRecreation: options.forceStatefulRecreation ?? false,
        // Not `hasProvider`: it is true for Cloud Control-only types too; only 'sdk' means a
        // dedicated SDK provider exists.
        hasSdkProvider: (rt) => stackProviderRegistry.getProviderType(rt) === 'sdk',
        ccRouteUnavailableReason: (rt) => stackProviderRegistry.ccRouteUnavailableReason(rt),
      });
      const validation = await probeAndRevalidateStateful({
        validation: syncValidation,
        clients: {
          s3: stackAwsClients.s3,
          cloudWatchLogs: stackAwsClients.cloudWatchLogs,
          expectedRegion: stateForRecreateCheck?.state.region,
          // A diverged body region makes the region compare pass by construction; the probe must
          // not read not-found as "empty".
          ...(stateForRecreateCheck?.divergentBodyRegion !== undefined && {
            expectedRegionDiverged: true,
          }),
        },
        forceStatefulRecreation: options.forceStatefulRecreation ?? false,
      });
      const errorBlock = renderRecreateTargetsErrors(validation);
      if (errorBlock) {
        throw new CdkdError(errorBlock, 'RECREATE_TARGETS_INVALID');
      }
      recreateTargets = {
        stackName: stackInfo.stackName,
        viaCcApi: new Set(
          validation.targets.filter((t) => t.direction === 'to-cc-api').map((t) => t.logicalId)
        ),
        viaSdkProvider: new Set(
          validation.targets.filter((t) => t.direction === 'to-sdk').map((t) => t.logicalId)
        ),
      };
      if (recreateTargets.viaCcApi.size > 0 || recreateTargets.viaSdkProvider.size > 0) {
        const replacedReaders = await findReplacedReadersOfRecreateTargets({
          template: stackInfo.template,
          state: stateForRecreateCheck?.state ?? {
            version: STATE_SCHEMA_VERSION_CURRENT,
            stackName: stackInfo.stackName,
            region: stackRegion,
            resources: {},
            outputs: {},
            lastModified: Date.now(),
          },
          targetIds: validation.targets.map((t) => t.logicalId),
        });

        const downstreamConsumers = await findDownstreamConsumers({
          producerStack: stackInfo.stackName,
          producerRegion: stackRegion,
          stateBackend: stackStateBackend,
          baseRegion,
        });

        const proceed = await promptRecreateConfirm({
          stackName: stackInfo.stackName,
          targets: validation.targets,
          yes: options.yes ?? false,
          forceStatefulRecreation: options.forceStatefulRecreation ?? false,
          downstreamConsumers,
          replacedReaders,
        });
        if (!proceed) {
          return;
        }
      }
    }

    const assetRedirect = stackRedirects.get(stackInfo);
    const usedAssets = usedAssetLedgerOf(stackInfo);
    const updatePolicy = resolveUpdatePolicy(options.updatePolicy);

    const stackTags = ctx.stackTagsOverride ?? stackInfo.tags;
    const deployEngineOptions: DeployEngineOptions = {
      concurrency: options.concurrency,
      dryRun: options.dryRun,
      noRollback: !options.rollback,
      ...(options.roleArn && { roleArn: options.roleArn }),
      refusalRecovery,
      ...(assetRedirect && { assetRedirect }),
      ...(usedAssets && { usedAssets }),
      ...(eventRecorder && { eventRecorder }),
      onCurrentStateLoaded: composeStateLoadedGates(
        crossPrefix.firstDeployGate,
        migrationGate?.stateLoaded
      ),
      ...(crossPrefix.onFirstDeployLeftNoRecord && {
        onFirstDeployLeftNoRecord: crossPrefix.onFirstDeployLeftNoRecord,
      }),
      onDestructivePlan: composeDestructivePlanHooks(crossPrefix.onDestructivePlan, migrationGate),
      crossPrefixHolder: crossPrefix.crossPrefixHolder,
      ...(options.pinCcApi?.length && {
        pinCcApi: { stackName: stackInfo.stackName, logicalIds: new Set(options.pinCcApi) },
      }),
      ...(recreateTargets &&
        (recreateTargets.viaCcApi.size > 0 || recreateTargets.viaSdkProvider.size > 0) && {
          recreateTargets,
        }),
      ...(options.replace && { replace: true }),
      ...(replaceResources && { replaceResources }),
      ...(options.forceStatefulRecreation && { forceStatefulRecreation: true }),
      ...(options.skipFinalSnapshot && { skipFinalSnapshot: true }),
      finalSnapshotClients: stackAwsClients,
      ...(options.strictGetatt && { strictGetAtt: true }),
      ...(options.cfnFallback === false && { cfnFallback: false }),
      producerLookup,
      ...(stackInfo.account && { consumerAccount: stackInfo.account }),
      captureObservedState: resolveCaptureObservedState(options.captureObservedState),
      ...(updatePolicy !== undefined && { updatePolicy }),
      ...(options.resourceWarnAfter?.globalMs !== undefined && {
        resourceWarnAfterMs: options.resourceWarnAfter.globalMs,
      }),
      ...(options.resourceTimeout?.globalMs !== undefined && {
        resourceTimeoutMs: options.resourceTimeout.globalMs,
      }),
      ...(options.resourceWarnAfter?.perTypeMs && {
        resourceWarnAfterByType: options.resourceWarnAfter.perTypeMs,
      }),
      ...(options.resourceTimeout?.perTypeMs && {
        resourceTimeoutByType: options.resourceTimeout.perTypeMs,
      }),
      ...(approveDeployment && { requireApproval, approveDeployment }),
      ...(approveDeployment && ctx.allowChange && { allowChange: ctx.allowChange }),
      ...(stackInfo.terminationProtection === true && { terminationProtection: true }),
      ...(stackTags !== undefined && { stackTags }),
      inRunStacks: ctx.inRunStacks,
      inRunConsumers: ctx.inRunConsumers(stackInfo),
      ...(consumerCleanupQueue !== undefined && { consumerCleanupQueue }),
      onNestedStackLeftBehind: () => {
        nestedStackLeftBehind = true;
      },
    };

    const stackDeployEngine = new DeployEngine(
      stackStateBackend,
      stackLockManager,
      dagBuilder,
      diffCalculator,
      stackProviderRegistry,
      deployEngineOptions,
      stackRegion,
      exportIndexStore
    );

    const deployed = await withNestedStackContext(
      {
        stateBackend: stackStateBackend,
        lockManager: stackLockManager,
        providerRegistry: stackProviderRegistry,
        parentStackName: stackInfo.stackName,
        parentRegion: stackRegion,
        accountId,
        awsClients: stackAwsClients,
        stateBucket,
        exportIndexStore,
        // Null-prototype even when absent: on `{}`, a row named `toString` or `valueOf` reads an
        // inherited member.
        nestedTemplates: stackInfo.nestedTemplates ?? nullPrototypeRecord<string>(),
        dagBuilder,
        diffCalculator,
        options: deployEngineOptions,
        destroyOptions: {
          statePrefix: options.statePrefix,
          ...(options.profile && { profile: options.profile }),
        },
        ...(assetRedirect && { assetRedirect }),
      },
      () => stackDeployEngine.deploy(stackInfo.stackName, stackInfo.template)
    );
    // Settle this stack first so producers holding cleanup for it may delete, then run its own
    // held cleanup before the summary that counts what it left.
    ctx.consumerHold?.settle(stackInfo, !nestedStackLeftBehind);
    let deployResult = deployed;
    if (ctx.consumerHold !== undefined && (consumerCleanupQueue?.size ?? 0) > 0) {
      const held = await runHeldProducerCleanup(
        ctx.consumerHold,
        consumerCleanupQueue!,
        stackInfo,
        logger,
        options.concurrency
      );
      deployResult = {
        ...deployed,
        updated: Math.max(0, deployed.updated - held.updatedToPartial),
        updatePartial: deployed.updatePartial + held.updatePartial,
        nestedUpdatePartial: (deployed.nestedUpdatePartial ?? 0) + held.nestedUpdatePartial,
        deleted: deployed.deleted + held.deleted,
        deleteSkipped: deployed.deleteSkipped + held.deleteSkipped,
      };
    }

    logger.info(`\n${bold('Deployment Summary:')}`);
    logger.info(`  Stack: ${bold(cyan(deployResult.stackName))}`);
    logger.info(
      `  Created: ${deployResult.created > 0 ? green(deployResult.created) : gray(deployResult.created)}`
    );
    // `updated` includes this stack's own partials (matches RUN_FINISHED); nested descendants'
    // partials are not its rows.
    const { ownUpdatePartial, nestedUpdatePartial } = splitUpdatePartial(deployResult);
    const updatedTotal = deployResult.updated + ownUpdatePartial;
    logger.info(`  Updated: ${updatedTotal > 0 ? yellow(updatedTotal) : gray(updatedTotal)}`);
    logger.info(
      `  Deleted: ${deployResult.deleted > 0 ? red(deployResult.deleted) : gray(deployResult.deleted)}`
    );
    if (deployResult.deleteSkipped > 0) {
      logger.info(`  Skipped (not deleted): ${yellow(deployResult.deleteSkipped)}`);
    }
    const crossPrefixKept = deployResult.crossPrefixKept ?? 0;
    if (crossPrefixKept > 0) {
      logger.info(
        `  Kept (replacement refused: another state prefix records the stack, or the check could not run): ${yellow(crossPrefixKept)}`
      );
    }
    if (ownUpdatePartial > 0) {
      logger.info(safeMsg`    of which left an orphaned predecessor: ${yellow(ownUpdatePartial)}`);
    }
    if (nestedUpdatePartial > 0) {
      logger.info(
        safeMsg`  Left an orphaned predecessor in a nested stack: ${yellow(nestedUpdatePartial)}`
      );
    }
    const stackUnaddressed =
      deployResult.deleteSkipped + deployResult.updatePartial + crossPrefixKept;
    // Keep the dryRun guard: a dry run changes nothing and must never exit 2.
    if (!options.dryRun) {
      addUnaddressed(stackUnaddressed, crossPrefixKept);
    }
    logger.info(`  Unchanged: ${gray(deployResult.unchanged)}`);
    logger.info(`  Duration: ${cyan((deployResult.durationMs / 1000).toFixed(2) + 's')}`);

    if (deployResult.attributeFallbackCount > 0) {
      logger.warn(
        `${deployResult.attributeFallbackCount} attribute resolution(s) fell back to the ` +
          `physical ID (potentially wrong values); re-run with --strict-getatt to fail on these`
      );
    }

    if (deployResult.outputs && Object.keys(deployResult.outputs).length > 0) {
      logger.info('\nOutputs:');
      for (const [key, value] of Object.entries(deployResult.outputs)) {
        logger.info(`  ${deployResult.stackName}.${key} = ${String(value)}`);
      }
    }
    if (
      outputsFile !== undefined &&
      deployResult.outputs &&
      Object.keys(deployResult.outputs).length > 0
    ) {
      stackOutputs[stackInfo.stackName] = Object.fromEntries(
        Object.entries(deployResult.outputs ?? {}).map(([key, value]) => [
          key,
          toOutputValueString(value),
        ])
      );
    }

    if (options.dryRun) {
      logger.info(`\n${green('✓')} ${bold('Dry run completed')} - no actual changes made`);
    } else if (stackUnaddressed > 0) {
      // Printed even under --allow-unaddressed: that flag suppresses the exit code, not the finding.
      logger.warn(
        `\n⚠ ${bold(
          `Stack ${deployResult.stackName} deployed, but ${stackUnaddressed} ` +
            `resource(s) were left unaddressed`
        )} — they may still exist in AWS. ` +
          (options.allowUnaddressed
            ? `Exiting 0 because --allow-unaddressed was passed.`
            : `This counts toward a non-zero exit (2 unless something else fails; ` +
              `pass --allow-unaddressed to exit 0).`)
      );
    } else {
      logger.info(`\n${green('✓')} ${bold('Deployment completed successfully')}`);
    }

    // A run with unaddressed resources exits 2, so record FAILED; `recordRunFailed` carries no
    // counts.
    if (!options.dryRun && stackUnaddressed > 0) runResult = 'FAILED';
    recordRunOutcome(
      eventRecorder,
      stackInfo.stackName,
      runResult,
      {
        created: deployResult.created,
        updated: updatedTotal,
        deleted: deployResult.deleted,
        ...(stackUnaddressed > 0 && { skipped: stackUnaddressed }),
      },
      deployResult.durationMs
    );
  } catch (deployError) {
    if (deployError instanceof DeployCancelledError) {
      addCancelledStack();
      // A user-declined stack is recorded as SUCCEEDED on purpose: the event result has no value
      // for cancellation.
      return;
    }
    runResult = 'FAILED';
    recordRunFailed(eventRecorder, stackInfo.stackName, deployError);
    throw deployError;
  } finally {
    consumerCleanupQueue?.abandon('failed');
    await Promise.all([
      eventRecorder?.finalize(runResult),
      stackLockManager.settleDeferredPurges(),
    ]);
    stackAwsClients.destroy();
    stateS3Client.destroy();
  }
}
