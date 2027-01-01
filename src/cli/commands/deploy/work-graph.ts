import { AssetPublisher } from '../../../assets/asset-publisher.js';
import {
  AssetModeResolver,
  type AssetMode,
  type BootstrapMarker,
} from '../../../assets/asset-storage.js';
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
import { noteManifestAssets, usedAssetLedgerFor } from '../../../assets/used-assets.js';
import { deployStackRegion } from '../cross-prefix-gate.js';
import type { DeployCommandOptions } from './types.js';
import type { AssemblyStack } from '../../../synthesis/assembly-reader.js';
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
  targetStacks: AssemblyStack[];
  graphKey: (s: AssemblyStack) => string;
  stackRegions: Map<AssemblyStack, string>;
  baseRegion: string;
  assetModeResolver: AssetModeResolver;
  rawNamedRegion: string | undefined;
  logger: ConsoleLogger;
  accountId: string;
  stackRedirects: Map<AssemblyStack, AssetRedirectMap>;
  options: DeployCommandOptions;
  assetPublisher: AssetPublisher;
  workGraph: WorkGraph;
  dependencyStacks: (
    stack: AssemblyStack,
    inferred: Map<AssemblyStack, Set<AssemblyStack>>,
    pool: readonly AssemblyStack[]
  ) => Set<AssemblyStack>;
  inferredCrossStackDeps: Map<AssemblyStack, Set<AssemblyStack>>;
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
  const assetRegionOf = (stack: AssemblyStack): string =>
    stackRegions.get(stack) ?? deployStackRegion(stack, baseRegion);

  /** For every stack of the region at once: later stacks find the storage already verified. */
  const lookUpFileAssets = (marker: BootstrapMarker, region: string): void => {
    const stacks = targetStacks.filter((stack) => assetRegionOf(stack) === region);
    // All before the first lookup, whose answers any of them may use: the ledger's clock is what
    // finds a `cdkd gc` that ran since.
    for (const stack of stacks) usedAssetLedgerFor(stack, marker);
    for (const stack of stacks) {
      if (!stack.assetManifestPath) continue;
      try {
        const manifest = loadPublishableAssetManifest(stack.assetManifestPath);
        if (!manifest) continue;
        assetPublisher.lookUpFileAssets(manifest, {
          accountId,
          region,
          manifestPath: stack.assetManifestPath,
          redirect: buildAssetRedirectMap(manifest, marker, accountId, region),
          bucket: marker.assetBucket,
          concurrency: options.assetPublishConcurrency,
        });
      } catch {
        // The loop below reports a malformed manifest, at its own stack's turn.
      }
    }
  };

  let lookupsStarted = false;
  // Pass the raw region spelling: the marker read's second probe finds keys written by an
  // unfolded `cdkd bootstrap`.
  const resolveAssetMode = (stack: AssemblyStack, assetRegion: string): Promise<AssetMode> =>
    assetModeResolver.resolve(stack.region || rawNamedRegion || assetRegion, (marker) => {
      if (options.skipAssets) return;
      lookupsStarted = true;
      lookUpFileAssets(marker, assetRegion);
    });

  const addStack = async (stack: AssemblyStack): Promise<void> => {
    const stackNodeId = `stack:${graphKey(stack)}`;
    const stackDeps = new Set<string>();

    // Rewrite even under --skip-assets: published assets live in cdkd storage, so skipping it
    // deploys split-brain references.
    if (stack.assetManifestPath) {
      const assetRegion = assetRegionOf(stack);
      const manifest = loadPublishableAssetManifest(stack.assetManifestPath);
      if (manifest) {
        const assetMode = await resolveAssetMode(stack, assetRegion);
        logger.debug(
          `Asset mode for region ${assetRegion}: ${assetMode.mode} (stack ${stack.stackName})`
        );
        let redirect: AssetRedirectMap | undefined;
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
          const ledger = usedAssetLedgerFor(stack, assetMode.marker);
          if (options.skipAssets) ledger.publishSkipped = true;
          noteManifestAssets(ledger, manifest, {
            accountId,
            region: assetRegion,
            redirect,
            manifestPath: stack.assetManifestPath,
          });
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
          });
          for (const id of nodeIds) {
            stackDeps.add(id);
          }
        }
      }
    }

    if (stack.legacyAssets) {
      const assetRegion = assetRegionOf(stack);
      let legacyMode: AssetMode | undefined;
      const plan = await prepareLegacyStackAssets(stack, {
        assetMode: async () => {
          const mode = await resolveAssetMode(stack, assetRegion);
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
      if (plan && mode?.mode === 'cdkd-assets') {
        const ledger = usedAssetLedgerFor(stack, mode.marker);
        if (options.skipAssets) ledger.publishSkipped = true;
        noteManifestAssets(ledger, plan.manifest, { accountId, region: assetRegion });
      }
      if (plan && !options.skipAssets && legacyPlanAssetCount(plan) > 0) {
        const nodeIds = assetPublisher.addManifestToGraph(workGraph, plan.manifest, {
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
  };

  try {
    for (const stack of targetStacks) await addStack(stack);
  } catch (error) {
    if (lookupsStarted) assetPublisher.cancelFileAssetLookups();
    throw error;
  }
}
