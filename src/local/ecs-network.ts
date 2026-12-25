import { execFile } from 'node:child_process';
import { taskLabels } from './ecs-task-runner/detached-record.js';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import {
  dockerImageOperand,
  dockerSpawnEnvWithSensitive,
  getDockerCmd,
  partitionSensitiveEnv,
  describeDockerFailure,
  warnFinchArgvExposure,
} from '../utils/docker-cmd.js';
import { getLogger } from '../utils/logger.js';
import {
  DockerRunnerError,
  SENSITIVE_ENV_KEYS,
  pullImage,
  removeContainer,
} from './docker-runner.js';

const execFileAsync = promisify(execFile);

const METADATA_ENDPOINT_REPOSITORY = 'amazon/amazon-ecs-local-container-endpoints';

export const METADATA_ENDPOINT_IP = '169.254.170.2';

export const TASK_ROLE_CREDENTIALS_PATH = '/creds';

const DEFAULT_METADATA_ENDPOINT_SUBNET = '169.254.170.0/24';

export interface MetadataEndpointImage {
  image: string;
  /** Pass to every pull and run: the image is single-platform, and `DOCKER_DEFAULT_PLATFORM` may name another. */
  platform: string;
}

let metadataEndpointImage: Promise<MetadataEndpointImage> | undefined;

/** The sidecar image matching the container engine's architecture, probed once per process. */
export function resolveMetadataEndpointImage(): Promise<MetadataEndpointImage> {
  // The published `latest` tag is amd64-only, so the architecture must be in the tag.
  metadataEndpointImage ??= detectEngineArch().then((arch) => ({
    image: `${METADATA_ENDPOINT_REPOSITORY}:latest-${arch}`,
    platform: `linux/${arch}`,
  }));
  return metadataEndpointImage;
}

async function detectEngineArch(): Promise<'amd64' | 'arm64'> {
  const args = ['version', '--format', '{{.Server.Arch}}'];
  let engineArch = '';
  try {
    engineArch = (await execFileAsync(getDockerCmd(), args)).stdout.trim();
  } catch (err) {
    // Docker-compatible CLIs may not have this template field.
    getLogger()
      .child('ecs-network')
      .debug(`container engine architecture probe failed: ${describeDockerFailure(err, args)}`);
  }
  if (engineArch === 'arm64' || engineArch === 'aarch64') return 'arm64';
  if (engineArch === 'amd64' || engineArch === 'x86_64') return 'amd64';
  return process.arch === 'arm64' ? 'arm64' : 'amd64';
}

export function buildEndpointSubnet(subnetOctet: number): {
  cidr: string;
  sidecarIp: string;
} {
  if (subnetOctet < 1 || subnetOctet > 254 || !Number.isInteger(subnetOctet)) {
    throw new Error(
      `buildEndpointSubnet: subnetOctet must be an integer in 1..254 (got ${subnetOctet}).`
    );
  }
  return {
    cidr: `169.254.${subnetOctet}.0/24`,
    sidecarIp: `169.254.${subnetOctet}.2`,
  };
}

export interface TaskNetwork {
  networkId?: string;
  networkName: string;
  sidecarContainerId: string;
  sidecarIp: string;
  /** True: the caller owns network and sidecar, and `cleanupEcsRun()` must not tear them down. */
  ownedByCaller?: boolean;
}

export interface CreateTaskNetworkOptions {
  taskId?: string;
  prefix?: string;
  credentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  cluster?: string;
  skipPull?: boolean;
  networkName?: string;
  subnetOctet?: number;
}

async function createNetworkAndSidecar(args: {
  taskId?: string;
  networkName: string;
  cidr: string;
  sidecarIp: string;
  credentials?: CreateTaskNetworkOptions['credentials'];
  cluster?: string;
  skipPull: boolean;
}): Promise<{ networkId: string; sidecarContainerId: string }> {
  const logger = getLogger().child('ecs-network');
  const { networkName, cidr, sidecarIp, credentials, cluster, skipPull } = args;

  const { image, platform } = await resolveMetadataEndpointImage();
  await pullImage(image, skipPull, platform);

  logger.info(`Creating docker network ${networkName} (subnet ${cidr})...`);
  const createArgs = [
    'network',
    'create',
    '--driver',
    'bridge',
    '--subnet',
    cidr,
    ...taskLabels(args.taskId),
    networkName,
  ];
  let networkId: string;
  try {
    networkId = (await execFileAsync(getDockerCmd(), createArgs)).stdout.trim();
  } catch (err) {
    throw new DockerRunnerError(
      `docker network create failed: ${describeDockerFailure(err, createArgs)}. ` +
        `Hint: another cdkd run may already own subnet ${cidr}; wait for it to ` +
        'finish, or remove the leftover network with `docker network ls` + ' +
        '`docker network rm`. `cdkd local run-task` always uses ' +
        '169.254.170.0/24, where AWS SDKs read task-role credentials, as does a ' +
        '`cdkd local start-service` / `start-alb` run with `--assume-role`, so ' +
        'only one of them can be active at a time.'
    );
  }

  const sidecarArgs: string[] = [
    'run',
    '-d',
    '--rm',
    '--platform',
    platform,
    ...taskLabels(args.taskId),
    '--name',
    taskSidecarName(networkName),
    '--network',
    networkName,
    '--ip',
    sidecarIp,
  ];
  const sidecarEnv: Record<string, string> = {};
  if (credentials) {
    // cdkd-local-env-identity: `options.taskCredentials`, which has exactly two
    // sources and never `process.env` — `--assume-task-role`'s own STS hop, or
    // `resolveProfileCredentials(profile)`, which asks for the profile through
    // `ignoreAssumedRole: true`. So a `--role-arn` assumed role reaches neither
    // arm. Both are identities the user named for the task on purpose. Stated
    // as two because a third arm added later must be judged rather than
    // inherit this verdict.
    sidecarEnv['AWS_ACCESS_KEY_ID'] = credentials.accessKeyId;
    sidecarEnv['AWS_SECRET_ACCESS_KEY'] = credentials.secretAccessKey;
    if (credentials.sessionToken) {
      sidecarEnv['AWS_SESSION_TOKEN'] = credentials.sessionToken;
    }
  }
  if (cluster) sidecarEnv['CLUSTER'] = cluster;
  const {
    flags: sidecarFlags,
    sensitiveEnv: sidecarSensitiveEnv,
    collisions: sidecarCollisions,
  } = partitionSensitiveEnv(sidecarEnv, SENSITIVE_ENV_KEYS, {
    subject: `Sidecar '${taskSidecarName(networkName)}'`,
  });
  sidecarArgs.push(...sidecarFlags);
  if (sidecarCollisions.length > 0) {
    logger.warn(
      `Sidecar env var(s) ${sidecarCollisions.map((k) => JSON.stringify(k)).join(', ')} share a name with a variable the container client reads (docker, or the CDK_DOCKER binary) and were NOT passed to the sidecar at all (they would hijack that client).`
    );
  }
  sidecarArgs.push(dockerImageOperand(image));
  warnFinchArgvExposure(Object.keys(sidecarSensitiveEnv));

  logger.info(`Starting ECS local-container-endpoints sidecar at ${sidecarIp}...`);
  try {
    const { stdout } = await execFileAsync(getDockerCmd(), sidecarArgs, {
      maxBuffer: 10 * 1024 * 1024,
      env: dockerSpawnEnvWithSensitive(sidecarSensitiveEnv),
    });
    return { networkId, sidecarContainerId: stdout.trim() };
  } catch (err) {
    await destroyNetworkOnly(networkName);
    throw new DockerRunnerError(
      `Failed to start metadata-endpoints sidecar: ${describeDockerFailure(err, sidecarArgs)}`
    );
  }
}

export function newTaskNetworkName(prefix = 'cdkd-local'): string {
  return `${prefix}-task-${randomBytes(4).toString('hex')}`;
}

export function taskSidecarName(networkName: string): string {
  return `${networkName}-metadata`;
}

/** The sidecar must be up before any user container starts. */
export async function createTaskNetwork(
  options: CreateTaskNetworkOptions = {}
): Promise<TaskNetwork> {
  const networkName = options.networkName ?? newTaskNetworkName(options.prefix);
  const { cidr, sidecarIp } =
    options.subnetOctet === undefined
      ? { cidr: DEFAULT_METADATA_ENDPOINT_SUBNET, sidecarIp: METADATA_ENDPOINT_IP }
      : buildEndpointSubnet(options.subnetOctet);
  const { networkId, sidecarContainerId } = await createNetworkAndSidecar({
    ...(options.taskId && { taskId: options.taskId }),
    networkName,
    cidr,
    sidecarIp,
    skipPull: options.skipPull ?? false,
    ...(options.credentials !== undefined ? { credentials: options.credentials } : {}),
    ...(options.cluster !== undefined ? { cluster: options.cluster } : {}),
  });
  return { networkName, sidecarContainerId, sidecarIp, ...(options.taskId && { networkId }) };
}

export function buildMetadataEnv(opts: {
  containerName: string;
  roleArn?: string;
  region?: string;
  sidecarIp?: string;
}): Record<string, string> {
  const ip = opts.sidecarIp ?? METADATA_ENDPOINT_IP;
  const env: Record<string, string> = {
    ECS_CONTAINER_METADATA_URI_V4: `http://${ip}/v4/${opts.containerName}`,
    ECS_CONTAINER_METADATA_URI: `http://${ip}/v3/${opts.containerName}`,
  };
  if (opts.roleArn) {
    // SDKs resolve `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` only against 169.254.170.2.
    if (ip !== METADATA_ENDPOINT_IP) {
      throw new DockerRunnerError(
        `A task role needs the metadata sidecar at ${METADATA_ENDPOINT_IP} (SDKs read task-role ` +
          `credentials only from there), but this task's network put it at ${ip}.`
      );
    }
    // Use `/creds`: the sidecar's `/role/<arn>` route answers 404 for an ARN path.
    env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = TASK_ROLE_CREDENTIALS_PATH;
  }
  if (opts.region) env['AWS_REGION'] = opts.region;
  return env;
}

export async function destroyTaskNetwork(net: TaskNetwork | undefined): Promise<void> {
  if (!net) return;
  await removeContainer(net.sidecarContainerId);
  await destroyNetworkOnly(net.networkName);
}

async function destroyNetworkOnly(networkName: string): Promise<void> {
  if (!networkName) return;
  const logger = getLogger().child('ecs-network');
  const rmArgs = ['network', 'rm', networkName];
  try {
    await execFileAsync(getDockerCmd(), rmArgs);
    logger.debug(`Removed docker network ${networkName}`);
  } catch (err) {
    logger.debug(`docker network rm ${networkName} failed: ${describeDockerFailure(err, rmArgs)}`);
  }
}
