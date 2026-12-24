import { CdkdError } from '../../../utils/error-handler/base-errors.js';
import { refuseUnsettledKeyHoldsOf } from '../../../deployment/unsettled-key-holds.js';
import { resolveStackTagsOverride } from '../../options/stack-tags.js';
import { parseContextOptions } from '../../options.js';
import { getLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { applyRoleArnIfSet } from '../../../utils/role-arn.js';
import {
  exportInferredRegionForSdk,
  foldRegionOption,
  legacyStateBucketFallbackRegion,
  reconcileExportIndexRegion,
  resolveEffectiveRegion,
  stackRegionResolver,
  withOtherIndexRemoval,
} from '../../region-options.js';
import { Synthesizer, synthesisStatusMessage } from '../../../synthesis/synthesizer.js';
import { refuseFailedLookups } from '../../../synthesis/failed-lookups.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { LockManager } from '../../../state/lock-manager.js';
import { ExportIndexStore } from '../../../state/export-index-store.js';
import {
  buildLockContentionMessage,
  type LockRecoveryContext,
} from '../../../state/lock-contention-message.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../provisioning/register-providers.js';
import { setAwsClients, AwsClients } from '../../../utils/aws-clients.js';
import { ensureAwsEmulatorStateBucket } from '../emulator-auto-bootstrap.js';
import { TemplateParser } from '../../../analyzer/template-parser.js';
import {
  resolveApp,
  resolveStateBucketWithDefault,
  resolveUseCdkBootstrapAssets,
} from '../../config-loader.js';
import {
  createAssetRedirectResolver,
  createLazyAssetModeContext,
  rewriteTemplateAssetReferences,
} from '../../../assets/asset-redirect.js';
import { createLegacyAssetParameterBinder } from '../../../assets/legacy-synthesizer-assets.js';
import { CdkToolkitBucketMissingError } from '../../../assets/cdk-toolkit-bucket.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  getCloudFormationResourceTree,
  tryGetCloudFormationResourceMap,
  type CfnStackResourceTree,
} from '../retire-cfn-stack.js';
import {
  cdkdRemedy,
  commandHole,
  plainOrDescribed,
  proseQuoted,
  quotedOrDescribed,
} from '../../../utils/pasteable-command.js';
import { withPasteableAwsProfile } from '../../../utils/pasteable-aws-profile.js';
import { describeStack, renderNoStackMatch } from '../../stack-matcher.js';
import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import {
  refuseMalformedOutputs,
  refuseMalformedOrphanRecords,
  refuseMalformedOrphans,
  refuseMalformedResourceEntriesForImport,
  refuseMalformedState,
} from '../../../state/malformed-resources-bag.js';
import { validateNestedStackShape } from './nested.js';
import {
  collectImportableResources,
  formatCfnOverrideMergeDetail,
  mergeCfnDerivedOverrides,
  parseResourceOverrides,
  stackShown,
} from './overrides.js';
import { runLockedImport } from './locked-import.js';
import { clearMigratedStackIds, registerMigratedStackIds } from './migrated-stack-ids.js';
import type { ImportOptions } from './types.js';

export async function importCommand(
  stackArg: string | undefined,
  options: ImportOptions
): Promise<void> {
  const providerClasses = await loadProviderClasses();
  const logger = getLogger();
  if (options.verbose) {
    logger.setLevel('debug');
    process.env['CDKD_NO_LIVE'] = '1';
  }

  foldRegionOption(options);
  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  const effectiveRegion = await resolveEffectiveRegion(options);
  exportInferredRegionForSdk(effectiveRegion);
  const region = effectiveRegion.region;

  if (options.region) {
    process.env['AWS_REGION'] = options.region;
    process.env['AWS_DEFAULT_REGION'] = options.region;
  }
  // Pass the region explicitly: the SDK's own chain never reads AWS_DEFAULT_REGION.
  const awsClients = new AwsClients({
    region: effectiveRegion.region,
    ...(options.profile && { profile: options.profile }),
  });
  setAwsClients(awsClients);

  let targetClients: AwsClients | undefined;
  try {
    // Must run after setAwsClients, so bucket resolution uses that bag rather than a region-less
    // default.
    if (!options.dryRun) {
      await ensureAwsEmulatorStateBucket({
        cliBucket: options.stateBucket,
        region,
        s3: awsClients.s3,
        sts: awsClients.sts,
      });
    }
    const stateBucket = await resolveStateBucketWithDefault(
      options.stateBucket,
      region,
      legacyStateBucketFallbackRegion(effectiveRegion)
    );
    const stateConfig = { bucket: stateBucket, prefix: options.statePrefix };
    const lockRecovery: LockRecoveryContext = {
      profile: options.profile,
      stateBucket,
      statePrefix: options.statePrefix,
    };
    const stateBackend = new S3StateBackend(awsClients.s3, stateConfig, {
      ...(options.region && { region: options.region }),
      ...(options.profile && { profile: options.profile }),
    });
    await stateBackend.verifyBucketExists();
    const lockManager = new LockManager(awsClients.s3, stateConfig);
    const newIndexStore = (indexRegion: string): ExportIndexStore =>
      new ExportIndexStore(
        awsClients.s3,
        stateBucket,
        options.statePrefix,
        indexRegion,
        stateBackend,
        { profile: options.profile }
      );
    const runIndexRegion = await reconcileExportIndexRegion({
      effective: effectiveRegion,
      probe: stateBackend,
      statePrefix: options.statePrefix,
      logger,
    });
    const exportIndexStore = withOtherIndexRemoval(newIndexStore(runIndexRegion), {
      effective: effectiveRegion,
      runIndexRegion,
      statePrefix: options.statePrefix,
      probe: stateBackend,
      createStore: newIndexStore,
      logger,
    });

    const appCmd = options.app || resolveApp();
    if (!appCmd) {
      throw new Error(
        '`cdkd state import` requires a CDK app: pass --app or set it in cdk.json. ' +
          'The template is read to find logical IDs, resource types, and dependencies.'
      );
    }
    const stackTagsOverride = resolveStackTagsOverride(options.tags, (line) => logger.warn(line));

    logger.info(synthesisStatusMessage(appCmd, 'Synthesizing CDK app to read template...'));
    const synthesizer = new Synthesizer();
    const context = parseContextOptions(options.context);
    const result = await synthesizer.synthesize({
      app: appCmd,
      output: options.output || 'cdk.out',
      ...(Object.keys(context).length > 0 && { context }),
      ...(options.lookups !== undefined && { lookups: options.lookups }),
      stateBucket,
      ...(options.profile && { macroExpandS3ClientOpts: { profile: options.profile } }),
      failedLookupsCheckedByCaller: true,
    });

    const stackPatterns = stackArg ? [stackArg] : [];
    if (result.stacks.length === 0) {
      throw new Error(renderNoStackMatch(stackPatterns, result.stacks));
    }
    let stackInfo;
    if (stackArg) {
      stackInfo = result.stacks.find((s) => s.stackName === stackArg || s.displayName === stackArg);
      if (!stackInfo) {
        const exactOnly = stackArg.includes('*')
          ? ". cdkd import matches a stack name exactly, so '*' is not a wildcard here"
          : '';
        throw new Error(renderNoStackMatch(stackPatterns, result.stacks) + exactOnly);
      }
    } else if (result.stacks.length === 1) {
      stackInfo = result.stacks[0]!;
    } else {
      throw new Error(
        `Multiple stacks found: ${result.stacks.map(describeStack).join(', ')}. ` +
          `Specify the stack name as a positional argument.`
      );
    }
    refuseFailedLookups([stackInfo], result.stacks, result.failedLookups);
    const targetRegion = await stackRegionResolver({
      effective: effectiveRegion,
      probe: stateBackend,
      logger,
      siblings: result.stacks.filter((s) => !s.region).map((s) => s.stackName),
    })(stackInfo.stackName, stackInfo.region);

    logger.info(`Target stack: ${stackInfo.stackName} (${targetRegion})`);

    // Providers capture clients at registration, so build the registry only after the clients
    // point at the target region.
    if (targetRegion !== effectiveRegion.region) {
      targetClients = new AwsClients({
        region: targetRegion,
        ...(options.profile && { profile: options.profile }),
      });
      setAwsClients(targetClients);
      process.env['AWS_REGION'] = targetRegion;
      process.env['AWS_DEFAULT_REGION'] = targetRegion;
    }
    const regionClients = targetClients ?? awsClients;
    const providerRegistry = new ProviderRegistry();
    registerAllProviders(providerRegistry, providerClasses);
    const preferSdkRoute = [
      ...(options.preferSdkRoute ?? []),
      ...(options.allowUnsupportedProperties ?? []),
    ];
    if (preferSdkRoute.length) {
      providerRegistry.allowUnsupportedProperties(preferSdkRoute);
    }

    const assetModeOptions = {
      stateBackend,
      stsRegion: region,
      ...(options.profile && { profile: options.profile }),
      useCdkBootstrapAssets: resolveUseCdkBootstrapAssets(options.useCdkBootstrapAssets),
      suppressLegacyNotice: true,
    };
    const assetModeContext = createLazyAssetModeContext(assetModeOptions);
    const resolveAssetRedirect = createAssetRedirectResolver(assetModeOptions, assetModeContext);
    const assetRedirect = await resolveAssetRedirect(stackInfo.assetManifestPath, targetRegion);
    // State records pre-rewrite asset values, which AWS holds; rewritten ones would diff NO_CHANGE
    // and never correct the resource.
    let stateTemplate = stackInfo.template;
    if (assetRedirect) {
      stateTemplate = structuredClone(stackInfo.template);
      const rewritten = rewriteTemplateAssetReferences(stackInfo.template, assetRedirect);
      logger.debug(
        `Rewrote ${rewritten} asset reference(s) to cdkd asset storage in template of ` +
          `stack ${stackInfo.stackName}`
      );
      if (rewritten > 0) {
        logger.info(
          `Note: ${rewritten} asset reference(s) in stack ${stackInfo.stackName} are recorded in ` +
            `state at their pre-rewrite (CDK bootstrap) values, so the next 'cdkd deploy' ` +
            `repoints any resource that still holds them to cdkd asset storage.`
        );
      }
    }

    if (stackInfo.legacyAssets) {
      const bindLegacyAssets = createLegacyAssetParameterBinder(assetModeContext);
      const legacyMode = await bindLegacyAssets(stackInfo, targetRegion);
      if (legacyMode?.mode === 'cdkd-assets') {
        stateTemplate = structuredClone(stackInfo.template);
        try {
          await bindLegacyAssets({ ...stackInfo, template: stateTemplate }, targetRegion, {
            assetMode: { mode: 'legacy' },
          });
        } catch (error) {
          if (!(error instanceof CdkToolkitBucketMissingError)) throw error;
          logger.info(
            safeMsg`No CDKToolkit stack in ${targetRegion}: recording the cdkd asset storage values for the LegacyStackSynthesizer assets of stack ${stackInfo.stackName}.`
          );
        }
      }
    }

    const overrides = parseResourceOverrides(
      options.resource,
      options.resourceMapping,
      options.resourceMappingInline
    );
    if (overrides.size > 0) {
      logger.debug(`User-supplied physical IDs: ${[...overrides.keys()].join(', ')}`);
    }
    const userOverrideIds: ReadonlySet<string> = new Set(overrides.keys());

    const migrationCfnStackName = options.migrateFromCloudformation
      ? typeof options.migrateFromCloudformation === 'string' &&
        options.migrateFromCloudformation.length > 0
        ? options.migrateFromCloudformation
        : stackInfo.stackName
      : undefined;
    if (options.migrateFromCloudformation && options.dryRun) {
      throw new Error(
        '--migrate-from-cloudformation is not compatible with --dry-run: ' +
          'the post-state-write retirement (UpdateStack + DeleteStack) issues real AWS calls. ' +
          `Use plain ${proseQuoted(cdkdRemedy('cdkd import', '--dry-run'), '`')} to preview the import in isolation.`
      );
    }
    const template = stackInfo.template;
    const templateParser = new TemplateParser();
    const resources = collectImportableResources(template);
    const templateLogicalIds = new Set(resources.map((r) => r.logicalId));
    logger.info(`Found ${resources.length} resource(s) in template`);

    let migrationTree: CfnStackResourceTree | undefined;
    if (migrationCfnStackName) {
      logger.info(
        `Resolving physical IDs from CloudFormation stack '${migrationCfnStackName}' (recursive)...`
      );
      migrationTree = await getCloudFormationResourceTree(
        migrationCfnStackName,
        regionClients.cloudFormation
      );
      registerMigratedStackIds(stackInfo.stackName, targetRegion, migrationTree);
      const mergeStats = mergeCfnDerivedOverrides({
        cfnMapping: migrationTree.resources,
        template,
        templateLogicalIds,
        overrides,
      });
      logger.info(
        `Resolved ${mergeStats.derived} physical ID(s) from CloudFormation` +
          formatCfnOverrideMergeDetail(mergeStats)
      );
      validateNestedStackShape(
        template,
        migrationTree,
        stackInfo.stackName,
        // Null prototype: a row named `toString` would otherwise read an inherited member and skip
        // the refusal.
        stackInfo.nestedTemplates ?? nullPrototypeRecord<string>()
      );
    }

    let accountIdForNestedSynth: string | undefined;
    if (migrationTree && migrationTree.nested.size > 0) {
      const { GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
      const identity = await awsClients.sts.send(new GetCallerIdentityCommand({}));
      if (!identity.Account) {
        throw new Error(
          // cdkd-profile-display: `withPasteableAwsProfile` prints the profile
          // only when it holds no shell-active character, else a quoted hole.
          'STS GetCallerIdentity returned no Account — cdkd needs the account ID to ' +
            'synthesize cdkd-local ARNs for nested-stack rows. Verify the active AWS ' +
            `credentials are valid (e.g. \`${withPasteableAwsProfile('aws sts get-caller-identity')}\`).`
        );
      }
      accountIdForNestedSynth = identity.Account;
    }

    const selectiveMode = overrides.size > 0 && !options.auto && !options.migrateFromCloudformation;
    if (selectiveMode) {
      logger.info(
        `Selective mode: only importing the ${overrides.size} resource(s) you listed ` +
          `(${[...overrides.keys()].join(', ')}). ` +
          `Pass --auto to also auto-resolve the rest.`
      );
    }

    let autoModeCfnStackName: string | undefined;
    if (!selectiveMode && !migrationCfnStackName) {
      const cfnResources = await tryGetCloudFormationResourceMap(
        stackInfo.stackName,
        regionClients.cloudFormation
      );
      if (cfnResources) {
        autoModeCfnStackName = stackInfo.stackName;
        registerMigratedStackIds(stackInfo.stackName, targetRegion, {
          stackId: cfnResources.stackId,
          resources: cfnResources.resources,
          nested: new Map(),
        });
        const mergeStats = mergeCfnDerivedOverrides({
          cfnMapping: cfnResources.resources,
          template,
          templateLogicalIds,
          overrides,
        });
        if (mergeStats.derived > 0) {
          logger.info(
            `Resolved ${mergeStats.derived} physical ID(s) from CloudFormation stack '${stackInfo.stackName}'. ` +
              `To adopt AND retire that stack, use --migrate-from-cloudformation.`
          );
        } else {
          logger.debug(
            `CloudFormation stack '${stackInfo.stackName}' contributed no new physical IDs.`
          );
        }
      } else {
        logger.debug(
          `No CloudFormation stack named '${stackInfo.stackName}' — resolving physical IDs per provider.`
        );
      }
    }

    const existingResult = await stateBackend.getState(stackInfo.stackName, targetRegion);
    const existingState = existingResult?.state ?? null;
    if (existingState) {
      refuseMalformedState(existingState, stackInfo.stackName, targetRegion, lockRecovery);
    }
    await refuseUnsettledKeyHoldsOf(
      stateBackend,
      stackInfo.stackName,
      targetRegion,
      existingState,
      'cdkd import'
    );
    // Selective mode only: a whole-stack import replaces the map and must stay a recovery route
    // for a malformed record.
    if (existingState && selectiveMode) {
      refuseMalformedResourceEntriesForImport(
        existingState,
        [...overrides.keys()],
        stackInfo.stackName,
        targetRegion,
        lockRecovery
      );
    }
    // Refuse at load: the save carries `outputs`, and `?? {}` would turn a null bag into a
    // well-formed one.
    if (existingState) {
      refuseMalformedOutputs(existingState, stackInfo.stackName, targetRegion, lockRecovery);
    }
    if (existingState) {
      refuseMalformedOrphans(existingState, stackInfo.stackName, targetRegion, lockRecovery);
      refuseMalformedOrphanRecords(existingState, stackInfo.stackName, targetRegion, lockRecovery);
    }
    const existingEtag = existingResult?.etag;
    const migrationPending = existingResult?.migrationPending ?? false;

    if (existingState) {
      if (!selectiveMode) {
        if (!options.force) {
          throw new Error(
            `State already exists for ${stackShown(stackInfo.stackName)} (${plainOrDescribed(targetRegion, 'region')}). ` +
              `Auto / whole-stack import rebuilds the entire resource map from the template, ` +
              `which would drop any state entry not re-imported. Pass --force to confirm. ` +
              `To add specific resources without affecting unlisted ones, use ` +
              `--resource ${commandHole('id')}=${commandHole('physicalId')} (selective merge — no --force needed).`
          );
        }
      } else {
        const conflicts = [...overrides.keys()].filter((id) =>
          Object.prototype.hasOwnProperty.call(existingState.resources, id)
        );
        if (conflicts.length > 0 && !options.force) {
          throw new Error(
            `Selective import would overwrite resource(s) already in state: ` +
              `${conflicts.map((id) => plainOrDescribed(id, 'logical id')).join(', ')}. ` +
              `Pass --force to confirm the overwrite, or remove these IDs from --resource / --resource-mapping.`
          );
        }
        const preservedCount = Object.keys(existingState.resources ?? {}).filter(
          (id) => !overrides.has(id)
        ).length;
        logger.info(
          `Merging into existing state for ${stackInfo.stackName} (${targetRegion}): ` +
            `preserving ${preservedCount} unlisted resource(s)` +
            (conflicts.length > 0 ? `, overwriting ${conflicts.length} listed entry(ies)` : '')
        );
      }
    }

    for (const overrideId of overrides.keys()) {
      if (!templateLogicalIds.has(overrideId)) {
        throw new Error(
          `--resource / --resource-mapping references logical ID ${quotedOrDescribed(overrideId, 'logical id')} ` +
            `which is not in the synthesized template for ${stackShown(stackInfo.stackName)}. ` +
            `Available IDs: ${[...templateLogicalIds].map((id) => plainOrDescribed(id, 'logical id')).join(', ')}`
        );
      }
    }

    const owner = `${process.env['USER'] || 'unknown'}@${process.env['HOSTNAME'] || 'host'}:${process.pid}`;
    // `acquireLock` returns false rather than throwing; abort before the `try`, whose `finally`
    // releases the lock.
    const acquired = await lockManager.acquireLock(
      stackInfo.stackName,
      targetRegion,
      owner,
      'import'
    );
    if (!acquired) {
      throw new Error(
        await buildLockContentionMessage({
          lockManager,
          stackName: stackInfo.stackName,
          region: targetRegion,
          recovery: {
            profile: options.profile,
            stateBucket,
            statePrefix: options.statePrefix,
          },
        })
      );
    }

    try {
      // Everything above read the state before the lock.
      const locked = await stateBackend.getState(stackInfo.stackName, targetRegion);
      if (locked?.etag !== existingEtag) {
        throw new CdkdError(
          `The state of ${stackShown(stackInfo.stackName)} (${plainOrDescribed(targetRegion, 'region')}) changed ` +
            `while cdkd import was starting: another cdkd command ran on it. Nothing was imported. ` +
            `Re-run the import.`,
          'STATE_CHANGED'
        );
      }
      return await runLockedImport({
        options,
        logger,
        stateBucket,
        lockRecovery,
        stateBackend,
        lockManager,
        stackInfo,
        targetRegion,
        regionClients,
        providerRegistry,
        assetRedirect,
        stateTemplate,
        stackTagsOverride,
        overrides,
        userOverrideIds,
        autoModeCfnStackName,
        migrationCfnStackName,
        template,
        templateParser,
        resources,
        templateLogicalIds,
        migrationTree,
        accountIdForNestedSynth,
        selectiveMode,
        existingState,
        existingEtag,
        migrationPending,
        owner,
        exportIndexStore,
      });
    } finally {
      await lockManager.releaseLock(stackInfo.stackName, targetRegion).catch((err) => {
        logger.warn(`Failed to release lock: ${describeAwsFailure(err).detail}`);
      });
    }
  } finally {
    clearMigratedStackIds();
    targetClients?.destroy();
    awsClients.destroy();
  }
}
