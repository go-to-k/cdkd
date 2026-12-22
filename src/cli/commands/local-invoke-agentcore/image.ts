import { existsSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { getLogger } from '../../../utils/logger.js';
import { readCdkPathOrUndefined } from '../../cdk-path.js';
import { displayIdent, displaySafe } from '../../../utils/display-safe.js';
import { displayAssemblyPath } from '../../../utils/assembly-path.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import {
  emulatorDefaultRegion,
  namedEnvAwsRegion,
} from '../../../utils/emulator-default-region.js';
import { CdkdError } from '../../../utils/error-handler.js';
import type { LocalStateProvider, LocalStateRecord } from 'cdk-local';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import { getEmbedConfig } from 'cdk-local';
import {
  type AgentCoreCodeArtifact,
  type ResolvedAgentCoreRuntime,
} from '../../../local/agentcore-resolver.js';
import { buildAgentCoreCodeImage } from '../../../local/agentcore-code-build.js';
import { downloadAndExtractS3Bundle } from '../../../local/agentcore-s3-bundle.js';
import {
  substituteAgainstStateAsync,
  type SubstitutionContext,
} from '../../../local/state-resolver.js';
import {
  derivePseudoParametersFromRegion,
  type ImageResolutionContext,
} from '../../../local/intrinsic-image.js';
import { pullImage } from '../../../local/docker-runner.js';
import { buildContainerImage } from '../../../local/docker-image-builder.js';
import { parseEcrUri, pullEcrImage } from '../../../local/ecr-puller.js';
import { producerSecretCheckOf } from '../../../local/cross-stack-secrets.js';
import { watchResolved } from '../../../local/cross-stack-watch.js';
import { readBackStateAttributes } from '../../../local/state-attribute-readback.js';
import {
  AssetManifestLoader,
  getDockerImageBySourceHash,
} from '../../../assets/asset-manifest-loader.js';
import type { FileAsset } from '../../../types/assets.js';
import {
  assumeRoleFallbackWarning,
  resolveAssumeRoleArn,
  assumeAgentCoreExecutionRole,
} from './env.js';
import { platformToArchitecture } from './output.js';
import type { LocalInvokeAgentCoreOptions } from './types.js';
import { withDeployedStackName } from '../local-state-source.js';
import { realAwsException, stateRecordProvenance } from '../../../local/local-aws-wiring.js';
import {
  agentCoreFallsBackToRunPseudo,
  agentCoreImagePseudoParameters,
  agentCoreRunNeedsAccount,
  createAgentCoreAccountLookup,
  type AgentCoreImageContext,
} from './image-pseudo.js';

/**
 * `assemblyDir` (not `options.output`) bounds asset paths: `-a <pre-synthesized dir>` ignores
 * `--output`.
 */
export async function resolveAgentCoreImage(
  resolved: ResolvedAgentCoreRuntime,
  options: LocalInvokeAgentCoreOptions,
  assemblyDir: string,
  platform: string,
  loaded?: LocalStateRecord
): Promise<string> {
  const logger = getLogger();
  const architecture = platformToArchitecture(platform);

  if (resolved.codeArtifact) {
    return resolveAgentCoreCodeImage(
      resolved,
      resolved.codeArtifact,
      options,
      architecture,
      assemblyDir,
      loaded
    );
  }

  const containerUri = resolved.containerUri;
  if (containerUri === undefined) {
    throw new CdkdError(
      `AgentCore Runtime '${resolved.logicalId}' has neither a container image nor a code artifact to run.`,
      'LOCAL_INVOKE_AGENTCORE_NO_ARTIFACT'
    );
  }

  const manifestPath = resolved.stack.assetManifestPath;
  if (manifestPath) {
    const cdkOutDir = dirname(manifestPath);
    const loader = new AssetManifestLoader();
    const manifest = await loader.loadStackManifest(resolved.stack, cdkOutDir);
    if (manifest) {
      const entry = getDockerImageBySourceHash(manifest, containerUri);
      if (entry) {
        return buildContainerImage(entry.asset, cdkOutDir, {
          assetOutdir: assemblyDir,
          architecture,
          noBuild: options.build === false,
          workload: {
            logicalId: resolved.logicalId,
            cdkPath: readCdkPathOrUndefined(resolved.resource),
          },
        });
      }
    }
  }

  if (parseEcrUri(containerUri)) {
    logger.info(`Pulling agent image from ECR: ${containerUri}`);
    return pullEcrImage(containerUri, {
      workload: {
        logicalId: resolved.logicalId,
        cdkPath: readCdkPathOrUndefined(resolved.resource),
      },
      skipPull: options.pull === false,
      ...(options.region !== undefined && { region: options.region }),
      ...(options.ecrRoleArn !== undefined && { ecrRoleArn: options.ecrRoleArn }),
      ...(options.profile !== undefined && { profile: options.profile }),
    });
  }

  await pullImage(containerUri, options.pull === false);
  return containerUri;
}

async function resolveAgentCoreCodeImage(
  resolved: ResolvedAgentCoreRuntime,
  code: AgentCoreCodeArtifact,
  options: LocalInvokeAgentCoreOptions,
  architecture: 'x86_64' | 'arm64',
  assemblyDir: string,
  loaded?: LocalStateRecord
): Promise<string> {
  if (code.s3Source) {
    return resolveAgentCoreCodeImageFromS3(
      resolved,
      code,
      code.s3Source,
      options,
      architecture,
      loaded
    );
  }

  const manifestPath = resolved.stack.assetManifestPath;
  if (!manifestPath) {
    throw new CdkdError(
      `AgentCore Runtime '${resolved.logicalId}' uses a code artifact, but its stack has no asset ` +
        `manifest in cdk.out to read the bundle source from.`,
      'LOCAL_INVOKE_AGENTCORE_CODE_NO_MANIFEST'
    );
  }
  const cdkOutDir = dirname(manifestPath);
  const loader = new AssetManifestLoader();
  const manifest = await loader.loadStackManifest(resolved.stack, cdkOutDir);
  const fileAssets = manifest ? loader.getFileAssets(manifest, manifestPath) : undefined;
  // Manifest `files` are keyed by source hash, which may differ from the destination objectKey
  // hash.
  const asset = fileAssets
    ? (fileAssets.get(code.codeAssetHash) ??
      findFileAssetByObjectKey(fileAssets, code.codeAssetHash))
    : undefined;
  if (!asset) {
    // cdkd-raw-beside-safe: `getEmbedConfig().cliName` is this binary's own
    // configured name, not a value the assembly or the user supplies.
    throw new CdkdError(
      `AgentCore Runtime ${displayIdent(resolved.logicalId)} code bundle (asset ${displaySafe(code.codeAssetHash)}) was not found ` +
        `in the cdk.out asset manifest. ${getEmbedConfig().cliName} invoke-agentcore runs a local from-source ` +
        `build of a fromCodeAsset bundle — re-synthesize the app so the asset is staged in cdk.out and retry. ` +
        `(A fromS3 bundle is downloaded from S3 instead; this runtime has no literal Code.S3.Bucket.)`,
      'LOCAL_INVOKE_AGENTCORE_CODE_ASSET_NOT_FOUND'
    );
  }
  // Contain to the assembly root, not `cdkOutDir`: a Stage's assets sit legitimately in
  // `../asset.<hash>`.
  const sourceDir = loader.getAssetSourcePath(cdkOutDir, asset, {
    assetOutdir: assemblyDir,
    sink: 'read that directory and build a local image from it',
  });
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new CdkdError(
      `AgentCore Runtime ${displayIdent(resolved.logicalId)} code bundle source ${displayAssemblyPath(sourceDir)} does not exist or is not a ` +
        `directory. Re-synthesize the app and retry.`,
      'LOCAL_INVOKE_AGENTCORE_CODE_SOURCE_MISSING'
    );
  }
  return buildAgentCoreCodeImage({
    sourceDir,
    runtime: code.runtime,
    entryPoint: code.entryPoint,
    architecture,
    noBuild: options.build === false,
  });
}

export async function resolveAgentCoreCodeImageFromS3(
  resolved: ResolvedAgentCoreRuntime,
  code: AgentCoreCodeArtifact,
  s3Source: NonNullable<AgentCoreCodeArtifact['s3Source']>,
  options: LocalInvokeAgentCoreOptions,
  architecture: 'x86_64' | 'arm64',
  loaded: LocalStateRecord | undefined
): Promise<string> {
  const logger = getLogger();
  if (typeof s3Source.bucket !== 'string' || s3Source.bucket.length === 0) {
    throw new CdkdError(
      `AgentCore Runtime '${resolved.logicalId}' fromS3 bundle reached the image step with no literal bucket. ` +
        `This is a cdkd bug — please report it.`,
      'LOCAL_INVOKE_AGENTCORE_FROMS3_BUCKET_UNRESOLVED'
    );
  }
  const location = {
    bucket: s3Source.bucket,
    key: s3Source.key,
    ...(s3Source.versionId !== undefined && { versionId: s3Source.versionId }),
  };
  const region = canonicalizeRegion(
    options.region ??
      options.stackRegion ??
      namedEnvAwsRegion() ??
      process.env['AWS_DEFAULT_REGION'] ??
      resolved.stack.region ??
      emulatorDefaultRegion()
  );

  const assumeRoleArn = resolveAssumeRoleArn(options, resolved, loaded);
  let credentials:
    | { accessKeyId: string; secretAccessKey: string; sessionToken: string }
    | undefined;
  if (assumeRoleArn) {
    try {
      credentials = await assumeAgentCoreExecutionRole(
        assumeRoleArn,
        region,
        options.emulateRoleVia
      );
    } catch (err) {
      logger.warn(
        assumeRoleFallbackWarning({
          assumeRoleArn,
          purpose: 'the fromS3 bundle download',
          error: err,
          profile: options.profile,
          fallbackWithoutProfile: 'the default credentials',
        })
      );
    }
  }

  const bucketJudged = (s3Source as JudgedS3Source).bucketJudged === true;
  let bundle: Awaited<ReturnType<typeof downloadAndExtractS3Bundle>>;
  try {
    bundle = await downloadAndExtractS3Bundle(location, {
      workload: {
        logicalId: resolved.logicalId,
        cdkPath: readCdkPathOrUndefined(resolved.resource),
      },
      ...(region !== undefined && { region }),
      ...(options.profile !== undefined && { profile: options.profile }),
      ...(credentials !== undefined && { credentials }),
      ...(bucketJudged && { redactBucket: true }),
    });
  } catch (err) {
    // `redactBucket` covers only cdk-local's own text; a relayed S3 AccessDenied can still name
    // the bucket ARN.
    if (bucketJudged) withholdBucketInError(err, location.bucket);
    throw err;
  }
  try {
    return await buildAgentCoreCodeImage({
      sourceDir: bundle.dir,
      runtime: code.runtime,
      entryPoint: code.entryPoint,
      architecture,
      noBuild: options.build === false,
    });
  } finally {
    await bundle.cleanup();
  }
}

function findFileAssetByObjectKey(
  fileAssets: Map<string, FileAsset>,
  hash: string
): FileAsset | undefined {
  const zip = `${hash}.zip`;
  for (const asset of fileAssets.values()) {
    const hit = Object.values(asset.destinations).some(
      (d) => d.objectKey === zip || d.objectKey.endsWith(`/${zip}`)
    );
    if (hit) return asset;
  }
  return undefined;
}

export interface JudgedS3Source {
  bucketJudged?: true;
}

const WITHHELD_BUCKET = '<cross-stack value withheld>';

function withholdBucketInError(err: unknown, bucket: string): void {
  if (!(err instanceof Error) || bucket.length === 0) return;
  const withhold = (text: string): string => {
    let out = text.split(bucket).join(WITHHELD_BUCKET);
    for (let k = bucket.length - 1; k > 0; k -= 1) {
      const cut = `${bucket.slice(0, k)}${TRUNCATION_MARK}`;
      if (out.includes(cut)) out = out.split(cut).join(`${WITHHELD_BUCKET}${TRUNCATION_MARK}`);
    }
    return out;
  };
  err.message = withhold(err.message);
  if (typeof err.stack === 'string') err.stack = withhold(err.stack);
}

const TRUNCATION_MARK = '[... truncated';

export async function resolveFromS3BucketIntrinsic(
  resolved: ResolvedAgentCoreRuntime,
  stateProvider: LocalStateProvider | undefined,
  loaded: LocalStateRecord | undefined,
  imageContext: ImageResolutionContext | undefined,
  options: { fromCfnStack?: string | boolean | undefined } = {}
): Promise<void> {
  const s3Source = resolved.codeArtifact?.s3Source;
  if (!s3Source || s3Source.bucketIntrinsic === undefined) return;
  if (s3Source.bucket !== undefined) return;

  if (!stateProvider || !loaded) {
    throw new CdkdError(
      `AgentCore Runtime '${resolved.logicalId}' fromS3 bundle's Code.S3.Bucket is an unresolved intrinsic ` +
        `(${describeIntrinsic(s3Source.bucketIntrinsic)}). ` +
        `Pass --from-state or --from-cfn-stack so its physical bucket name can be resolved against the deployed stack state.`,
      'LOCAL_INVOKE_AGENTCORE_FROMS3_BUCKET_INTRINSIC_NO_STATE'
    );
  }

  const subContext: SubstitutionContext = {
    resources: await readBackStateAttributes(
      stateProvider,
      imageContext?.stateResources ?? loaded.resources,
      [s3Source.bucketIntrinsic]
    ),
    consumerRegion: loaded.region,
  };
  subContext.pseudoParameters =
    imageContext?.pseudoParameters ??
    withDeployedStackName(
      derivePseudoParametersFromRegion(loaded.region),
      options,
      resolved.stack.stackName
    );
  const crossStackResolver = await stateProvider.buildCrossStackResolver(loaded.region);
  if (crossStackResolver) subContext.crossStackResolver = crossStackResolver;
  // A producer stack's secret can be the bucket name: use it, but never log it.
  const watched = watchResolved(subContext, producerSecretCheckOf(crossStackResolver));

  const result = await substituteAgainstStateAsync(s3Source.bucketIntrinsic, watched.context);
  if (result.kind !== 'literal') {
    throw new CdkdError(
      `Could not resolve AgentCore Runtime '${resolved.logicalId}' fromS3 Code.S3.Bucket intrinsic ` +
        `(${describeIntrinsic(s3Source.bucketIntrinsic)}) against the deployed stack state: ${result.reason}. ` +
        `Confirm the referenced resource / export exists in the deployed stack.`,
      'LOCAL_INVOKE_AGENTCORE_FROMS3_BUCKET_INTRINSIC_UNRESOLVED'
    );
  }
  if (typeof result.value !== 'string' || result.value.length === 0) {
    throw new CdkdError(
      `AgentCore Runtime '${resolved.logicalId}' fromS3 Code.S3.Bucket intrinsic resolved to a ` +
        `${typeof result.value} value, not a bucket name string. ` +
        `(${describeIntrinsic(s3Source.bucketIntrinsic)})`,
      'LOCAL_INVOKE_AGENTCORE_FROMS3_BUCKET_INTRINSIC_NOT_STRING'
    );
  }
  s3Source.bucket = result.value;
  if (watched.seen.producerSecret !== undefined) (s3Source as JudgedS3Source).bucketJudged = true;
  getLogger().info(
    watched.seen.producerSecret === undefined
      ? `Resolved fromS3 Code.S3.Bucket from state: ${describeIntrinsic(s3Source.bucketIntrinsic)} resolved to ${result.value}`
      : `Resolved fromS3 Code.S3.Bucket from state: ${describeIntrinsic(s3Source.bucketIntrinsic)} (a cross-stack value cdkd does not print: it holds a secret of the producer stack, or one cdkd could not check)`
  );
}

function describeIntrinsic(value: unknown): string {
  if (!value || typeof value !== 'object') return String(value);
  const obj = value as Record<string, unknown>;
  const key = Object.keys(obj)[0] ?? '?';
  const arg = obj[key];
  if (typeof arg === 'string') return `${key}:${arg}`;
  return key;
}

export async function buildAgentCoreImageContext(
  candidate: StackInfo,
  stateProvider: LocalStateProvider,
  options: LocalInvokeAgentCoreOptions,
  runtimeLogicalId?: string
): Promise<{ context: AgentCoreImageContext | undefined; loaded: LocalStateRecord | undefined }> {
  // Load state first: an env-agnostic stack has no synth region.
  const loaded = await stateProvider.load(candidate.stackName, candidate.region);
  const region = canonicalizeRegion(
    options.region ??
      namedEnvAwsRegion() ??
      process.env['AWS_DEFAULT_REGION'] ??
      candidate.region ??
      loaded?.region ??
      emulatorDefaultRegion()
  );

  const lookup = createAgentCoreAccountLookup(options, stateProvider.label);
  const accountId = agentCoreRunNeedsAccount(candidate, runtimeLogicalId, loaded?.resources)
    ? await lookup(realAwsException('STS'), region)
    : undefined;

  const context: AgentCoreImageContext = {};
  context.pseudoParameters = withDeployedStackName(
    derivePseudoParametersFromRegion(region, accountId),
    options,
    candidate.stackName
  );

  if (loaded) {
    context.stateResources = loaded.resources;
    const { realSideLogicalIds } = stateRecordProvenance(loaded);
    if (realSideLogicalIds !== undefined) context.imageRealSideLogicalIds = realSideLogicalIds;
    // A same-stack repository image builds from the record's region and side, never the run's.
    context.imagePseudoParameters = await agentCoreImagePseudoParameters(
      candidate,
      loaded,
      context.pseudoParameters,
      lookup,
      runtimeLogicalId
    );
    if (
      !context.pseudoParameters.accountId &&
      agentCoreFallsBackToRunPseudo(candidate, runtimeLogicalId, context)
    ) {
      context.pseudoParameters = withDeployedStackName(
        derivePseudoParametersFromRegion(region, await lookup(realAwsException('STS'), region)),
        options,
        candidate.stackName
      );
    }
    if (stateProvider.resolveTemplateSsmParameters) {
      const ssm = await stateProvider.resolveTemplateSsmParameters(candidate.template);
      if (Object.keys(ssm.values).length > 0) context.stateParameters = ssm.values;
      if (ssm.secureStringLogicalIds.length > 0) {
        context.stateSensitiveParameters = ssm.secureStringLogicalIds;
      }
    }
  }
  return { context, loaded: loaded ?? undefined };
}
