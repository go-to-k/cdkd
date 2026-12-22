import { logMixedModeForWorkload } from 'cdk-local/internal';
import { rmSync } from 'node:fs';
import { parseContextOptions } from '../../options.js';
import { getLogger, reserveStdoutForPayload } from '../../../utils/logger.js';
import { onShutdownSignals, shutdownSignalExitCode } from '../../../utils/shutdown-signals.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  activateLocalAwsAndRoleArn,
  profileCredentialsForWorkload,
} from '../../../local/local-aws-wiring.js';
import { assertFlagRoleArn, explicitRoleArnOrThrow } from '../../../utils/role-arn.js';
import { checkEmulateRoleVia } from '../../options/emulate-role-via.js';
import { synthesisStatusMessage, type SynthesisOptions } from '../../../synthesis/synthesizer.js';
import { localCommandSynthesizer } from '../local-host-synthesizer.js';
import { refuseFailedLookups } from '../../../synthesis/failed-lookups.js';
import { resolveApp } from '../../config-loader.js';
import { readCdkPathOrUndefined } from '../../cdk-path.js';
import {
  resolveLambdaTarget,
  type ResolvedImageLambda,
  type ResolvedLambda,
} from '../../../local/lambda-resolver.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { foldRegionOption } from '../../region-options.js';
import {
  ensureDockerAvailable,
  flushStdio,
  followContainerLogs,
  killAndDrainContainerLogs,
  pickFreePort,
  removeContainer,
  runDetached,
  type ContainerLogStream,
} from '../../../local/docker-runner.js';
import { resolveHostGatewayExtraHosts } from '../../../local/docker-version.js';
import {
  architectureToPlatform,
  buildContainerImage,
} from '../../../local/docker-image-builder.js';
import { pullEcrImage, parseEcrUri } from '../../../local/ecr-puller.js';
import { invokeRie, waitForRieReady } from '../../../local/rie-client.js';
import { resolveRieWrap } from '../../../local/rie-mount.js';
import { singleFlight } from '../../../utils/single-flight.js';
import {
  writeProfileCredentialsFile,
  type ProfileCredentialsFile,
} from '../local-profile-credentials-file.js';
import { resolveProfileCredentials } from '../local-start-api.js';
import { applyLambdaCredentialEnv } from './credentials.js';
import { readEvent } from './event.js';
import { maybeSuggestAssumeRole, resolveBareAssumeRoleFromState } from './execution-role.js';
import {
  type ImagePlan,
  resolveLocalBuildPlan,
  resolveTmpfsForLambda,
  resolveZipImagePlan,
} from './image-plan.js';
import { type LocalInvokeOptions } from './types.js';
import { resolveInvokeTemplateEnv } from './env-from-state.js';
export { resolveInvokeTemplateEnv, type InvokeTemplateEnvResult } from './env-from-state.js';

export async function localInvokeCommand(
  target: string,
  options: LocalInvokeOptions
): Promise<void> {
  const logger = getLogger();
  if (options.verbose) {
    logger.setLevel('debug');
  }

  // stdout carries only the response payload; all status and container log output goes to stderr.
  reserveStdoutForPayload();

  // Region is case-folded here because SDK endpoint resolution is case-sensitive; env region vars
  // are folded too.
  foldRegionOption(options);
  // Capture the raw spelling before folding: state-record matching prefers an exact
  // `--stack-region`.
  if (options.stackRegion !== undefined) {
    options.rawStackRegion = options.stackRegion;
    options.stackRegion = canonicalizeRegion(options.stackRegion);
  }

  let imagePlan: ImagePlan | undefined;
  let containerId: string | undefined;
  let logStream: ContainerLogStream | undefined;
  let removeSignalHandlers: (() => void) | undefined;
  let profileCredsFile: ProfileCredentialsFile | undefined;

  const drainLogs = singleFlight(
    async (): Promise<void> => {
      await killAndDrainContainerLogs(containerId, logStream);
    },
    (err) => {
      getLogger().debug(safeMsg`container log drain failed: ${describeAwsFailure(err).detail}`);
    }
  );

  /**
   * `singleFlight`: a ^C during the `finally` unwind must await this run, not start a parallel
   * one.
   */
  const cleanup = singleFlight(
    async (): Promise<void> => {
      await drainLogs();
      if (containerId) {
        try {
          await removeContainer(containerId);
        } catch (err) {
          getLogger().debug(
            `removeContainer(${containerId}) failed: ${describeAwsFailure(err).detail}`
          );
        }
      }
      if (imagePlan?.inlineTmpDir) {
        try {
          rmSync(imagePlan.inlineTmpDir, { recursive: true, force: true });
        } catch (err) {
          getLogger().debug(
            `Failed to remove inline-code tmpdir ${imagePlan.inlineTmpDir}: ${
              describeAwsFailure(err).detail
            }`
          );
        }
      }
      if (imagePlan?.layersTmpDir) {
        try {
          rmSync(imagePlan.layersTmpDir, { recursive: true, force: true });
        } catch (err) {
          getLogger().debug(
            `Failed to remove merged-layers tmpdir ${imagePlan.layersTmpDir}: ${
              describeAwsFailure(err).detail
            }`
          );
        }
      }
      if (imagePlan?.layerArnTmpDirs) {
        for (const dir of imagePlan.layerArnTmpDirs) {
          try {
            rmSync(dir, { recursive: true, force: true });
          } catch (err) {
            getLogger().debug(
              `Failed to remove ARN-layer tmpdir ${dir}: ${describeAwsFailure(err).detail}`
            );
          }
        }
      }
      if (profileCredsFile) {
        try {
          await profileCredsFile.dispose();
        } catch (err) {
          getLogger().debug(
            `Failed to remove profile credentials tmpdir ${profileCredsFile.hostPath}: ${
              describeAwsFailure(err).detail
            }`
          );
        }
      }
      // `process.exit` drops writes queued on a pipe, so flush first.
      await flushStdio();
    },
    (err) => {
      getLogger().debug(`cleanup failed: ${describeAwsFailure(err).detail}`);
    }
  );

  try {
    if (typeof options.assumeRole === 'string') {
      explicitRoleArnOrThrow('--assume-role', options.assumeRole);
    }
    if (options.layerRoleArn !== undefined) {
      explicitRoleArnOrThrow('--layer-role-arn', options.layerRoleArn);
    }
    if (options.ecrRoleArn !== undefined) {
      assertFlagRoleArn('--ecr-role-arn', options.ecrRoleArn);
    }
    checkEmulateRoleVia(options.emulateRoleVia, {
      roleFlag: '--assume-role',
      roleRequested: options.assumeRole === true || typeof options.assumeRole === 'string',
    });
    // Must precede `--role-arn` and every AWS client, so they all follow `--aws-emulator`.
    await activateLocalAwsAndRoleArn({ ...options, singleWorkload: true });

    await ensureDockerAvailable();

    const profileCredentials = await profileCredentialsForWorkload(
      options.profile,
      resolveProfileCredentials
    );

    // cdkd-local-env-identity: `--profile`, resolved by
    // `resolveProfileCredentials` through
    // `awsClientDefaults({ ignoreAssumedRole: true })` — the caller's own chain,
    // never the `--role-arn` role. The same identity the env-var overlay writes;
    // the mounted file is the additive channel for `fromIni({ profile })`.
    if (options.profile && profileCredentials) {
      profileCredsFile = await writeProfileCredentialsFile(options.profile, profileCredentials);
    }

    const appCmd = resolveApp(options.app);
    if (!appCmd) {
      throw new Error('No CDK app specified. Pass --app, set CDKD_APP, or add "app" to cdk.json.');
    }

    logger.info(synthesisStatusMessage(appCmd, 'Synthesizing CDK app...'));
    const synthesizer = localCommandSynthesizer();
    const context = parseContextOptions(options.context);
    const synthOpts: SynthesisOptions = {
      app: appCmd,
      output: options.output,
      ...(options.region && { region: options.region }),
      ...(options.profile && { profile: options.profile }),
      ...(Object.keys(context).length > 0 && { context }),
      ...(options.lookups !== undefined && { lookups: options.lookups }),
      ...(options.stateBucket && { stateBucket: options.stateBucket }),
      ...(options.profile && { macroExpandS3ClientOpts: { profile: options.profile } }),
      failedLookupsCheckedByCaller: true,
    };
    const { stacks, failedLookups } = await synthesizer.synthesize(synthOpts);

    const lambda = resolveLambdaTarget(target, stacks);
    refuseFailedLookups([lambda.stack], stacks, failedLookups);
    const targetLabel = lambda.kind === 'zip' ? lambda.runtime : 'container image';
    logger.info(`Target: ${lambda.stack.stackName}/${lambda.logicalId} (${targetLabel})`);
    logMixedModeForWorkload(
      { logicalId: lambda.logicalId, cdkPath: readCdkPathOrUndefined(lambda.resource) },
      `Lambda ${lambda.stack.stackName}/${lambda.logicalId}`
    );

    imagePlan = await resolveImagePlan(lambda, options);

    const {
      env: templateEnvResolved,
      sensitiveEnvKeys,
      stateForRoleHint,
      stateRegion,
      deployedRoleArn,
    } = await resolveInvokeTemplateEnv(lambda, options);

    let resolvedAssumeRoleArn: string | undefined;
    if (typeof options.assumeRole === 'string') {
      resolvedAssumeRoleArn = explicitRoleArnOrThrow('--assume-role', options.assumeRole);
    } else if (options.assumeRole === true) {
      if (!stateForRoleHint) {
        logger.warn(
          '--assume-role passed without an ARN, but no cdkd state was loaded. ' +
            "Pair it with --from-state or --from-cfn-stack, or pass the ARN explicitly: --assume-role '<arn>'. " +
            "Falling back to the developer's shell credentials."
        );
      } else {
        resolvedAssumeRoleArn = resolveBareAssumeRoleFromState(
          stateForRoleHint,
          lambda.logicalId,
          deployedRoleArn
        );
      }
    } else {
      maybeSuggestAssumeRole(options, stateForRoleHint, lambda.logicalId);
    }

    const event = await readEvent(options);

    const dockerEnv: Record<string, string> = {
      AWS_LAMBDA_FUNCTION_NAME: lambda.logicalId,
      AWS_LAMBDA_FUNCTION_MEMORY_SIZE: String(lambda.memoryMb),
      AWS_LAMBDA_FUNCTION_TIMEOUT: String(lambda.timeoutSec),
      AWS_LAMBDA_FUNCTION_VERSION: '$LATEST',
      AWS_LAMBDA_LOG_GROUP_NAME: `/aws/lambda/${lambda.logicalId}`,
      AWS_LAMBDA_LOG_STREAM_NAME: 'local',
      ...templateEnvResolved,
    };
    await applyLambdaCredentialEnv(dockerEnv, {
      ...(resolvedAssumeRoleArn && { assumeRoleArn: resolvedAssumeRoleArn }),
      ...(options.emulateRoleVia !== undefined && { emulateRoleVia: options.emulateRoleVia }),
      ...(options.region !== undefined && { region: options.region }),
      ...(lambda.stack.region !== undefined && { stackRegion: lambda.stack.region }),
      ...(stateRegion !== undefined && { stateRegion }),
      ...(options.profile !== undefined && { profile: options.profile }),
      ...(profileCredentials && { profileCredentials }),
      ...(profileCredsFile && { profileCredsFile }),
    });

    let debugPort: number | undefined;
    if (options.debugPort) {
      debugPort = Number(options.debugPort);
      if (!Number.isInteger(debugPort) || debugPort <= 0 || debugPort > 65535) {
        throw new Error(`--debug-port must be an integer in 1..65535, got '${options.debugPort}'`);
      }
      dockerEnv['NODE_OPTIONS'] = `--inspect-brk=0.0.0.0:${debugPort}`;
      if (lambda.kind === 'image') {
        logger.warn(
          '--debug-port sets NODE_OPTIONS unconditionally on container Lambdas. ' +
            "If the image's runtime is not Node.js, this flag is a no-op."
        );
      }
    }

    const hostPort = await pickFreePort();
    const containerHost = options.containerHost;

    if (lambda.layers.length > 0) {
      logger.info(
        `Mounting ${lambda.layers.length} Lambda layer${lambda.layers.length === 1 ? '' : 's'} at /opt`
      );
    }
    logger.info(`Starting container (image=${imagePlan.image}, port=${hostPort})...`);
    // Mount read-only so a compromised handler cannot tamper with the host file.
    const extraMountsWithProfile = profileCredsFile
      ? [
          ...(imagePlan.extraMounts ?? []),
          {
            hostPath: profileCredsFile.hostPath,
            containerPath: profileCredsFile.containerPath,
            readOnly: true,
          },
        ]
      : imagePlan.extraMounts;
    const hostGatewayExtraHosts = await resolveHostGatewayExtraHosts();
    containerId = await runDetached({
      image: imagePlan.image,
      mounts: imagePlan.mounts,
      extraMounts: extraMountsWithProfile,
      env: dockerEnv,
      ...(sensitiveEnvKeys.size > 0 && { sensitiveEnvKeys }),
      ...(hostGatewayExtraHosts.length > 0 && { extraHosts: hostGatewayExtraHosts }),
      cmd: imagePlan.cmd,
      hostPort,
      host: containerHost,
      ...(debugPort !== undefined && { debugPort }),
      ...(imagePlan.platform !== undefined && { platform: imagePlan.platform }),
      ...(imagePlan.entryPoint !== undefined && { entryPoint: imagePlan.entryPoint }),
      ...(imagePlan.workingDir !== undefined && { workingDir: imagePlan.workingDir }),
      ...(imagePlan.tmpfs !== undefined && { tmpfs: imagePlan.tmpfs }),
    });

    logStream = followContainerLogs(containerId);

    removeSignalHandlers = onShutdownSignals((signal) => {
      void cleanup().then(() => {
        process.exit(shutdownSignalExitCode(signal));
      });
    });

    await waitForRieReady(containerHost, hostPort, 5000);

    // RIE does not enforce the function Timeout, so cap the HTTP wait or a hung handler blocks the
    // CLI forever.
    const invokeTimeoutMs = Math.max(30_000, lambda.timeoutSec * 2 * 1000);
    const result = await invokeRie(containerHost, hostPort, event, invokeTimeoutMs);

    // Drain logs before writing the response, so log lines precede it.
    await drainLogs();
    process.stdout.write(`${result.raw}\n`);
  } finally {
    // Keep signal handlers installed during teardown, or a ^C skips `docker rm -f` and credential
    // disposal.
    await cleanup();
    if (removeSignalHandlers) removeSignalHandlers();
  }
}
async function resolveImagePlan(
  lambda: ResolvedLambda,
  options: LocalInvokeOptions
): Promise<ImagePlan> {
  if (lambda.kind === 'zip') {
    return resolveZipImagePlan(lambda, options);
  }
  return resolveContainerImagePlan(lambda, options);
}

export async function resolveContainerImagePlan(
  lambda: ResolvedImageLambda,
  options: LocalInvokeOptions
): Promise<ImagePlan> {
  const logger = getLogger();
  const platform = architectureToPlatform(lambda.architecture);

  const localBuild = await resolveLocalBuildPlan(lambda);
  let imageRef: string;
  if (localBuild) {
    imageRef = await buildContainerImage(localBuild.asset, localBuild.cdkOutDir, {
      assetOutdir: localBuild.assetOutdir,
      architecture: lambda.architecture,
      noBuild: options.build === false,
      workload: { logicalId: lambda.logicalId, cdkPath: readCdkPathOrUndefined(lambda.resource) },
    });
  } else {
    if (!parseEcrUri(lambda.imageUri)) {
      throw new Error(
        `Container Lambda '${lambda.logicalId}' has no matching asset in cdk.out, and Code.ImageUri ` +
          `'${lambda.imageUri}' is not an ECR URI cdkd can authenticate against. ` +
          'Re-synthesize the CDK app (so cdk.out includes the build context) or deploy the image to ECR first.'
      );
    }
    logger.info(
      `No matching cdk.out asset for ${lambda.imageUri}; falling back to ECR pull (cross-region is supported — the ECR client is built for the image URI's region; pass --ecr-role-arn for a cross-account image)...`
    );
    imageRef = await pullEcrImage(lambda.imageUri, {
      workload: { logicalId: lambda.logicalId, cdkPath: readCdkPathOrUndefined(lambda.resource) },
      skipPull: options.pull === false,
      ...(options.region !== undefined && { region: options.region }),
      ...(options.ecrRoleArn !== undefined && { ecrRoleArn: options.ecrRoleArn }),
    });
  }

  const tmpfs = resolveTmpfsForLambda(lambda);

  const rie = await resolveRieWrap({
    image: imageRef,
    platform,
    entryPoint: lambda.imageConfig.entryPoint,
    command: lambda.imageConfig.command,
    skipPull: options.pull === false,
  });

  return {
    image: imageRef,
    mounts: [],
    extraMounts: rie ? [rie.mount] : [],
    cmd: rie ? rie.cmd : (lambda.imageConfig.command ?? []),
    platform,
    ...(rie && { entryPoint: rie.entryPoint }),
    ...(!rie &&
      lambda.imageConfig.entryPoint &&
      lambda.imageConfig.entryPoint.length > 0 && {
        entryPoint: lambda.imageConfig.entryPoint,
      }),
    ...(lambda.imageConfig.workingDirectory !== undefined && {
      workingDir: lambda.imageConfig.workingDirectory,
    }),
    ...(tmpfs !== undefined && { tmpfs }),
  };
}
