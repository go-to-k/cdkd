import { execFile } from 'node:child_process';
import { taskLabels } from './ecs-task-runner/detached-record.js';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import {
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

/**
 * Docker network + AWS-published metadata-endpoints sidecar lifecycle for
 * `cdkd local run-task`. The sidecar (a small Go binary maintained by
 * awslabs) is started at `169.254.170.2` on the per-task docker network so
 * containers can hit `http://169.254.170.2/v4/<container-id>` for task
 * metadata AND `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/creds` for IAM
 * task-role credentials (the sidecar holds the already-assumed role's
 * credentials, so `/creds` serves exactly those). cdkd does NOT re-implement the sidecar
 * — pulling the AWS-published image keeps cdkd in lock-step with whatever
 * ECS-Agent fidelity AWS chooses to provide. The `cdkd local start-service`
 * / `start-alb` shared-network shape lives in cdk-local's bundled ECS
 * service emulator engine (see `src/cli/commands/ecs-service-emulator.ts`).
 */

/** AWS-published sidecar image (latest tag). amd64 is the only image AWS ships. */
export const METADATA_ENDPOINT_IMAGE = 'amazon/amazon-ecs-local-container-endpoints:latest-amd64';

/**
 * Default well-known IP for the ECS local-container-endpoints sidecar —
 * matches the documented AWS task-metadata endpoint address. Containers
 * inject `ECS_CONTAINER_METADATA_URI_V4=http://169.254.170.2/v4/<id>`
 * to reach it.
 */
export const METADATA_ENDPOINT_IP = '169.254.170.2';

/**
 * The metadata sidecar's credentials route. The sidecar is started with the
 * task role's already-assumed credentials, so `/creds` serves exactly those.
 */
export const TASK_ROLE_CREDENTIALS_PATH = '/creds';

/** Default subnet — used when no `subnetOctet` override is supplied. */
const DEFAULT_METADATA_ENDPOINT_SUBNET = '169.254.170.0/24';

/**
 * Pure-functional subnet allocator. `cdkd local run-task` uses the
 * default subnet (`subnetOctet=170`). The link-local 169.254.0.0/16
 * space is reserved AWS-wide for cloud metadata so collisions with
 * user workloads are unlikely. `subnetOctet` is the second-from-last
 * byte of the network: 170 → 169.254.170.0/24 (default). Valid range
 * is 1..254.
 */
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
  /** Generated docker network name (`<prefix>-task-<rand>`). */
  networkName: string;
  /** Container id of the metadata-endpoints sidecar. Cleaned up at teardown. */
  sidecarContainerId: string;
  /**
   * Resolved sidecar IP for THIS network instance — `169.254.170.2`
   * for the run-task default. Containers' `ECS_CONTAINER_METADATA_URI_V4`
   * is derived from this.
   */
  sidecarIp: string;
  /**
   * When true, the network + sidecar are owned by the caller (the CLI
   * created them once and reuses across every task boot in the run)
   * and `cleanupEcsRun()` MUST NOT teardown — only the caller tears
   * down at the end of the CLI lifecycle. When false / undefined,
   * the task runner owns the lifecycle (the pre-existing
   * `cdkd local run-task` shape: one network per task, torn down
   * with the task).
   */
  ownedByCaller?: boolean;
}

export interface CreateTaskNetworkOptions {
  taskId?: string;
  /**
   * Docker network name prefix. Default `cdkd-local`; the runner injects
   * the CLI's `--cluster <name>`. The full name is `<prefix>-task-<rand>`.
   */
  prefix?: string;
  /**
   * When set, the sidecar receives `AWS_ACCESS_KEY_ID` /
   * `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN` env vars so its
   * `/creds` endpoint serves these creds to the user
   * containers. When unset, the sidecar falls back to its default
   * credential chain (typically empty — the user containers will get
   * 4xx from the credentials endpoint, mimicking IAM-misconfigured prod).
   */
  credentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  /** `--cluster <name>` value. Forwarded to the sidecar's `CLUSTER` env. */
  cluster?: string;
  /** Skip `docker pull <sidecar>`. */
  skipPull?: boolean;
  /**
   * The full network name, from {@link newTaskNetworkName}. Lets a caller name
   * the network and its sidecar before `createTaskNetwork` returns, to remove
   * them if it never does (issue #4495). Default: a fresh one from `prefix`.
   */
  networkName?: string;
  /**
   * Optional second-from-last octet of the link-local /24 subnet
   * (1..254). Default 170 (the AWS-documented metadata-endpoint subnet).
   */
  subnetOctet?: number;
}

/**
 * Internal helper that creates the docker network, pulls the sidecar image,
 * and starts the sidecar at the documented IP. Throws `DockerRunnerError`
 * with a hint when the network already exists (the typical "leftover from
 * previous run" path). Used by `createTaskNetwork` (per-task) only;
 * `cdkd local start-service` / `start-alb` share-network creation is owned
 * by cdk-local's bundled ECS service emulator engine.
 */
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

  await pullImage(METADATA_ENDPOINT_IMAGE, skipPull);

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
  // AWS credentials go to the sidecar as `-e KEY` (no `=value`) so they are
  // read from the spawn-time process env rather than the `docker run` argv,
  // where any local reader of `/proc/<pid>/cmdline` could see them. Mirrors
  // `runDetached` in `docker-runner.ts`. Non-credential env (e.g. CLUSTER)
  // stays as `-e KEY=value`.
  // `SENSITIVE_ENV_KEYS` (the three AWS credential names) is disjoint from
  // `DOCKER_CLIENT_ENV_KEYS`, so `collisions` is empty here today — but that is
  // NOT enforced by construction, so we still consume it and warn (and a unit
  // test in `docker-cmd.test.ts` fences the two sets against a future addition
  // to either).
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
  sidecarArgs.push(METADATA_ENDPOINT_IMAGE);
  // Under finch's Lima VM these credential values reach the limactl argv (#3600).
  warnFinchArgvExposure(Object.keys(sidecarSensitiveEnv));

  logger.info(`Starting ECS local-container-endpoints sidecar at ${sidecarIp}...`);
  try {
    const { stdout } = await execFileAsync(getDockerCmd(), sidecarArgs, {
      maxBuffer: 10 * 1024 * 1024,
      // The `-e KEY` (value-less) credential flags read their values from
      // here, so credentials never reach the `docker run` argv.
      env: dockerSpawnEnvWithSensitive(sidecarSensitiveEnv),
    });
    return { networkId, sidecarContainerId: stdout.trim() };
  } catch (err) {
    await destroyNetworkOnly(networkName);
    // `sidecarArgs` carries `-e CLUSTER=<value>` (credentials travel as
    // value-less `-e KEY`), and `execFile` folds the whole command line into
    // `err.message` -- so the text is composed through the redacting
    // composer (issue #2440).
    throw new DockerRunnerError(
      `Failed to start metadata-endpoints sidecar: ${describeDockerFailure(err, sidecarArgs)}`
    );
  }
}

/** A fresh per-task network name, `<prefix>-task-<rand>`. */
export function newTaskNetworkName(prefix = 'cdkd-local'): string {
  return `${prefix}-task-${randomBytes(4).toString('hex')}`;
}

/** The docker name of the metadata-endpoints sidecar on a per-task network. */
export function taskSidecarName(networkName: string): string {
  return `${networkName}-metadata`;
}

/**
 * Create the per-task docker network + start the metadata-endpoints
 * sidecar. The sidecar must come up at the well-known address BEFORE any
 * user container starts so the `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`
 * lookup at container start doesn't race.
 */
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

/**
 * Build the env var entries every user container needs so its AWS SDK
 * picks up the sidecar. `<container-id>` is replaced by the actual docker
 * id post-`run` — at this point we use the container name as a stable
 * proxy since the metadata endpoint accepts a name lookup.
 *
 * `roleArn` is the optional task role ARN. When set, containers get
 * `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/creds` so AWS SDK clients pull
 * the assumed creds from the sidecar, which must then sit at
 * `169.254.170.2`; when unset, the variable is omitted (containers fall
 * back to whichever credentials AWS SDK chains find).
 */
export function buildMetadataEnv(opts: {
  containerName: string;
  roleArn?: string;
  region?: string;
  /**
   * Sidecar IP for this task's network. Defaults to the AWS-documented
   * `169.254.170.2` so `cdkd local run-task` keeps the canonical shape.
   * `cdkd local start-service` passes the per-replica IP allocated by
   * `buildEndpointSubnet(subnetOctet)` so each replica's containers
   * resolve their own sidecar (not a sibling replica's).
   */
  sidecarIp?: string;
}): Record<string, string> {
  const ip = opts.sidecarIp ?? METADATA_ENDPOINT_IP;
  const env: Record<string, string> = {
    ECS_CONTAINER_METADATA_URI_V4: `http://${ip}/v4/${opts.containerName}`,
    ECS_CONTAINER_METADATA_URI: `http://${ip}/v3/${opts.containerName}`,
  };
  if (opts.roleArn) {
    // SDKs resolve `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` only against the
    // fixed host 169.254.170.2, so a sidecar anywhere else serves nobody.
    if (ip !== METADATA_ENDPOINT_IP) {
      throw new DockerRunnerError(
        `A task role needs the metadata sidecar at ${METADATA_ENDPOINT_IP} (SDKs read task-role ` +
          `credentials only from there), but this task's network put it at ${ip}.`
      );
    }
    // The sidecar is handed the already-assumed role's credentials, so its
    // `/creds` route serves exactly those. Its `/role/<arn>` route answers 404
    // for an ARN path, so no container ever got task-role credentials
    // (go-to-k/cdkd#5763, mirroring go-to-k/cdk-local#853).
    env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = TASK_ROLE_CREDENTIALS_PATH;
  }
  if (opts.region) env['AWS_REGION'] = opts.region;
  return env;
}

/**
 * Tear down the metadata-endpoints sidecar + the docker network. Idempotent
 * — `docker rm -f` and `docker network rm` both swallow not-found errors
 * by design, and the function logs at debug instead of throwing.
 */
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
