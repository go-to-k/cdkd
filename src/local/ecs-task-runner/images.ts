import { taskLabels } from './detached-record.js';
import { execFile } from 'node:child_process';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import {
  dockerImageOperand,
  describeDockerFailure,
  getDockerCmd,
  redactDockerArgvValues,
  redactedDockerCause,
  runDockerStreaming,
} from '../../utils/docker-cmd.js';
import { displayIdent, displaySafe, safeMsg } from '../../utils/display-safe.js';
import { displayAssemblyPath } from '../../utils/assembly-path.js';
import { getLogger } from '../../utils/logger.js';
import { DockerRunnerError, pullImage } from '../docker-runner.js';
import { buildDockerImage } from '../../assets/docker-build.js';
import { pullEcrImage } from '../ecr-puller.js';
import { LocalInvokeBuildError } from '../../utils/error-handler.js';
import { AssetManifestLoader } from '../../assets/asset-manifest-loader.js';
import {
  checkVolumeHostPath,
  type ResolvedEcsContainer,
  type ResolvedEcsImage,
  type ResolvedEcsTask,
  type ResolvedEcsVolume,
} from '../ecs-task-resolver.js';
import { quotedOrDescribed } from '../../utils/pasteable-command.js';
import { EcsTaskRunnerError, type EcsRunState, type RunEcsTaskOptions } from './types.js';
import { namedSubject, runDockerStep } from './cleanup.js';
import { randHex } from './docker-run-args.js';

const execFileAsync = promisify(execFile);

export async function prepareImages(
  task: ResolvedEcsTask,
  out: Map<string, string>,
  options: RunEcsTaskOptions
): Promise<void> {
  const logger = getLogger().child('ecs-runner');
  for (const container of task.containers) {
    const overrideTag = options.imageOverrideByContainer?.get(container.name);
    if (overrideTag !== undefined) {
      out.set(container.name, overrideTag);
      logger.debug(
        safeMsg`Container ${displayIdent(container.name)} image=${displayIdent(overrideTag)} (--image-override)`
      );
      continue;
    }
    const image = await prepareOneImage(task, container, options);
    out.set(container.name, image);
    logger.debug(safeMsg`Container ${displayIdent(container.name)} image=${displayIdent(image)}`);
  }
}

async function prepareOneImage(
  task: ResolvedEcsTask,
  container: ResolvedEcsContainer,
  options: RunEcsTaskOptions
): Promise<string> {
  const image: ResolvedEcsImage = container.image;
  switch (image.kind) {
    case 'same-stack-ecr':
    case 'unresolved':
      throw new EcsTaskRunnerError(image.unresolvedReason);
    case 'public': {
      await pullImage(image.uri, options.skipPull);
      return image.uri;
    }
    case 'ecr': {
      return pullEcrImage(image.uri, {
        workload: { containerName: container.name },
        skipPull: options.skipPull,
        ...(options.region !== undefined && { region: options.region }),
        ...(options.ecrRoleArn !== undefined && { ecrRoleArn: options.ecrRoleArn }),
      });
    }
    case 'cdk-asset': {
      const cdkOutDir = task.stack.assetManifestPath
        ? dirname(task.stack.assetManifestPath)
        : undefined;
      if (!cdkOutDir) {
        throw new EcsTaskRunnerError(
          `Container ${quotedOrDescribed(container.name, 'container name')} uses a CDK asset image but the stack has no asset manifest. ` +
            "Re-synthesize the app (without `--output '<stale-dir>'`) and retry."
        );
      }
      const loader = new AssetManifestLoader();
      const manifest = await loader.loadStackManifest(task.stack, cdkOutDir);
      if (!manifest) {
        throw new EcsTaskRunnerError(
          `No asset manifest at ${task.stack.assetManifestPath} for stack ${task.stack.stackName}.`
        );
      }
      const dockerImages = manifest.dockerImages ?? {};
      const entries = Object.entries(dockerImages);
      let asset: { source: import('../../types/assets.js').DockerImageAssetSource } | undefined;
      if (image.assetHash && dockerImages[image.assetHash]) {
        asset = dockerImages[image.assetHash];
      } else if (entries.length === 1) {
        asset = entries[0]![1];
      }
      if (!asset) {
        throw new EcsTaskRunnerError(
          `Container '${container.name}' references a CDK asset image but no matching entry was found in cdk.out. ` +
            'Re-synthesize the CDK app and retry.'
        );
      }
      const tag = `cdkd-local-run-task-${(image.assetHash ?? 'single').slice(0, 16)}`;
      const actualTag = await buildDockerImage(asset, cdkOutDir, {
        tag,
        workload: { containerName: container.name },
        // The containment bound is the app outdir, not `cdkOutDir`: a cdk.Stage asset sits at
        // `../asset.<hash>`.
        ...(task.stack.assetOutdir !== undefined && { assetOutdir: task.stack.assetOutdir }),
        ...(options.platformOverride !== undefined && { platform: options.platformOverride }),
        wrapError: (stderr: string) =>
          new LocalInvokeBuildError(
            // Sanitize every operand by hand: the profile-display population test does not reach
            // this code. Never put displayIdent output inside quotes.
            `docker build failed for ECS container ${displayIdent(container.name)} (${
              asset.source.directory !== undefined
                ? displayAssemblyPath(asset.source.directory)
                : asset.source.executable
                  ? redactDockerArgvValues(asset.source.executable).join(' ')
                  : undefined
            }): ${displaySafe(stderr)}`
          ),
      });
      if (actualTag !== tag) {
        const tagArgs = ['tag', dockerImageOperand(actualTag), dockerImageOperand(tag)];
        try {
          await runDockerStreaming(tagArgs);
        } catch (err) {
          throw new LocalInvokeBuildError(
            `docker tag failed re-tagging ${displayIdent(actualTag)} → ${displayIdent(tag)} ` +
              `for ECS container ${displayIdent(container.name)}: ${displaySafe(describeDockerFailure(err, tagArgs))}`,
            redactedDockerCause(err, tagArgs)
          );
        }
      }
      return tag;
    }
  }
}

export async function realizeDockerVolumes(
  volumes: ResolvedEcsVolume[],
  state: EcsRunState
): Promise<Map<string, ResolvedEcsVolume & { dockerVolumeName?: string }>> {
  const logger = getLogger().child('ecs-runner');
  const out = new Map<string, ResolvedEcsVolume & { dockerVolumeName?: string }>();
  for (const v of volumes) {
    if (v.kind === 'host') {
      if (v.hostPath && !checkVolumeHostPath(v.hostPath)) {
        logger.warn(
          `Volume '${v.name}': host path '${v.hostPath}' does not exist or is not a directory. ` +
            'Docker will create an anonymous bind mount; create the host path before run-task if you expected to bind-mount it.'
        );
      }
      out.set(v.name, v);
      continue;
    }
    const cfg = v.dockerVolumeConfig;
    const args: string[] = ['volume', 'create'];
    if (cfg?.driver) args.push('--driver', cfg.driver);
    if (cfg?.driverOpts) {
      for (const [k, val] of Object.entries(cfg.driverOpts)) args.push('--opt', `${k}=${val}`);
    }
    if (cfg?.labels) {
      for (const [k, val] of Object.entries(cfg.labels)) args.push('--label', `${k}=${val}`);
    }
    const dockerVolumeName = `cdkd-local-${v.name}-${randHex(4)}`;
    args.push(...taskLabels(state.taskId), dockerVolumeName);
    await runDockerStep(
      state,
      async () => {
        try {
          await execFileAsync(getDockerCmd(), args);
        } catch (err) {
          // `args` can hold DriverOpts passwords and execFile puts the command line in
          // `err.message`: never print it raw.
          throw new DockerRunnerError(
            `docker volume create failed for '${v.name}': ${describeDockerFailure(err, args)}`
          );
        }
      },
      () => {
        state.dockerVolumeNames.push(dockerVolumeName);
        logger.debug(`Created docker volume ${dockerVolumeName} for task volume '${v.name}'`);
      },
      async () => {
        await execFileAsync(getDockerCmd(), ['volume', 'rm', '-f', dockerVolumeName]).catch(
          () => undefined
        );
      },
      namedSubject([
        {
          kind: 'volume',
          name: dockerVolumeName,
          rm: 'docker volume rm -f',
          list: 'docker volume ls',
        },
      ])
    );
    out.set(v.name, { ...v, dockerVolumeName });
  }
  return out;
}
