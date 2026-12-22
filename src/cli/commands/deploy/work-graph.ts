import { AssetPublisher } from '../../../assets/asset-publisher.js';
import { AssetModeResolver, type AssetMode } from '../../../assets/asset-storage.js';
import {
  buildAssetRedirectMap,
  loadPublishableAssetManifest,
  rewriteTemplateAssetReferences,
  type AssetRedirectMap,
} from '../../../assets/asset-redirect.js';
import {
  legacyPlanAssetCount,
  predictedAutoCreatedAssetMode,
  prepareLegacyStackAssets,
} from '../../../assets/legacy-synthesizer-assets.js';
import { WorkGraph } from '../../../deployment/work-graph.js';
import { noteUnpublishedManifest, reusedAssetLedgerFor } from '../../../assets/reused-assets.js';
import { deployStackRegion } from '../cross-prefix-gate.js';
import type { DeployCommandOptions } from './types.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import type { ConsoleLogger } from '../../../utils/logger.js';

export function dryRunPredictsAutoCreatedStorage(flags: {
  dryRun: boolean | undefined;
  autoAssetStorage: boolean;
  skipAssets: boolean | undefined;
  useCdkBootstrapAssets: boolean;
}): boolean {
  return (
    flags.dryRun === true &&
    flags.autoAssetStorage &&
    flags.skipAssets !== true &&
    !flags.useCdkBootstrapAssets
  );
}

export async function addStacksToWorkGraph(args: {
  targetStacks: StackInfo[];
  graphKey: (s: StackInfo) => string;
  stackRegions: Map<StackInfo, string>;
  baseRegion: string;
  assetModeResolver: AssetModeResolver;
  rawNamedRegion: string | undefined;
  logger: ConsoleLogger;
  accountId: string;
  stackRedirects: Map<StackInfo, AssetRedirectMap>;
  options: DeployCommandOptions;
  assetPublisher: AssetPublisher;
  workGraph: WorkGraph;
  dependencyStacks: (
    stack: StackInfo,
    inferred: Map<StackInfo, Set<StackInfo>>,
    pool: readonly StackInfo[]
  ) => Set<StackInfo>;
  inferredCrossStackDeps: Map<StackInfo, Set<StackInfo>>;
  dryRunPredictsAutoCreatedStorage?: boolean;
}): Promise<void> {
  const {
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
    dependencyStacks,
    inferredCrossStackDeps,
    dryRunPredictsAutoCreatedStorage = false,
  } = args;
  for (const stack of targetStacks) {
    const stackNodeId = `stack:${graphKey(stack)}`;
    const stackDeps = new Set<string>();

    // Rewrite even under --skip-assets: published assets live in cdkd storage, so skipping it
    // deploys split-brain references.
    if (stack.assetManifestPath) {
      const assetRegion = stackRegions.get(stack) ?? deployStackRegion(stack, baseRegion);
      const manifest = loadPublishableAssetManifest(stack.assetManifestPath);
      if (manifest) {
        // Pass the raw region spelling: the marker read's second probe finds keys written by an
        // unfolded `cdkd bootstrap`.
        const assetMode = await assetModeResolver.resolve(
          stack.region || rawNamedRegion || assetRegion
        );
        logger.debug(
          `Asset mode for region ${assetRegion}: ${assetMode.mode} (stack ${stack.stackName})`
        );
        let redirect: AssetRedirectMap | undefined;
        const reuse =
          assetMode.mode === 'cdkd-assets'
            ? reusedAssetLedgerFor(stack, assetMode.marker)
            : undefined;
        if (assetMode.mode === 'cdkd-assets') {
          redirect = buildAssetRedirectMap(manifest, assetMode.marker, accountId, assetRegion);
          if (redirect.entries.length > 0) {
            stackRedirects.set(stack, redirect);
            const rewritten = rewriteTemplateAssetReferences(stack.template, redirect);
            logger.debug(
              `Rewrote ${rewritten} asset reference(s) to cdkd asset storage ` +
                `(${assetMode.marker.assetBucket} / ${assetMode.marker.containerRepo}) ` +
                `in template of stack ${stack.stackName}`
            );
          } else {
            redirect = undefined;
          }
        }
        if (!options.skipAssets) {
          const nodeIds = assetPublisher.addAssetsToGraph(workGraph, stack.assetManifestPath, {
            accountId,
            region: assetRegion,
            ...(options.profile && { profile: options.profile }),
            nodePrefix: `${graphKey(stack)}:`,
            ...(redirect && { redirect }),
            // The app's outdir, not the manifest's directory: a Stage's assets are staged into the
            // app root.
            ...(stack.assetOutdir !== undefined && { assetOutdir: stack.assetOutdir }),
            ...(reuse && { reuse }),
          });
          for (const id of nodeIds) {
            stackDeps.add(id);
          }
        } else if (reuse) {
          noteUnpublishedManifest(reuse, manifest, {
            accountId,
            region: assetRegion,
            redirect,
            manifestPath: stack.assetManifestPath,
          });
        }
      }
    }

    if (stack.legacyAssets) {
      const assetRegion = stackRegions.get(stack) ?? deployStackRegion(stack, baseRegion);
      let legacyMode: AssetMode | undefined;
      const plan = await prepareLegacyStackAssets(stack, {
        assetMode: async () => {
          const mode = await assetModeResolver.resolve(
            stack.region || rawNamedRegion || assetRegion
          );
          legacyMode = mode;
          return mode.mode === 'legacy' && dryRunPredictsAutoCreatedStorage
            ? predictedAutoCreatedAssetMode(accountId, assetRegion)
            : mode;
        },
        accountId,
        region: assetRegion,
      });
      // Assigned inside the callback, which control-flow narrowing does not follow.
      const mode = legacyMode as AssetMode | undefined;
      const reuse =
        mode?.mode === 'cdkd-assets' ? reusedAssetLedgerFor(stack, mode.marker) : undefined;
      if (plan && reuse && options.skipAssets) {
        noteUnpublishedManifest(reuse, plan.manifest, { accountId, region: assetRegion });
      }
      if (plan && !options.skipAssets && legacyPlanAssetCount(plan) > 0) {
        const nodeIds = assetPublisher.addManifestToGraph(workGraph, plan.manifest, {
          ...(reuse && { reuse }),
          accountId,
          region: assetRegion,
          ...(options.profile && { profile: options.profile }),
          nodePrefix: `${graphKey(stack)}:`,
          cdkOutputDir: stack.legacyAssets.assemblyDir,
          ...(stack.assetOutdir !== undefined && { assetOutdir: stack.assetOutdir }),
          bucketsChosenByCdkd: true,
          recognizedImageDestinations: plan.recognizedImageDestinations,
          repositoriesToEnsure: plan.repositoriesToEnsure,
        });
        for (const id of nodeIds) {
          stackDeps.add(id);
        }
      }
    }

    for (const depStack of dependencyStacks(stack, inferredCrossStackDeps, targetStacks)) {
      stackDeps.add(`stack:${graphKey(depStack)}`);
    }

    workGraph.addNode({
      id: stackNodeId,
      type: 'stack',
      dependencies: stackDeps,
      state: 'pending',
      data: { stack },
    });
  }
}
