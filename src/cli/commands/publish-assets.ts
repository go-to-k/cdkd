import { Option, Command } from 'commander';
import { parsePositiveIntegerOption } from '../arg-parser.js';
import {
  appOptions,
  commonOptions,
  contextOptions,
  regionOption,
  parseContextOptions,
  stateOptions,
  useCdkBootstrapAssetsOption,
} from '../options.js';
import { getLogger } from '../../utils/logger.js';
import { bold, green } from '../../utils/colors.js';
import { applyRoleArnIfSet } from '../../utils/role-arn.js';
import {
  exportInferredRegionForSdk,
  foldRegionOption,
  legacyStateBucketFallbackRegion,
  rawCliRegion,
  regionNeedsReconciliation,
  resolveEffectiveRegion,
  stackRegionResolver,
} from '../region-options.js';
import { PartialFailureError, withErrorHandling } from '../../utils/error-handler.js';
import { AssetPublisher } from '../../assets/asset-publisher.js';
import { AssetModeResolver } from '../../assets/asset-storage.js';
import type { AssetMode } from '../../assets/asset-storage/marker.js';
import { prepareLegacyStackAssets } from '../../assets/legacy-synthesizer-assets.js';
import {
  buildAssetRedirectMap,
  loadPublishableAssetManifest,
  type AssetRedirectMap,
} from '../../assets/asset-redirect.js';
import { S3StateBackend } from '../../state/s3-state-backend.js';
import {
  Synthesizer,
  synthesisStatusMessage,
  type SynthesisOptions,
} from '../../synthesis/synthesizer.js';
import { refuseFailedLookups } from '../../synthesis/failed-lookups.js';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import { WorkGraph } from '../../deployment/work-graph.js';
import { AwsClients } from '../../utils/aws-clients.js';
import {
  resolveApp,
  resolveStateBucketWithDefault,
  resolveUseCdkBootstrapAssets,
} from '../config-loader.js';
import { matchStacks, describeStack, renderNoStackMatch } from '../stack-matcher.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { safeStringify } from '../../utils/aws-failure-text.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { safeMsg } from '../../utils/display-safe.js';

interface PublishAssetsOptions {
  app?: string;
  output: string;
  stack?: string;
  all?: boolean;
  context?: string[];
  lookups?: boolean;
  verbose: boolean;
  region?: string;
  profile?: string;
  roleArn?: string;
  assetPublishConcurrency: number;
  imageBuildConcurrency: number;
  stateBucket?: string;
  statePrefix: string;
  useCdkBootstrapAssets?: boolean;
}

async function publishAssetsCommand(
  stacks: string[],
  options: PublishAssetsOptions
): Promise<void> {
  const logger = getLogger();

  if (options.verbose) {
    logger.setLevel('debug');
  }

  // Read the raw `--region` before folding it: the bootstrap marker's second probe needs the raw
  // spelling.
  const rawNamedRegion = rawCliRegion(options.region);
  foldRegionOption(options);

  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  const app = resolveApp(options.app);
  if (!app) {
    throw new Error(
      'No app command specified. Use --app, set CDKD_APP env var, or add "app" to cdk.json'
    );
  }

  logger.info(synthesisStatusMessage(app, 'Synthesizing CDK app...'));
  const synthesizer = new Synthesizer();
  const context = parseContextOptions(options.context);
  const synthOptions: SynthesisOptions = {
    app,
    output: options.output,
    ...(options.region && { region: options.region }),
    ...(options.profile && { profile: options.profile }),
    ...(Object.keys(context).length > 0 && { context }),
    ...(options.lookups !== undefined && { lookups: options.lookups }),
    ...(options.stateBucket && { stateBucket: options.stateBucket }),
    failedLookupsCheckedByCaller: true,
  };
  const result = await synthesizer.synthesize(synthOptions);
  const { stacks: allStacks } = result;
  logger.debug(`Found ${allStacks.length} stack(s) in assembly`);

  const stackPatterns = stacks.length > 0 ? stacks : options.stack ? [options.stack] : [];
  let targetStacks: StackInfo[];

  if (allStacks.length === 0) {
    // Zero stacks must be refused first: with no pattern, the branch chain would report "Multiple
    // stacks found".
    throw new Error(renderNoStackMatch(stackPatterns, allStacks));
  }

  if (options.all) {
    targetStacks = allStacks;
  } else if (stackPatterns.length > 0) {
    // Dedupe by identity: stacks sharing a physical name in two regions each need assets in their
    // own region.
    targetStacks = matchStacks(allStacks, stackPatterns, { dedupe: 'identity' });
  } else if (allStacks.length === 1) {
    targetStacks = allStacks;
  } else {
    throw new Error(
      `Multiple stacks found: ${allStacks.map(describeStack).join(', ')}. ` +
        `Specify stack name(s) or use --all`
    );
  }

  if (targetStacks.length === 0) {
    throw new Error(renderNoStackMatch(stackPatterns, allStacks));
  }
  refuseFailedLookups(targetStacks, allStacks, result.failedLookups);

  const effectiveRegion = await resolveEffectiveRegion(options);
  exportInferredRegionForSdk(effectiveRegion);
  const baseRegion = effectiveRegion.region;
  const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
  const stsClient = new STSClient({ ...ambientClientDefaults(), region: baseRegion });
  const callerIdentity = await stsClient.send(new GetCallerIdentityCommand({}));
  const accountId = callerIdentity.Account!;
  stsClient.destroy();

  const useCdkBootstrapAssets = resolveUseCdkBootstrapAssets(options.useCdkBootstrapAssets);
  let markerAccess:
    | {
        resolver: AssetModeResolver;
        regionFor: (stackName: string) => Promise<string>;
        dispose: () => void;
      }
    | null
    | undefined;
  const getModeResolver = async (): Promise<AssetModeResolver | null> => {
    if (markerAccess !== undefined) return markerAccess?.resolver ?? null;
    let bucket: string;
    try {
      bucket = await resolveStateBucketWithDefault(
        options.stateBucket,
        baseRegion,
        legacyStateBucketFallbackRegion(effectiveRegion)
      );
    } catch {
      logger.info(
        'No cdkd state bucket found — publishing to the asset-manifest destinations ' +
          safeMsg`(CDK bootstrap storage) verbatim. Run ${proseQuoted(cdkdRemedy('cdkd bootstrap'))} to opt into cdkd-owned ` +
          "asset storage that 'cdk gc' never touches."
      );
      markerAccess = null;
      return null;
    }
    const markerClients = new AwsClients({
      region: baseRegion,
      ...(options.profile && { profile: options.profile }),
    });
    const backend = new S3StateBackend(
      markerClients.s3,
      { bucket, prefix: options.statePrefix },
      { region: baseRegion, ...(options.profile && { profile: options.profile }) }
    );
    const resolver = new AssetModeResolver(backend, accountId, {
      ...(options.profile && { profile: options.profile }),
    });
    markerAccess = {
      resolver,
      regionFor: stackRegionResolver({
        effective: effectiveRegion,
        probe: backend,
        logger,
        siblings: allStacks.filter((s) => !s.region).map((s) => s.stackName),
      }),
      dispose: () => markerClients.destroy(),
    };
    return resolver;
  };
  const regionForStack = async (stack: { stackName: string; region?: string | undefined }) => {
    if (stack.region) return stack.region;
    if (!regionNeedsReconciliation(effectiveRegion)) return baseRegion;
    await getModeResolver();
    return markerAccess ? markerAccess.regionFor(stack.stackName) : baseRegion;
  };

  // One WorkGraph per stack: a merged graph rejects at the first failure and stops the other
  // stacks' publishes.
  const assetPublisher = new AssetPublisher();

  interface StackResult {
    stackName: string;
    displayName: string;
    assetCount: number;
    durationMs: number;
    error?: Error;
  }
  const results: StackResult[] = [];

  try {
    for (const stack of targetStacks) {
      const startedAt = Date.now();
      let assetCount = 0;
      let error: Error | undefined;

      try {
        if (stack.legacyAssets) {
          logger.info(safeMsg`\nPublishing assets for stack: ${describeStack(stack)}`);
          const stackRegion = await regionForStack(stack);
          const plan = await prepareLegacyStackAssets(stack, {
            assetMode: async (): Promise<AssetMode> => {
              const modeResolver = useCdkBootstrapAssets ? null : await getModeResolver();
              return modeResolver
                ? modeResolver.resolve(stack.region || rawNamedRegion || stackRegion)
                : { mode: 'legacy' };
            },
            accountId,
            region: stackRegion,
          });
          const workGraph = new WorkGraph();
          const nodeIds = plan
            ? assetPublisher.addManifestToGraph(workGraph, plan.manifest, {
                accountId,
                region: stackRegion,
                ...(options.profile && { profile: options.profile }),
                nodePrefix: `${stack.stackName}:`,
                cdkOutputDir: stack.legacyAssets.assemblyDir,
                ...(stack.assetOutdir !== undefined && { assetOutdir: stack.assetOutdir }),
                bucketsChosenByCdkd: true,
                recognizedImageDestinations: plan.recognizedImageDestinations,
                repositoriesToEnsure: plan.repositoriesToEnsure,
              })
            : [];
          assetCount = nodeIds.filter((id) => id.startsWith('asset-publish:')).length;
          if (assetCount === 0) {
            logger.info('  (no assets to publish)');
          } else {
            await workGraph.execute(
              {
                'asset-build': options.imageBuildConcurrency,
                'asset-publish': options.assetPublishConcurrency,
                stack: 0,
              },
              (node) => assetPublisher.executeNode(node)
            );
            const seconds = ((Date.now() - startedAt) / 1000).toFixed(2);
            logger.info(safeMsg`  ✓ Published ${assetCount} asset(s) in ${seconds}s`);
          }
          results.push({
            stackName: stack.stackName,
            displayName: stack.displayName,
            assetCount,
            durationMs: Date.now() - startedAt,
          });
          continue;
        }

        if (!stack.assetManifestPath) {
          logger.debug(`Stack ${stack.stackName} has no asset manifest; nothing to publish`);
          results.push({
            stackName: stack.stackName,
            displayName: stack.displayName,
            assetCount: 0,
            durationMs: Date.now() - startedAt,
          });
          continue;
        }

        logger.info(`\nPublishing assets for stack: ${describeStack(stack)}`);

        let redirect: AssetRedirectMap | undefined;
        const stackRegion = await regionForStack(stack);
        if (!useCdkBootstrapAssets) {
          const manifest = loadPublishableAssetManifest(stack.assetManifestPath);
          if (manifest) {
            const modeResolver = await getModeResolver();
            if (modeResolver) {
              // Pass the raw region spelling to the marker read only: its second probe finds a key
              // an unfolded `cdkd bootstrap` wrote.
              const assetMode = await modeResolver.resolve(
                stack.region || rawNamedRegion || stackRegion
              );
              if (assetMode.mode === 'cdkd-assets') {
                const map = buildAssetRedirectMap(
                  manifest,
                  assetMode.marker,
                  accountId,
                  stackRegion
                );
                if (map.entries.length > 0) redirect = map;
              }
            }
          }
        }

        const workGraph = new WorkGraph();
        let nodeIds: string[] = [];
        try {
          nodeIds = assetPublisher.addAssetsToGraph(workGraph, stack.assetManifestPath, {
            accountId,
            region: stackRegion,
            ...(options.profile && { profile: options.profile }),
            nodePrefix: `${stack.stackName}:`,
            ...(redirect && { redirect }),
            ...(stack.assetOutdir !== undefined && { assetOutdir: stack.assetOutdir }),
          });
        } catch (err) {
          const e = err as { code?: string };
          if (e.code === 'ENOENT') {
            logger.debug(
              `Asset manifest not found for ${stack.stackName} (${stack.assetManifestPath}); skipping`
            );
            results.push({
              stackName: stack.stackName,
              displayName: stack.displayName,
              assetCount: 0,
              durationMs: Date.now() - startedAt,
            });
            continue;
          }
          throw err;
        }

        assetCount = nodeIds.filter((id) => id.startsWith('asset-publish:')).length;

        if (assetCount === 0) {
          logger.info('  (no assets to publish)');
          results.push({
            stackName: stack.stackName,
            displayName: stack.displayName,
            assetCount: 0,
            durationMs: Date.now() - startedAt,
          });
          continue;
        }

        await workGraph.execute(
          {
            'asset-build': options.imageBuildConcurrency,
            'asset-publish': options.assetPublishConcurrency,
            stack: 0,
          },
          (node) => assetPublisher.executeNode(node)
        );

        logger.info(
          `  ✓ Published ${assetCount} asset(s) in ${((Date.now() - startedAt) / 1000).toFixed(2)}s`
        );
      } catch (err) {
        error = err instanceof Error ? err : new Error(safeStringify(err));
        logger.error(`  ✗ ${stack.stackName}: ${error.message}`);
      }

      results.push({
        stackName: stack.stackName,
        displayName: stack.displayName,
        assetCount,
        durationMs: Date.now() - startedAt,
        ...(error && { error }),
      });
    }
  } finally {
    markerAccess?.dispose();
  }

  const failed = results.filter((r) => r.error);
  const totalAssets = results.reduce((sum, r) => sum + r.assetCount, 0);

  logger.info('\nPublish Summary:');
  for (const r of results) {
    const tag = r.error ? '✗' : '✓';
    const id = r.displayName === r.stackName ? r.stackName : `${r.displayName} (${r.stackName})`;
    const detail = r.error
      ? `failed: ${r.error.message}`
      : `${r.assetCount} asset(s), ${(r.durationMs / 1000).toFixed(2)}s`;
    logger.info(`  ${tag} ${id} — ${detail}`);
  }

  if (failed.length > 0) {
    throw new PartialFailureError(
      `Asset publishing completed with ${failed.length} stack failure(s) ` +
        `(${totalAssets} asset(s) published successfully across the rest).`
    );
  }

  logger.info(`\n${green('✓')} ${bold('Asset publishing complete')} (${totalAssets} asset(s))`);
}

export function createPublishAssetsCommand(): Command {
  const cmd = new Command('publish-assets')
    .description(
      'Experimental. Synthesize the CDK app and publish assets to S3/ECR for the selected stack(s) without deploying'
    )
    .argument(
      '[stacks...]',
      "Stack name(s) to publish assets for. Accepts physical CloudFormation names (e.g. 'MyStage-Api') or CDK display paths (e.g. 'MyStage/Api'). Supports wildcards."
    )
    .option('--all', 'Publish assets for all stacks', false)
    .addOption(
      new Option(
        '--asset-publish-concurrency <number>',
        'Maximum concurrent asset publish operations'
      )
        .default(8)
        .argParser(parsePositiveIntegerOption)
    )
    .addOption(
      new Option('--image-build-concurrency <number>', 'Maximum concurrent Docker image builds')
        .default(4)
        .argParser(parsePositiveIntegerOption)
    )
    .addOption(useCdkBootstrapAssetsOption)
    .action(withErrorHandling(publishAssetsCommand));

  [...commonOptions, ...appOptions, ...contextOptions, ...stateOptions].forEach((opt) =>
    cmd.addOption(opt)
  );

  cmd.addOption(new Option('--stack <name>', 'Stack name to publish (alternative to positional)'));

  cmd.addOption(regionOption);

  return cmd;
}
