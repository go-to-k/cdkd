import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { AwsEmulatorWorkload } from 'cdk-local/internal';
import { getLogger } from '../../../utils/logger.js';
import { readCdkPathOrUndefined } from '../../cdk-path.js';
import { explicitRoleArnOrThrow } from '../../../utils/role-arn.js';
import {
  assetPathDirs,
  type ResolvedImageLambda,
  type ResolvedLambda,
  type ResolvedLambdaLayer,
  type ResolvedZipLambda,
} from '../../../local/lambda-resolver.js';
import { materializeLayerFromArn } from '../../../local/layer-arn-materializer.js';
import { copyLayerTreeLastWins, layerAssetDirectory } from '../../../local/layer-tree-copy.js';
import {
  resolveRuntimeCodeMountPath,
  resolveRuntimeFileExtension,
  resolveRuntimeImage,
} from '../../../local/runtime-image.js';
import { pullImage } from '../../../local/docker-runner.js';
import { architectureToPlatform } from '../../../local/docker-image-builder.js';
import {
  AssetManifestLoader,
  getDockerImageBySourceHash,
} from '../../../assets/asset-manifest-loader.js';
import { materializeInlineCode } from './inline-code.js';
import { type LocalInvokeOptions } from './types.js';

export type ZipImagePlanOptions = Pick<LocalInvokeOptions, 'pull' | 'layerRoleArn'>;

export interface ImagePlan {
  image: string;
  mounts: { hostPath: string; containerPath: string; readOnly?: boolean }[];
  extraMounts: { hostPath: string; containerPath: string; readOnly?: boolean }[];
  cmd: string[];
  platform?: string;
  entryPoint?: string[];
  workingDir?: string;
  inlineTmpDir?: string;
  layersTmpDir?: string;
  layerArnTmpDirs?: string[];
  tmpfs?: { target: string; sizeMb: number };
}

export async function resolveZipImagePlan(
  lambda: ResolvedZipLambda,
  options: ZipImagePlanOptions
): Promise<ImagePlan> {
  let inlineTmpDir: string | undefined;
  let codeDir = lambda.codePath;
  if (codeDir === null) {
    inlineTmpDir = materializeInlineCode(
      lambda.handler,
      lambda.inlineCode ?? '',
      resolveRuntimeFileExtension(lambda.runtime)
    );
    codeDir = inlineTmpDir;
  }

  const image = resolveRuntimeImage(lambda.runtime);

  let layerPlan: Awaited<ReturnType<typeof materializeLambdaLayersIncludingArns>>;
  try {
    // Pull inside the `try`, so a failed pull does not leave the inline-code tmpdir behind.
    await pullImage(image, options.pull === false);
    layerPlan = await materializeLambdaLayersIncludingArns(lambda.layers, options, {
      logicalId: lambda.logicalId,
      cdkPath: readCdkPathOrUndefined(lambda.resource),
    });
  } catch (error) {
    if (inlineTmpDir !== undefined) rmSync(inlineTmpDir, { recursive: true, force: true });
    throw error;
  }

  const containerCodePath = resolveRuntimeCodeMountPath(lambda.runtime);

  const tmpfs = resolveTmpfsForLambda(lambda);

  return {
    image,
    mounts: [{ hostPath: codeDir, containerPath: containerCodePath, readOnly: true }],
    extraMounts: layerPlan.mount ? [layerPlan.mount] : [],
    cmd: [lambda.handler],
    // Without `--platform`, a `provided.*` bootstrap fails on an arch-mismatched host.
    platform: architectureToPlatform(lambda.architecture),
    ...(inlineTmpDir !== undefined && { inlineTmpDir }),
    ...(layerPlan.tmpDir !== undefined && { layersTmpDir: layerPlan.tmpDir }),
    ...(layerPlan.extraTmpDirs.length > 0 && { layerArnTmpDirs: layerPlan.extraTmpDirs }),
    ...(tmpfs !== undefined && { tmpfs }),
  };
}

export async function materializeLambdaLayersIncludingArns(
  layers: ResolvedLambdaLayer[],
  options: ZipImagePlanOptions,
  workload?: AwsEmulatorWorkload
): Promise<{
  mount?: { hostPath: string; containerPath: string; readOnly: boolean };
  tmpDir?: string;
  extraTmpDirs: string[];
}> {
  const extraTmpDirs: string[] = [];
  const flat: { logicalId: string; assetPath: string }[] = [];
  try {
    for (const layer of layers) {
      if (layer.kind === 'asset') {
        const asset = await layerAssetDirectory(layer.assetPath);
        if (asset.tmpDir !== undefined) extraTmpDirs.push(asset.tmpDir);
        flat.push({ logicalId: layer.logicalId, assetPath: asset.dir });
        continue;
      }
      const dir = await materializeLayerFromArn(layer, {
        ...(workload && { workload }),
        // An empty `--layer-role-arn ""` must be refused: cdk-local reads `roleArn` by truthiness
        // and would pull as the caller.
        ...(options.layerRoleArn !== undefined && {
          roleArn: explicitRoleArnOrThrow('--layer-role-arn', options.layerRoleArn),
        }),
      });
      extraTmpDirs.push(dir);
      flat.push({ logicalId: layer.arn, assetPath: dir });
    }
    const plan = materializeLambdaLayers(flat);
    return { ...plan, extraTmpDirs };
  } catch (error) {
    for (const dir of extraTmpDirs) rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export function resolveTmpfsForLambda(
  lambda: ResolvedLambda
): { target: string; sizeMb: number } | undefined {
  if (lambda.ephemeralStorageMb === undefined) return undefined;
  const logger = getLogger();
  if (lambda.kind === 'image') {
    logger.info(
      `Lambda ${lambda.logicalId}: capping /tmp at ${lambda.ephemeralStorageMb} MiB via --tmpfs (overlays any base-image /tmp content)`
    );
  } else {
    logger.debug(
      `Lambda ${lambda.logicalId}: applying EphemeralStorage cap via --tmpfs /tmp:size=${lambda.ephemeralStorageMb}m`
    );
  }
  return { target: '/tmp', sizeMb: lambda.ephemeralStorageMb };
}

/** Docker rejects two mounts at `/opt`, so layers are merged in template order (last wins). */
export function materializeLambdaLayers(layers: { logicalId: string; assetPath: string }[]): {
  mount?: { hostPath: string; containerPath: string; readOnly: boolean };
  tmpDir?: string;
} {
  if (layers.length === 0) return {};
  if (layers.length === 1) {
    return {
      mount: { hostPath: layers[0]!.assetPath, containerPath: '/opt', readOnly: true },
    };
  }
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'cdkd-local-invoke-layers-'));
  try {
    for (const layer of layers) {
      // Use this helper, not bare `cpSync`: mode bits and verbatim symlinks must survive.
      copyLayerTreeLastWins(layer.assetPath, tmpDir);
    }
  } catch (error) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw error;
  }
  return {
    mount: { hostPath: tmpDir, containerPath: '/opt', readOnly: true },
    tmpDir,
  };
}

export async function resolveLocalBuildPlan(lambda: ResolvedImageLambda): Promise<
  | {
      asset: { source: import('../../../types/assets.js').DockerImageAssetSource };
      cdkOutDir: string;
      assetOutdir: string;
    }
  | undefined
> {
  const manifestPath = lambda.stack.assetManifestPath;
  if (!manifestPath) return undefined;
  const { manifestDir: cdkOutDir, assetOutdir } = assetPathDirs(lambda.stack);

  const loader = new AssetManifestLoader();
  const manifest = await loader.loadStackManifest(lambda.stack, cdkOutDir);
  if (!manifest) return undefined;

  const entry = getDockerImageBySourceHash(manifest, lambda.imageUri);
  if (!entry) return undefined;
  return { asset: entry.asset, cdkOutDir, assetOutdir };
}
