import {
  resolveContainerRegion,
  setContainerRegion,
  warnAwsEmulatorStateSourceHint,
} from '../../../local/local-aws-wiring.js';
import { mkdtempSync, rmSync } from 'node:fs';
import {
  firstUsableRegion,
  keysNotFromTemplate,
  keysOverriddenBy,
  resolveDynamicReferencesInEnv,
  withoutKeys,
  type AwsEmulatorWorkload,
} from 'cdk-local/internal';
import { createCallerDynamicReferenceResolver } from '../../../local/dynamic-reference.js';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { AssumeRoleOption } from '../../options.js';
import { getLogger } from '../../../utils/logger.js';
import { explicitRoleArnOrThrow } from '../../../utils/role-arn.js';
import { readCdkPathOrUndefined } from '../../cdk-path.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import {
  substituteEnvVarsFromState,
  type SubstitutionContext,
} from '../../../local/state-resolver.js';
import { copyLayerTreeLastWins, layerAssetDirectory } from '../../../local/layer-tree-copy.js';
import { resolveRuntimeFileExtension } from '../../../local/runtime-image.js';
import {
  architectureToPlatform,
  buildContainerImage,
} from '../../../local/docker-image-builder.js';
import { parseEcrUri, pullEcrImage } from '../../../local/ecr-puller.js';
import {
  AssetManifestLoader,
  getDockerImageBySourceHash,
} from '../../../assets/asset-manifest-loader.js';
import type { DockerImageAssetSource } from '../../../types/assets.js';
import type { ContainerSpec } from '../../../local/container-pool.js';
import { resolveRieWrap } from '../../../local/rie-mount.js';
import { resolveEnvVars, type EnvOverrideFile } from '../../../local/env-resolver.js';
import { assetPathDirs, type ResolvedLambdaLayer } from '../../../local/lambda-resolver.js';
import { materializeLayerFromArn } from '../../../local/layer-arn-materializer.js';
import type { ProfileCredentialsFile } from '../local-profile-credentials-file.js';
import { resolveStartApiAssumeRoleArn } from './assume-role.js';
import { resolveLambdaByLogicalId, type ResolvedStartApiImageLambda } from './lambda-resolver.js';
import { materializeInlineCode, getTemplateEnv, forwardAwsEnv } from './env.js';
import { assumeLambdaExecutionRole } from './credentials.js';
import { stateBundleKey, type StackStateBundle } from './state.js';
import { applyDeployedEnvFill, warnDeployedEnvWithheld } from '../../../local/deployed-env-fill.js';

export async function buildContainerSpec(args: {
  logicalId: string;
  stacks: StackInfo[];
  overrides: EnvOverrideFile | undefined;
  assumeRole: AssumeRoleOption | undefined;
  containerHost: string;
  debugPort?: number;
  stsRegion: string | undefined;
  inlineTmpDirs: Set<string>;
  layerTmpDirs: Set<string>;
  stateByStack: Map<string, StackStateBundle>;
  stateSourceActive?: boolean;
  skipPull: boolean;
  layerRoleArn?: string;
  emulateRoleVia?: string;
  profileCredentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
  profileCredsFile?: ProfileCredentialsFile;
  profile?: string;
  stackRegionOverride?: string;
}): Promise<ContainerSpec> {
  const {
    logicalId,
    stacks,
    overrides,
    assumeRole,
    containerHost,
    debugPort,
    stsRegion,
    inlineTmpDirs,
    layerTmpDirs,
    stateByStack,
    stateSourceActive,
    skipPull,
    layerRoleArn,
    emulateRoleVia,
    profileCredentials,
    profileCredsFile,
    profile,
    stackRegionOverride,
  } = args;
  const lambda = resolveLambdaByLogicalId(logicalId, stacks);

  let codeDir: string | undefined;
  let optDir: string | undefined;
  let imageRef: string | undefined;
  let platform: string | undefined;
  if (lambda.kind === 'zip') {
    codeDir =
      lambda.codePath ??
      materializeInlineCode(
        lambda.handler,
        lambda.inlineCode ?? '',
        resolveRuntimeFileExtension(lambda.runtime),
        inlineTmpDirs
      );

    optDir = await materializeLambdaLayers(lambda.layers, layerTmpDirs, layerRoleArn, {
      logicalId,
      cdkPath: readCdkPathOrUndefined(lambda.resource),
    });

    platform = architectureToPlatform(lambda.architecture);
  } else {
    const built = await resolveContainerImageForStartApi(lambda, skipPull);
    imageRef = built.imageRef;
    platform = architectureToPlatform(lambda.architecture);
  }

  const lambdaCdkPath = readCdkPathOrUndefined(lambda.resource);
  // `--env-vars`-overridden keys skip state substitution and readback: they are the user's
  // plaintext, never judged secret.
  const declaredEnv = getTemplateEnv(lambda.resource);
  const overriddenKeys = keysOverriddenBy(
    declaredEnv,
    (env) => resolveEnvVars(logicalId, lambdaCdkPath, env, overrides).resolved
  );
  let templateEnv = declaredEnv && withoutKeys(declaredEnv, overriddenKeys);
  const stateBundle = stateByStack.get(
    stateBundleKey(lambda.stack.stackName, {
      logicalId,
      cdkPath: readCdkPathOrUndefined(lambda.resource),
    })
  );
  let stateAudit: ReturnType<typeof substituteEnvVarsFromState>['audit'] | undefined;
  const deployedFilledKeys = new Set<string>();
  if (stateBundle) {
    const context: SubstitutionContext = {
      resources: stateBundle.envResources ?? stateBundle.state.resources,
    };
    if (stateBundle.pseudoParameters) {
      context.pseudoParameters = stateBundle.pseudoParameters;
    }
    if (stateBundle.parameters) context.parameters = stateBundle.parameters;
    if (stateBundle.sensitiveParameters) {
      context.sensitiveParameters = stateBundle.sensitiveParameters;
    }
    const { env, audit } = substituteEnvVarsFromState(templateEnv, context);
    templateEnv = env;
    for (const key of audit.resolvedKeys) {
      getLogger().debug(`Lambda ${logicalId}: --from-state substituted env var ${key}`);
    }
    const fill = applyDeployedEnvFill(
      templateEnv ?? {},
      audit.unresolved,
      stateBundle.deployedEnvByLambda?.get(logicalId),
      `Lambda ${logicalId}`
    );
    if (fill.filled.length > 0) templateEnv = fill.env;
    const withheld = new Set(
      stateBundle.deployedEnvWithheld ? audit.unresolved.map((u) => u.key) : []
    );
    warnDeployedEnvWithheld(`Lambda ${logicalId}`, [...withheld]);
    for (const key of fill.filled) deployedFilledKeys.add(key);
    stateAudit = {
      resolvedKeys: [...audit.resolvedKeys, ...fill.filled],
      unresolved: fill.stillUnresolved,
      // Filled values are marked sensitive to stay off the `docker run` argv: a deployed value may
      // be a secret.
      sensitiveKeys: [...audit.sensitiveKeys, ...fill.filled],
    };
    for (const { key, reason } of stateAudit.unresolved) {
      if (withheld.has(key)) continue;
      getLogger().warn(
        `Lambda ${logicalId}: --from-state could not substitute env var ${key} (${reason}). ` +
          `Override it via --env-vars or it will be dropped.`
      );
    }
  }
  const envResult = resolveEnvVars(logicalId, lambdaCdkPath, templateEnv, overrides);
  for (const key of envResult.unresolved) {
    if (stateAudit && stateAudit.unresolved.some((u) => u.key === key)) continue;
    const overrideKeyExample = lambdaCdkPath?.replace(/\/Resource$/, '') ?? logicalId;
    getLogger().warn(
      `Lambda ${logicalId}: env var ${key} contains a CloudFormation intrinsic and was dropped. ` +
        `Override it with --env-vars (e.g. {"${overrideKeyExample}":{"${key}":"<literal>"}}) ` +
        `or pass --from-state to recover deployed values.`
    );
  }
  warnAwsEmulatorStateSourceHint(envResult.unresolved.length, stateSourceActive === true);

  // Values read back from the deployed function are already resolved plaintext, so they are
  // excluded from `{{resolve:...}}` lookup.
  const plaintextKeys = new Set<string>([
    ...(stateAudit?.sensitiveKeys ?? []),
    ...deployedFilledKeys,
  ]);
  for (const key of keysNotFromTemplate(templateEnv, envResult.resolved)) plaintextKeys.add(key);
  const dynamicRefs = createCallerDynamicReferenceResolver(profile);
  let dynamic: Awaited<ReturnType<typeof resolveDynamicReferencesInEnv>>;
  try {
    dynamic = await resolveDynamicReferencesInEnv(envResult.resolved, {
      workload: { logicalId, cdkPath: lambdaCdkPath },
      region: firstUsableRegion(
        stateBundle?.region,
        stackRegionOverride,
        lambda.stack.region,
        stsRegion
      ),
      label: `Lambda ${logicalId}`,
      skipKeys: plaintextKeys,
      resolver: dynamicRefs,
    });
  } finally {
    dynamicRefs.dispose();
  }
  const sensitiveKeyList = [...(stateAudit?.sensitiveKeys ?? []), ...dynamic.resolvedKeys];
  const sensitiveEnvKeys = sensitiveKeyList.length > 0 ? new Set(sensitiveKeyList) : undefined;

  const dockerEnv: Record<string, string> = {
    AWS_LAMBDA_FUNCTION_NAME: logicalId,
    AWS_LAMBDA_FUNCTION_MEMORY_SIZE: String(lambda.memoryMb),
    AWS_LAMBDA_FUNCTION_TIMEOUT: String(lambda.timeoutSec),
    AWS_LAMBDA_FUNCTION_VERSION: '$LATEST',
    AWS_LAMBDA_LOG_GROUP_NAME: `/aws/lambda/${logicalId}`,
    AWS_LAMBDA_LOG_STREAM_NAME: 'local',
    ...dynamic.env,
  };

  const roleArn = resolveStartApiAssumeRoleArn({
    logicalId,
    assumeRole,
    lambdaResource: lambda.resource,
    stateBundle,
  });
  const containerRegion = await resolveContainerRegion({
    region: stsRegion,
    stackRegion: lambda.stack.region,
    stateRegion: stateBundle?.region,
    profile,
  });
  if (roleArn) {
    const creds = await assumeLambdaExecutionRole(roleArn, containerRegion, emulateRoleVia);
    // cdkd-local-env-identity: `--assume-role`'s own STS hop — the flag whose
    // entire job is to choose this Lambda's identity. Its STS client opts out
    // of the `--role-arn` role, so the hop is answered by the caller.
    dockerEnv['AWS_ACCESS_KEY_ID'] = creds.accessKeyId;
    dockerEnv['AWS_SECRET_ACCESS_KEY'] = creds.secretAccessKey;
    dockerEnv['AWS_SESSION_TOKEN'] = creds.sessionToken;
    setContainerRegion(dockerEnv, containerRegion);
  } else {
    forwardAwsEnv(dockerEnv);
    setContainerRegion(dockerEnv, containerRegion);
    if (profileCredentials) {
      // cdkd-local-env-identity: `--profile`, resolved by
      // `resolveProfileCredentials` through
      // `awsClientDefaults({ ignoreAssumedRole: true })` — the caller's own
      // chain, never the `--role-arn` role. Runs AFTER the caller-identity
      // restore in `forwardAwsEnv` and deliberately outranks it: both are the
      // caller, and the flag is the more specific of the two.
      dockerEnv['AWS_ACCESS_KEY_ID'] = profileCredentials.accessKeyId;
      dockerEnv['AWS_SECRET_ACCESS_KEY'] = profileCredentials.secretAccessKey;
      if (profileCredentials.sessionToken) {
        dockerEnv['AWS_SESSION_TOKEN'] = profileCredentials.sessionToken;
      } else {
        delete dockerEnv['AWS_SESSION_TOKEN'];
      }
    }

    // Must stay inside the no-role branch: `fromIni({ profile })` in a handler would otherwise
    // bypass the assumed role.
    if (profileCredsFile) {
      dockerEnv['AWS_SHARED_CREDENTIALS_FILE'] = profileCredsFile.containerPath;
      dockerEnv['AWS_PROFILE'] = profileCredsFile.profileName;
    }
  }

  if (debugPort !== undefined) {
    dockerEnv['NODE_OPTIONS'] = `--inspect-brk=0.0.0.0:${debugPort}`;
  }

  const tmpfs =
    lambda.ephemeralStorageMb !== undefined
      ? { target: '/tmp', sizeMb: lambda.ephemeralStorageMb }
      : undefined;

  if (lambda.kind === 'zip') {
    const spec: ContainerSpec = {
      kind: 'zip',
      lambda,
      codeDir: codeDir!,
      platform: platform!,
      env: dockerEnv,
      ...(sensitiveEnvKeys !== undefined && { sensitiveEnvKeys }),
      containerHost,
      ...(optDir !== undefined && { optDir }),
      ...(debugPort !== undefined && { debugPort }),
      ...(tmpfs !== undefined && { tmpfs }),
      ...(profileCredsFile && {
        profileCredentialsFile: {
          hostPath: profileCredsFile.hostPath,
          containerPath: profileCredsFile.containerPath,
        },
      }),
    };
    return spec;
  }

  // `rie` is undefined when the image already starts an RIE or the binary could not be obtained.
  const rie = await resolveRieWrap({
    image: imageRef!,
    platform: platform!,
    entryPoint: lambda.imageConfig.entryPoint,
    command: lambda.imageConfig.command,
    skipPull,
  });

  const spec: ContainerSpec = {
    kind: 'image',
    lambda,
    image: imageRef!,
    platform: platform!,
    command: rie ? rie.cmd : (lambda.imageConfig.command ?? []),
    ...(rie && { entryPoint: rie.entryPoint, rieMount: rie.mount }),
    ...(!rie &&
      lambda.imageConfig.entryPoint !== undefined &&
      lambda.imageConfig.entryPoint.length > 0 && {
        entryPoint: lambda.imageConfig.entryPoint,
      }),
    ...(lambda.imageConfig.workingDirectory !== undefined && {
      workingDir: lambda.imageConfig.workingDirectory,
    }),
    env: dockerEnv,
    ...(sensitiveEnvKeys !== undefined && { sensitiveEnvKeys }),
    containerHost,
    ...(debugPort !== undefined && { debugPort }),
    ...(tmpfs !== undefined && { tmpfs }),
    ...(profileCredsFile && {
      profileCredentialsFile: {
        hostPath: profileCredsFile.hostPath,
        containerPath: profileCredsFile.containerPath,
      },
    }),
  };
  return spec;
}

export async function resolveContainerImageForStartApi(
  lambda: ResolvedStartApiImageLambda,
  skipPull: boolean
): Promise<{ imageRef: string }> {
  const logger = getLogger();
  const localBuild = await resolveLocalBuildPlan(lambda);
  if (localBuild) {
    const imageRef = await buildContainerImage(localBuild.asset, localBuild.cdkOutDir, {
      assetOutdir: localBuild.assetOutdir,
      architecture: lambda.architecture,
      workload: { logicalId: lambda.logicalId, cdkPath: readCdkPathOrUndefined(lambda.resource) },
    });
    return { imageRef };
  }
  if (!parseEcrUri(lambda.imageUri)) {
    throw new Error(
      `Container Lambda '${lambda.logicalId}' has no matching asset in cdk.out, and Code.ImageUri ` +
        `'${lambda.imageUri}' is not an ECR URI cdkd can authenticate against. ` +
        'Re-synthesize the CDK app (so cdk.out includes the build context) or deploy the image to ECR first.'
    );
  }
  logger.info(
    `No matching cdk.out asset for ${lambda.imageUri}; falling back to ECR pull (uses your own credentials — this command has no --ecr-role-arn, so a cross-account image needs cross-account ECR permissions)...`
  );
  const imageRef = await pullEcrImage(lambda.imageUri, {
    skipPull,
    workload: { logicalId: lambda.logicalId, cdkPath: readCdkPathOrUndefined(lambda.resource) },
  });
  return { imageRef };
}

async function resolveLocalBuildPlan(
  lambda: ResolvedStartApiImageLambda
): Promise<
  { asset: { source: DockerImageAssetSource }; cdkOutDir: string; assetOutdir: string } | undefined
> {
  const manifestPath = lambda.stack.assetManifestPath;
  if (!manifestPath) return undefined;
  // Asset paths resolve from the manifest dir but are bounded by the app outdir.
  const { manifestDir: cdkOutDir, assetOutdir } = assetPathDirs(lambda.stack);
  const loader = new AssetManifestLoader();
  const manifest = await loader.loadStackManifest(lambda.stack, cdkOutDir);
  if (!manifest) return undefined;
  const entry = getDockerImageBySourceHash(manifest, lambda.imageUri);
  if (!entry) return undefined;
  return { asset: entry.asset, cdkOutDir, assetOutdir };
}

/**
 * Layers merge into one dir in template order (last wins) because Docker rejects several mounts at
 * `/opt`.
 */
export async function materializeLambdaLayers(
  layers: ResolvedLambdaLayer[],
  layerTmpDirs: Set<string>,
  layerRoleArn: string | undefined,
  workload?: AwsEmulatorWorkload
): Promise<string | undefined> {
  if (layers.length === 0) return undefined;

  const flat: { logicalId: string; assetPath: string }[] = [];
  for (const layer of layers) {
    if (layer.kind === 'asset') {
      const asset = await layerAssetDirectory(layer.assetPath);
      if (asset.tmpDir !== undefined) layerTmpDirs.add(asset.tmpDir);
      flat.push({ logicalId: layer.logicalId, assetPath: asset.dir });
      continue;
    }
    const dir = await materializeLayerFromArn(layer, {
      ...(workload && { workload }),
      // An empty `--layer-role-arn ""` must be refused: cdk-local tests `roleArn` by truthiness
      // and would pull as the caller.
      ...(layerRoleArn !== undefined && {
        roleArn: explicitRoleArnOrThrow('--layer-role-arn', layerRoleArn),
      }),
    });
    layerTmpDirs.add(dir);
    flat.push({ logicalId: layer.arn, assetPath: dir });
  }

  if (flat.length === 1) return flat[0]!.assetPath;
  const dir = mkdtempSync(path.join(tmpdir(), 'cdkd-local-start-api-layers-'));
  try {
    for (const layer of flat) {
      // Not a bare `cpSync`: the merge must keep mode bits (`+x`) and symlinks verbatim.
      copyLayerTreeLastWins(layer.assetPath, dir);
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  layerTmpDirs.add(dir);
  return dir;
}
