import { readFileSync } from 'node:fs';
import { parseAssetManifestBody, publishableFileAssetEntries } from './asset-manifest-loader.js';
import { FileAssetLookup } from './file-asset-lookup.js';
import { FileAssetPublisher } from './file-asset-publisher.js';
import { DockerAssetPublisher } from './docker-asset-publisher.js';
import { refuseDockerAssetUnderAwsEmulator } from './docker-asset-emulator-refusal.js';
import {
  flattenAssetPlaceholders,
  isDefaultBootstrapBucketName,
  isDefaultBootstrapRepoName,
  redirectDockerAsset,
  redirectFileAsset,
  type AssetRedirectMap,
} from './asset-redirect.js';
import { warnUnrecognizedAssetDestination } from './manifest-passthrough-warnings.js';
import type { AssetManifest, FileAsset, DockerImageAsset } from '../types/assets.js';
import { WorkGraph, type WorkNode } from '../deployment/work-graph.js';
import { getLogger } from '../utils/logger.js';
import { AssetError } from '../utils/error-handler.js';
import { imageDestinationKey } from './legacy-synthesizer-assets.js';
import { stringifyValue } from '../utils/stringify.js';
import { ambientClientDefaults } from '../utils/ambient-client-defaults.js';

export interface FileAssetNodeData {
  kind: 'file';
  hash: string;
  asset: FileAsset;
  cdkOutputDir: string;
  assetOutdir: string;
  accountId: string;
  region: string;
}

export interface DockerBuildNodeData {
  kind: 'docker-build';
  hash: string;
  asset: DockerImageAsset;
  cdkOutputDir: string;
  assetOutdir: string;
  localTag: string;
}

export interface DockerPublishNodeData {
  kind: 'docker-publish';
  asset: DockerImageAsset;
  accountId: string;
  region: string;
  localTag: string;
  ensureRepository?: true;
}

export type AssetNodeData = FileAssetNodeData | DockerBuildNodeData | DockerPublishNodeData;

export interface AssetPublisherOptions {
  profile?: string;

  region?: string;

  accountId?: string;

  assetPublishConcurrency?: number;

  imageBuildConcurrency?: number;

  redirect?: AssetRedirectMap;
}

export class AssetPublisher {
  private logger = getLogger().child('AssetPublisher');
  private filePublisher = new FileAssetPublisher();
  private dockerPublisher = new DockerAssetPublisher();
  private lookup: FileAssetLookup | undefined;

  /**
   * Starts asking which file assets are already in `bucket`, for `executeNode` to use. The caller
   * must create the stack's used-asset ledger first: its clock has to precede every lookup.
   */
  lookUpFileAssets(
    manifest: AssetManifest,
    options: {
      accountId: string;
      region: string;
      manifestPath: string;
      redirect: AssetRedirectMap;
      bucket: string;
      concurrency: number;
    }
  ): void {
    const { accountId, region, redirect, bucket } = options;
    const locations = publishableFileAssetEntries(manifest, options.manifestPath)
      .flatMap(([, asset]) =>
        this.filePublisher.locations(redirectFileAsset(asset, redirect), accountId, region)
      )
      .filter((at) => at.bucket === bucket && at.region === region);
    this.lookup ??= new FileAssetLookup(accountId, options.concurrency);
    this.lookup.start(locations);
  }

  cancelFileAssetLookups(): void {
    this.lookup?.cancel();
  }

  addAssetsToGraph(
    graph: WorkGraph,
    manifestPath: string,
    options: {
      accountId: string;
      region: string;
      profile?: string;
      nodePrefix?: string;
      redirect?: AssetRedirectMap;
      assetOutdir?: string;
    }
  ): string[] {
    const content = readFileSync(manifestPath, 'utf-8');
    const manifest = parseAssetManifestBody(content, manifestPath);
    const cdkOutputDir = manifestPath.replace(/\/[^/]+$/, '');
    return this.addManifestToGraph(graph, manifest, { ...options, cdkOutputDir, manifestPath });
  }

  addManifestToGraph(
    graph: WorkGraph,
    manifest: AssetManifest,
    options: {
      accountId: string;
      region: string;
      profile?: string;
      nodePrefix?: string;
      redirect?: AssetRedirectMap;
      cdkOutputDir: string;
      manifestPath?: string;
      assetOutdir?: string;
      bucketsChosenByCdkd?: boolean;
      recognizedImageDestinations?: ReadonlySet<string>;
      repositoriesToEnsure?: ReadonlySet<string>;
    }
  ): string[] {
    const cdkOutputDir = options.cdkOutputDir;
    const assetOutdir = options.assetOutdir ?? cdkOutputDir;
    const prefix = options.nodePrefix || '';
    const redirect = options.redirect;
    const warnBuckets = options.bucketsChosenByCdkd !== true;
    const nodeIds: string[] = [];

    const fileAssets = publishableFileAssetEntries(manifest, options.manifestPath).map(
      ([hash, asset]) => [hash, redirect ? redirectFileAsset(asset, redirect) : asset] as const
    );
    for (const [hash, asset] of fileAssets) {
      // Judge after the redirect so cdkd-managed targets stay silent; warn, never refuse (custom
      // bootstrap is legitimate).
      for (const dest of warnBuckets ? Object.values(asset.destinations) : []) {
        // Use the destination's own region (cross-region ones are not redirected); if flattening
        // dest.region, do it in both substitution and shape check.
        const destRegion = dest.region ?? options.region;
        const name = flattenAssetPlaceholders(dest.bucketName, options.accountId, destRegion);
        warnUnrecognizedAssetDestination({
          kind: 'bucket',
          name,
          recognized:
            isDefaultBootstrapBucketName(name, options.accountId, destRegion) ||
            (redirect !== undefined && [...redirect.buckets.values()].includes(name)),
        });
      }
      const nodeId = `asset-publish:${prefix}file:${hash}`;
      graph.addNode({
        id: nodeId,
        type: 'asset-publish',
        dependencies: new Set(),
        state: 'pending',
        data: {
          kind: 'file',
          hash,
          asset,
          cdkOutputDir,
          assetOutdir,
          accountId: options.accountId,
          region: options.region,
        } satisfies FileAssetNodeData,
      });
      nodeIds.push(nodeId);
    }

    for (const [hash, rawAsset] of Object.entries(manifest.dockerImages || {})) {
      refuseDockerAssetUnderAwsEmulator(rawAsset.displayName || hash);
      const asset = redirect ? redirectDockerAsset(rawAsset, redirect) : rawAsset;
      for (const dest of Object.values(asset.destinations)) {
        // Use the destination's own region; if flattening dest.region, do it in both substitution
        // and shape check.
        const destRegion = dest.region ?? options.region;
        const name = flattenAssetPlaceholders(dest.repositoryName, options.accountId, destRegion);
        warnUnrecognizedAssetDestination({
          kind: 'repository',
          name,
          recognized:
            isDefaultBootstrapRepoName(name, options.accountId, destRegion) ||
            options.recognizedImageDestinations?.has(imageDestinationKey(name, dest.imageTag)) ===
              true ||
            (redirect !== undefined && [...redirect.repos.values()].includes(name)),
        });
      }
      const localTag = `cdkd-asset-${hash}`;
      const buildNodeId = `asset-build:${prefix}docker:${hash}`;
      const publishNodeId = `asset-publish:${prefix}docker:${hash}`;

      graph.addNode({
        id: buildNodeId,
        type: 'asset-build',
        dependencies: new Set(),
        state: 'pending',
        data: {
          kind: 'docker-build',
          hash,
          asset,
          cdkOutputDir,
          assetOutdir,
          localTag,
        } satisfies DockerBuildNodeData,
      });

      graph.addNode({
        id: publishNodeId,
        type: 'asset-publish',
        dependencies: new Set([buildNodeId]),
        state: 'pending',
        data: {
          kind: 'docker-publish',
          asset,
          accountId: options.accountId,
          region: options.region,
          localTag,
          ...(Object.values(asset.destinations).some((d) =>
            options.repositoriesToEnsure?.has(d.repositoryName)
          ) && { ensureRepository: true as const }),
        } satisfies DockerPublishNodeData,
      });

      nodeIds.push(publishNodeId);
    }

    this.logger.debug(
      `Added ${fileAssets.length} file + ${Object.keys(manifest.dockerImages || {}).length} docker asset(s) to graph`
    );

    return nodeIds;
  }

  async executeNode(node: WorkNode): Promise<void> {
    const data = node.data as AssetNodeData;

    if (data.kind === 'file') {
      await this.filePublisher.publish(
        data.hash,
        data.asset,
        data.cdkOutputDir,
        data.accountId,
        data.region,
        data.assetOutdir,
        this.lookup
      );
    } else if (data.kind === 'docker-build') {
      await this.dockerPublisher.build(
        data.asset,
        data.cdkOutputDir,
        data.localTag,
        data.assetOutdir
      );
    } else if (data.kind === 'docker-publish') {
      await this.dockerPublisher.push(
        data.asset,
        data.accountId,
        data.region,
        data.localTag,
        data.ensureRepository === true
      );
    }

    this.logger.debug(`✅ ${node.id}`);
  }

  async publishFromManifest(
    manifestPath: string,
    options: AssetPublisherOptions = {}
  ): Promise<void> {
    try {
      this.logger.debug('Loading asset manifest:', manifestPath);

      const region = options.region || process.env['AWS_REGION'] || 'us-east-1';
      let accountId = options.accountId;

      if (!accountId) {
        const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
        const stsClient = new STSClient({ ...ambientClientDefaults(), region });
        const identity = await stsClient.send(new GetCallerIdentityCommand({}));
        accountId = identity.Account!;
        stsClient.destroy();
      }

      const graph = new WorkGraph();
      const nodeIds = this.addAssetsToGraph(graph, manifestPath, {
        accountId,
        region,
        ...(options.profile && { profile: options.profile }),
        ...(options.redirect && { redirect: options.redirect }),
      });

      if (nodeIds.length === 0) {
        this.logger.debug('No assets to publish');
        return;
      }

      await graph.execute(
        {
          'asset-build': options.imageBuildConcurrency ?? 4,
          'asset-publish': options.assetPublishConcurrency ?? 8,
          stack: 0,
        },
        (node) => this.executeNode(node)
      );

      this.logger.debug('✅ All assets published successfully');
    } catch (error) {
      if (error instanceof AssetError) {
        throw error;
      }
      const err = error as Record<string, unknown>;
      const message = stringifyValue(err['message'] || err['name'] || error);
      const code = stringifyValue(err['Code'] || err['code'] || err['name'] || '');
      const detail = code ? `${code}: ${message}` : message;
      throw new AssetError(
        `Asset publishing failed: ${detail}`,
        error instanceof Error ? error : undefined
      );
    }
  }

  hasAssets(manifestPath: string): boolean {
    try {
      const content = readFileSync(manifestPath, 'utf-8');
      const manifest = JSON.parse(content) as AssetManifest;
      const fileCount = Object.keys(manifest.files || {}).length;
      const dockerCount = Object.keys(manifest.dockerImages || {}).length;
      return fileCount + dockerCount > 0;
    } catch {
      this.logger.warn('Failed to check assets');
      return false;
    }
  }
}
