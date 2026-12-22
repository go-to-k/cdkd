import { extname } from 'node:path';
import type { AssetManifest, DockerImageAssetSource, FileAsset } from '../types/assets.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { MetadataEntry } from '../types/assembly.js';
import type { AssetMode } from './asset-storage/marker.js';
import { AssetError } from '../utils/error-handler.js';
import { derivePartitionAndUrlSuffix } from '../utils/aws-partition.js';
import { displayIdent } from '../utils/display-safe.js';
import { lookupCdkToolkitBucket } from './cdk-toolkit-bucket.js';
import {
  ASSET_SUPPORT_VERSION,
  getCdkdAssetBucketName,
  getCdkdContainerRepoName,
} from './asset-storage/names.js';
import { nullPrototypeRecord } from '../utils/own-keys.js';
import { injectiveKey } from '../state/record-keys.js';
import {
  createLazyAssetModeContext,
  loadPublishableAssetManifest,
  type LazyAssetModeContext,
  type LazyAssetModeOptions,
} from './asset-redirect.js';
import type { StackInfo } from '../synthesis/assembly-reader.js';

const LEGACY_DESTINATION_ID = 'legacy-synthesizer';

export const LEGACY_ASSET_METADATA_TYPE = 'aws:cdk:asset';

export const ASSET_PREFIX_SEPARATOR = '||';

export interface LegacyFileAssetEntry {
  packaging: 'file' | 'zip';
  id: string;
  path: string;
  sourceHash: string;
  s3BucketParameter: string;
  s3KeyParameter: string;
  artifactHashParameter: string;
}

export interface LegacyContainerImageAssetEntry {
  packaging: 'container-image';
  id: string;
  path: string;
  sourceHash: string;
  imageNameParameter?: string;
  repositoryName?: string;
  imageTag?: string;
  buildArgs?: Record<string, string>;
  buildContexts?: Record<string, string>;
  buildSecrets?: Record<string, string>;
  buildSsh?: string;
  target?: string;
  file?: string;
  networkMode?: string;
  platform?: string;
  outputs?: string[];
  cacheFrom?: DockerImageAssetSource['cacheFrom'];
  cacheTo?: DockerImageAssetSource['cacheTo'];
  cacheDisabled?: boolean;
}

export type LegacyAssetEntry =
  | LegacyFileAssetEntry
  | LegacyContainerImageAssetEntry
  | ({ packaging: string } & Record<string, unknown>);

export interface LegacyStackAssets {
  entries: LegacyAssetEntry[];
  assemblyDir: string;
}

export function legacyAssetEntriesFromMetadata(
  metadata: Record<string, MetadataEntry[]>
): LegacyAssetEntry[] {
  const entries: LegacyAssetEntry[] = [];
  for (const list of Object.values(metadata)) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (entry?.type !== LEGACY_ASSET_METADATA_TYPE) continue;
      const data = entry.data as unknown;
      if (data === null || typeof data !== 'object' || Array.isArray(data)) continue;
      entries.push(data as LegacyAssetEntry);
    }
  }
  return entries;
}

export function legacyEntriesNeedFileBucket(entries: readonly LegacyAssetEntry[]): boolean {
  return entries.some((e) => e.packaging === 'file' || e.packaging === 'zip');
}

export interface LegacyAssetPlan {
  manifest: AssetManifest;
  parameters: Record<string, string>;
  repositoriesToEnsure: Set<string>;
  recognizedImageDestinations: Set<string>;
}

export function imageDestinationKey(repositoryName: string, imageTag: string): string {
  return injectiveKey(repositoryName, imageTag);
}

export const LEGACY_DEFAULT_IMAGE_REPOSITORY = 'aws-cdk/assets';

function entryLabel(entry: LegacyAssetEntry): string {
  const id = (entry as Record<string, unknown>)['id'];
  return typeof id === 'string' ? id : '<no id>';
}

function requireString(entry: LegacyAssetEntry, field: string): string {
  const value = (entry as Record<string, unknown>)[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new AssetError(
      `Invalid LegacyStackSynthesizer asset metadata: field ${displayIdent(field)} ` +
        `is missing or not a string in asset ${displayIdent(entryLabel(entry))}`
    );
  }
  return value;
}

/** With `rootKeys`, keys sit at the bucket root so `cdkd gc`'s content-hash pass recognises them. */
export function buildLegacyAssetPlan(
  entries: readonly LegacyAssetEntry[],
  target: {
    fileBucket: string | undefined;
    accountId: string;
    region: string;
    rootKeys?: boolean;
  }
): LegacyAssetPlan {
  const files = nullPrototypeRecord<FileAsset>();
  const dockerImages: AssetManifest['dockerImages'] = nullPrototypeRecord();
  const parameters = nullPrototypeRecord<string>();
  const repositoriesToEnsure = new Set<string>();
  const recognizedImageDestinations = new Set<string>();

  for (const entry of entries) {
    switch (entry.packaging) {
      case 'zip':
      case 'file': {
        const id = requireString(entry, 'id');
        const sourceHash = requireString(entry, 'sourceHash');
        const assetPath = requireString(entry, 'path');
        const s3BucketParameter = requireString(entry, 's3BucketParameter');
        const s3KeyParameter = requireString(entry, 's3KeyParameter');
        const artifactHashParameter = requireString(entry, 'artifactHashParameter');
        const bucketName = target.fileBucket;
        if (bucketName === undefined) {
          throw new Error('buildLegacyAssetPlan: a file asset needs fileBucket');
        }
        const extension = entry.packaging === 'zip' ? '.zip' : extname(assetPath);
        const baseName = `${sourceHash}${extension}`;
        const s3Prefix = target.rootKeys ? '' : id === sourceHash ? 'assets/' : `assets/${id}/`;
        files[sourceHash] = {
          displayName: id,
          source: { path: assetPath, packaging: entry.packaging },
          destinations: {
            [LEGACY_DESTINATION_ID]: {
              bucketName,
              objectKey: `${s3Prefix}${baseName}`,
              region: target.region,
            },
          },
        };
        parameters[s3BucketParameter] = bucketName;
        parameters[s3KeyParameter] = `${s3Prefix}${ASSET_PREFIX_SEPARATOR}${baseName}`;
        parameters[artifactHashParameter] = sourceHash;
        break;
      }
      case 'container-image': {
        const image = entry as LegacyContainerImageAssetEntry;
        const id = requireString(entry, 'id');
        const sourceHash = requireString(entry, 'sourceHash');
        const directory = requireString(entry, 'path');
        if (!image.imageNameParameter && (!image.repositoryName || !image.imageTag)) {
          throw new AssetError(
            'Invalid Docker image asset configuration: "repositoryName" and "imageTag" ' +
              `are required when "imageNameParameter" is left out (asset ${displayIdent(id)})`
          );
        }
        const repositoryName =
          image.repositoryName ?? 'cdk/' + id.replace(/[:/]/g, '-').toLowerCase();
        const imageTag = image.imageTag ?? sourceHash;
        const source: DockerImageAssetSource = {
          directory,
          ...(image.buildArgs && { dockerBuildArgs: image.buildArgs }),
          ...(image.buildContexts && { dockerBuildContexts: image.buildContexts }),
          ...(image.buildSecrets && { dockerBuildSecrets: image.buildSecrets }),
          ...(image.buildSsh && { dockerBuildSsh: image.buildSsh }),
          ...(image.target && { dockerBuildTarget: image.target }),
          ...(image.file && { dockerFile: image.file }),
          ...(image.networkMode && { networkMode: image.networkMode }),
          ...(image.platform && { platform: image.platform }),
          ...(image.outputs && { dockerOutputs: image.outputs }),
          ...(image.cacheFrom && { cacheFrom: image.cacheFrom }),
          ...(image.cacheTo && { cacheTo: image.cacheTo }),
          ...(image.cacheDisabled && { cacheDisabled: true }),
        };
        dockerImages[sourceHash] = {
          displayName: id,
          source,
          destinations: {
            [LEGACY_DESTINATION_ID]: {
              repositoryName,
              imageTag,
              region: target.region,
            },
          },
        };
        repositoriesToEnsure.add(repositoryName);
        if (repositoryName === LEGACY_DEFAULT_IMAGE_REPOSITORY && imageTag === sourceHash) {
          recognizedImageDestinations.add(imageDestinationKey(repositoryName, imageTag));
        }
        if (image.imageNameParameter) {
          const { urlSuffix } = derivePartitionAndUrlSuffix(target.region);
          parameters[image.imageNameParameter] =
            `${target.accountId}.dkr.ecr.${target.region}.${urlSuffix}/${repositoryName}:${imageTag}`;
        }
        break;
      }
      default: {
        const packaging: unknown = (entry as { packaging?: unknown }).packaging;
        throw new AssetError(
          `Unsupported packaging type: ${displayIdent(typeof packaging === 'string' ? packaging : JSON.stringify(packaging))} in a ` +
            'LegacyStackSynthesizer asset. cdkd publishes file, zip and container-image assets.'
        );
      }
    }
  }

  return {
    manifest: { version: 'legacy-synthesizer', files, dockerImages },
    parameters: { ...parameters },
    repositoriesToEnsure,
    recognizedImageDestinations,
  };
}

export function legacyPlanAssetCount(plan: LegacyAssetPlan): number {
  return Object.keys(plan.manifest.files).length + Object.keys(plan.manifest.dockerImages).length;
}

/** Bound as `Default` in the in-memory template only; never enters cdkd state. */
export function bindLegacyAssetParameters(
  template: CloudFormationTemplate,
  parameters: Record<string, string>
): number {
  const declared = template.Parameters;
  if (!declared) return 0;
  let bound = 0;
  for (const [name, value] of Object.entries(parameters)) {
    if (!Object.hasOwn(declared, name)) continue;
    const decl = declared[name];
    if (decl === null || typeof decl !== 'object') continue;
    decl.Default = value;
    bound++;
  }
  return bound;
}

export function predictedAutoCreatedAssetMode(accountId: string, region: string): AssetMode {
  return {
    mode: 'cdkd-assets',
    marker: {
      assetBucket: getCdkdAssetBucketName(accountId, region),
      containerRepo: getCdkdContainerRepoName(accountId, region),
      assetSupportVersion: ASSET_SUPPORT_VERSION,
      createdAt: new Date(0).toISOString(),
    },
  };
}

const toolkitBucketCache = new Map<string, Promise<string>>();

export function resetLegacyToolkitBucketCache(): void {
  toolkitBucketCache.clear();
}

export async function prepareLegacyStackAssets(
  stack: Pick<StackInfo, 'stackName' | 'template' | 'legacyAssets' | 'assetManifestPath'>,
  opts: {
    assetMode: AssetMode | (() => Promise<AssetMode>);
    accountId: string;
    region: string;
  }
): Promise<LegacyAssetPlan | undefined> {
  const legacy = stack.legacyAssets;
  if (!legacy || legacy.entries.length === 0) return undefined;
  if (stack.assetManifestPath && loadPublishableAssetManifest(stack.assetManifestPath)) {
    throw new AssetError(
      `Stack ${displayIdent(stack.stackName)} carries both an asset manifest and ` +
        'LegacyStackSynthesizer asset metadata (aws:cdk:asset). No aws-cdk-lib synthesizer ' +
        'writes both; cdkd refuses rather than publish only one of the two sets.'
    );
  }
  let fileBucket: string | undefined;
  let rootKeys = false;
  if (legacyEntriesNeedFileBucket(legacy.entries)) {
    const assetMode =
      typeof opts.assetMode === 'function' ? await opts.assetMode() : opts.assetMode;
    if (assetMode.mode === 'cdkd-assets') {
      fileBucket = assetMode.marker.assetBucket;
      rootKeys = true;
    } else {
      const key = injectiveKey(opts.accountId, opts.region);
      let pending = toolkitBucketCache.get(key);
      if (!pending) {
        pending = lookupCdkToolkitBucket(opts.region, opts.accountId);
        // A failed lookup must not stay memoized.
        pending.catch(() => toolkitBucketCache.delete(key));
        toolkitBucketCache.set(key, pending);
      }
      fileBucket = await pending;
    }
  }
  const plan = buildLegacyAssetPlan(legacy.entries, {
    fileBucket,
    accountId: opts.accountId,
    region: opts.region,
    rootKeys,
  });
  bindLegacyAssetParameters(stack.template, plan.parameters);
  return plan;
}

/** The template parameters the deploy binds for this stack's legacy assets. */
export function legacyAssetParameterNames(stack: Pick<StackInfo, 'legacyAssets'>): Set<string> {
  return new Set(
    (stack.legacyAssets?.entries ?? []).flatMap((entry) =>
      ['s3BucketParameter', 's3KeyParameter', 'artifactHashParameter', 'imageNameParameter']
        .map((key) => (entry as unknown as Record<string, unknown>)[key])
        .filter((name): name is string => typeof name === 'string')
    )
  );
}

export function createLegacyAssetParameterBinder(
  context: LazyAssetModeContext
): (
  stack: Pick<StackInfo, 'stackName' | 'template' | 'legacyAssets' | 'assetManifestPath'>,
  region: string,
  override?: { assetMode: AssetMode }
) => Promise<AssetMode | undefined> {
  return async (stack, region, override) => {
    if (!stack.legacyAssets) return undefined;
    const accountId = await context.accountId();
    let resolved: AssetMode | undefined;
    await prepareLegacyStackAssets(stack, {
      assetMode: async () =>
        (resolved = override?.assetMode ?? (await context.resolveMode(region))),
      accountId,
      region,
    });
    return resolved;
  };
}

export async function bindLegacyStackAssetParameters(
  stack: Pick<StackInfo, 'stackName' | 'template' | 'legacyAssets' | 'assetManifestPath'>,
  region: string,
  opts: Omit<LazyAssetModeOptions, 'suppressLegacyNotice'>
): Promise<void> {
  if (!stack.legacyAssets) return;
  const context = createLazyAssetModeContext({ ...opts, suppressLegacyNotice: true });
  await createLegacyAssetParameterBinder(context)(stack, region);
}
