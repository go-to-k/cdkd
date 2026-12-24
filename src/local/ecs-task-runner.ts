import { taskLabels } from './ecs-task-runner/detached-record.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  containsDynamicReference,
  envVarsExpandedKeys,
  firstUsableRegion,
  resolveDynamicReferencesInEnv,
} from 'cdk-local/internal';
import { createCallerDynamicReferenceResolver } from './dynamic-reference.js';
import {
  dockerSpawnEnvWithSensitive,
  getDockerCmd,
  describeDockerFailure,
  finchSecretArgvRefusal,
  isDockerClientEnvKey,
  isMalformedEnvKey,
  warnFinchArgvExposure,
} from '../utils/docker-cmd.js';
import { displayIdent, safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';
import {
  CONTAINER_LOG_DRAIN_TIMEOUT_MS,
  DockerRunnerError,
  pullImage,
  removeContainer,
} from './docker-runner.js';
import {
  createTaskNetwork,
  destroyTaskNetwork,
  newTaskNetworkName,
  taskSidecarName,
  resolveMetadataEndpointImage,
} from './ecs-network.js';
import { resolveEcsSecrets } from './ecs-secrets-resolver.js';
import type { ResolvedEcsContainer, ResolvedEcsTask } from './ecs-task-resolver.js';
import {
  EcsTaskRunnerError,
  type EcsRunState,
  type RunEcsTaskOptions,
  type RunEcsTaskResult,
} from './ecs-task-runner/types.js';
import { interruptedError, namedSubject, runDockerStep } from './ecs-task-runner/cleanup.js';
import {
  awaitDependencies,
  buildDependencyGraph,
  streamContainerLogs,
  topoSort,
  waitForContainerExit,
} from './ecs-task-runner/containers.js';
import { prepareImages, realizeDockerVolumes } from './ecs-task-runner/images.js';
import { logPublishedHostPorts } from './ecs-task-runner/host-ports.js';
import {
  buildDockerRunArgs,
  dynamicReferenceEnvKeys,
  groupSecretsByContainer,
  overriddenEnvKeys,
} from './ecs-task-runner/docker-run-args.js';

export {
  EcsTaskRunnerError,
  EcsTaskInterruptedError,
  IN_FLIGHT_STEP_TIMEOUT_MS,
  createEcsRunState,
} from './ecs-task-runner/types.js';
export type {
  RunEcsTaskOptions,
  EcsRunState,
  InFlightDockerStep,
  RunEcsTaskResult,
} from './ecs-task-runner/types.js';
export { cleanupEcsRun } from './ecs-task-runner/cleanup.js';
export { buildDependencyGraph, topoSort } from './ecs-task-runner/containers.js';
export { buildDockerRunArgs } from './ecs-task-runner/docker-run-args.js';

import {
  getActiveWorkloadAwsWiring,
  resolveContainerRegion,
  warnAwsEmulatorStateSourceHint,
} from './local-aws-wiring.js';
import {
  removeNamespaceForwarder,
  startNamespaceForwarder,
} from './ecs-task-runner/loopback-forwarder.js';

const execFileAsync = promisify(execFile);

export function mergeHostGatewayAddHostFlags(
  addHostFlags: ReadonlyArray<string> | undefined,
  hostGatewayExtraHosts: ReadonlyArray<{ host: string; ip: string }> | undefined
): string[] {
  return [
    ...(addHostFlags ?? []),
    ...(hostGatewayExtraHosts ?? []).flatMap((h) => ['--add-host', `${h.host}:${h.ip}`]),
  ];
}

export function loopbackPortClash(
  container: Pick<ResolvedEcsContainer, 'portMappings'>,
  loopbackPorts: readonly number[],
  joined: boolean
): number | undefined {
  if (!joined) return undefined;
  return container.portMappings.find(
    (pm) => pm.protocol !== 'udp' && loopbackPorts.includes(pm.containerPort)
  )?.containerPort;
}

export function describeDetachedForwarders(state: EcsRunState): string | undefined {
  const joined = state.forwarders.filter((f) => f.joined);
  if (joined.length === 0) return undefined;
  const containers = joined.map((f) => f.container).join(', ');
  const forwarders = joined.map((f) => f.name).join(', ');
  return safeMsg`Under the loopback AWS endpoint, these task containers share the network of a forwarder container, so that filter does not list them: ${containers}. Remove them before their forwarders: ${forwarders}.`;
}

const DROPPED_ENTRY = /(?:^|: )(?:Environment|Secret) '.*' dropped:/;

export async function runEcsTask(
  task: ResolvedEcsTask,
  options: RunEcsTaskOptions,
  state: EcsRunState
): Promise<RunEcsTaskResult> {
  const logger = getLogger();

  if (task.containers.length === 0) {
    throw new EcsTaskRunnerError(
      `Task '${task.taskDefinitionLogicalId}' has no containers — nothing to run.`
    );
  }

  for (const w of task.warnings) logger.warn(w);
  warnAwsEmulatorStateSourceHint(
    task.warnings.filter((w) => DROPPED_ENTRY.test(w)).length,
    options.stateSourceGiven === true
  );

  const dag = buildDependencyGraph(task.containers);
  const startOrder = topoSort(dag, task.containers);

  // Finch puts `-e KEY` values on the limactl argv: refuse before preparing images, fetching
  // secrets or creating resources.
  const finchRefusals: string[] = [];
  for (const c of task.containers) {
    const refusal = finchSecretArgvRefusal(
      [
        ...c.secrets.map((s) => s.name),
        ...(c.droppedSecretNames ?? []).filter((n) =>
          overriddenEnvKeys(options.envOverrides, c.name).includes(n)
        ),
        ...(c.resolvedDynamicReferenceKeys ?? []),
        ...dynamicReferenceEnvKeys(c, options.envOverrides),
        ...overriddenEnvKeys(options.envOverrides, c.name).filter((n) =>
          envVarsExpandedKeys().has(n)
        ),
      ].filter((n) => !isMalformedEnvKey(n) && !isDockerClientEnvKey(n)),
      `Container ${displayIdent(c.name)}`
    );
    if (refusal !== undefined) finchRefusals.push(refusal);
  }
  if (finchRefusals.length > 0) throw new EcsTaskRunnerError(finchRefusals.join('\n'));

  // Never resolve dynamic references in Command/EntryPoint/health check: the secret would land on
  // the `docker run` argv.
  const argvRefusals: string[] = [];
  for (const c of task.containers) {
    const fields: Array<[string, string[] | undefined]> = [
      ['Command', c.command],
      ['EntryPoint', c.entryPoint],
      ['HealthCheck.Command', c.healthCheck?.command],
    ];
    for (const [field, argv] of fields) {
      if (argv?.some((a) => containsDynamicReference(a))) {
        // cdkd-raw-beside-safe: `field` is one of the three literal labels above.
        argvRefusals.push(
          `Container ${displayIdent(c.name)}: ${field} carries a CloudFormation dynamic reference ({{resolve:...}}). ` +
            'cdkd resolves dynamic references only in Environment, because resolving one here would put the secret on the docker run argv. ' +
            'Move the value into an Environment variable or a Secrets entry.'
        );
      }
    }
  }
  if (argvRefusals.length > 0) throw new EcsTaskRunnerError(argvRefusals.join('\n'));

  const imagePlan = options.imagePlanByContainer ?? new Map<string, string>();
  if (!options.imagePlanByContainer) {
    await prepareImages(task, imagePlan, options);
  }

  // Secrets whose key `--env-vars` overrides must not be fetched: the caller may lack credentials
  // for them.
  const allSecrets: { containerName: string; name: string; valueFrom: string }[] = [];
  for (const c of task.containers) {
    const overridden = new Set(overriddenEnvKeys(options.envOverrides, c.name));
    for (const s of c.secrets) {
      if (overridden.has(s.name)) {
        logger.debug(
          safeMsg`Secret ${displayIdent(c.name)}.${displayIdent(s.name)} not fetched: --env-vars gives this key.`
        );
        continue;
      }
      allSecrets.push({ containerName: c.name, name: s.name, valueFrom: s.valueFrom });
    }
  }
  const resolvedSecrets = await resolveEcsSecrets(allSecrets, {
    ...(options.region !== undefined && { region: options.region }),
  });
  const secretsByContainer = groupSecretsByContainer(resolvedSecrets);

  const dynamicEnvByContainer = new Map<
    string,
    { env: Record<string, string>; resolvedKeys: string[] }
  >();
  const dynamicRefs = createCallerDynamicReferenceResolver(options.profile);
  try {
    for (const c of task.containers) {
      const tokenKeys = new Set(dynamicReferenceEnvKeys(c, options.envOverrides));
      if (tokenKeys.size === 0) continue;
      dynamicEnvByContainer.set(
        c.name,
        await resolveDynamicReferencesInEnv(c.environment, {
          workload: { containerName: c.name },
          region: firstUsableRegion(
            options.stateRecordRegion,
            options.stackRegion,
            task.stack.region,
            options.region
          ),
          label: `Container ${c.name}`,
          skipKeys: new Set(Object.keys(c.environment).filter((k) => !tokenKeys.has(k))),
          resolver: dynamicRefs,
        })
      );
    }
  } finally {
    dynamicRefs.dispose();
  }

  if (options.existingNetwork) {
    state.network = { ...options.existingNetwork, ownedByCaller: true };
  } else {
    const networkName = newTaskNetworkName(options.cluster);
    const sidecar = await resolveMetadataEndpointImage();
    await pullImage(sidecar.image, options.skipPull, sidecar.platform);
    const netCreateOpts: Parameters<typeof createTaskNetwork>[0] = {
      prefix: options.cluster,
      networkName,
      skipPull: true,
    };
    if (state.taskId) netCreateOpts.taskId = state.taskId;
    if (options.taskCredentials) netCreateOpts.credentials = options.taskCredentials;
    if (options.cluster) netCreateOpts.cluster = options.cluster;
    // A task role needs the default 169.254.170.0/24: SDKs read relative credential URIs only from
    // 169.254.170.2.
    if (options.subnetOctet !== undefined && !options.taskRoleArn) {
      netCreateOpts.subnetOctet = options.subnetOctet;
    }
    await runDockerStep(
      state,
      () => createTaskNetwork(netCreateOpts),
      (net) => {
        state.network = net;
      },
      () =>
        destroyTaskNetwork({
          networkName,
          sidecarContainerId: taskSidecarName(networkName),
          sidecarIp: '',
        }),
      namedSubject([
        {
          kind: 'container',
          name: taskSidecarName(networkName),
          rm: 'docker rm -f',
          list: 'docker ps -a',
        },
        { kind: 'network', name: networkName, rm: 'docker network rm', list: 'docker network ls' },
      ])
    );
  }
  if (!state.network) throw interruptedError();

  const volumeByName = await realizeDockerVolumes(task.volumes, state);
  if (state.closing) throw interruptedError();

  const mergedAddHostFlags = mergeHostGatewayAddHostFlags(
    options.addHostFlags,
    options.hostGatewayExtraHosts
  );

  const containerRegion = await resolveContainerRegion({
    region: options.region,
    stackRegion: options.stackRegion ?? task.stack.region,
    stateRegion: options.stateRecordRegion,
    profile: options.profile,
  });

  if (!options.skipHostPortPublish) {
    logPublishedHostPorts(task, {
      overrides: options.hostPortOverrides,
      containerHost: options.containerHost,
    });
  }

  const dockerCmds = new Map<string, string[]>();
  const dockerLoopbackPorts = new Map<string, number[]>();
  const dockerForwarders = new Map<
    string,
    NonNullable<ReturnType<typeof buildDockerRunArgs>['forwarder']>
  >();
  const dockerNames = new Map<string, string>();
  const dockerEnvs = new Map<string, Record<string, string>>();
  for (const container of task.containers) {
    const image = imagePlan.get(container.name);
    if (!image) {
      throw new EcsTaskRunnerError(
        `Internal: no resolved image for container '${container.name}'.`
      );
    }
    const dynamic = dynamicEnvByContainer.get(container.name);
    const built = buildDockerRunArgs({
      task,
      container: dynamic ? { ...container, environment: dynamic.env } : container,
      plaintextEnvKeys: [
        ...(container.resolvedDynamicReferenceKeys ?? []),
        ...(dynamic?.resolvedKeys ?? []),
      ],
      image,
      network: state.network.networkName,
      volumeByName,
      secrets: secretsByContainer.get(container.name) ?? [],
      envOverrides: options.envOverrides,
      containerHost: options.containerHost,
      roleArn: options.taskRoleArn,
      platformOverride: options.platformOverride,
      region: containerRegion,
      sidecarIp: state.network.sidecarIp,
      ...(options.skipHostPortPublish ? { skipHostPortPublish: true } : {}),
      ...(mergedAddHostFlags.length > 0 ? { addHostFlags: mergedAddHostFlags } : {}),
      ...((options.networkAliasesByContainer?.get(container.name)?.length ?? 0) > 0
        ? { networkAliases: options.networkAliasesByContainer!.get(container.name)! }
        : {}),
      ...(options.profileCredentialsFile && {
        profileCredentialsFile: options.profileCredentialsFile,
      }),
      ...(options.mixedModeRealCredentials && {
        mixedModeRealCredentials: options.mixedModeRealCredentials,
      }),
      ...(options.mixedModeRealTaskCredentials && {
        mixedModeRealTaskCredentials: options.mixedModeRealTaskCredentials,
      }),
      ...(options.emulatorTaskCredentials && {
        emulatorTaskCredentials: options.emulatorTaskCredentials,
      }),
    });
    dockerCmds.set(container.name, built.args);
    dockerLoopbackPorts.set(container.name, built.loopbackPorts);
    if (built.forwarder) dockerForwarders.set(container.name, built.forwarder);
    dockerNames.set(container.name, built.dockerName);
    dockerEnvs.set(container.name, built.sensitiveEnv);
    // Warn about collisions here, outside the start loop, so every container is reported and not
    // as a "docker run failed".
    if (built.collisions.length > 0) {
      logger.warn(
        `Container '${container.name}': secret(s) ${built.collisions.map((k) => JSON.stringify(k)).join(', ')} share a name with a variable the container client reads (docker, or the CDK_DOCKER binary) or have a malformed name (empty, or containing '=' / NUL), and were NOT passed to the container at all (a colliding name would hijack that client; a malformed name cannot form a valid environment variable). Rename the secret if the container needs it.`
      );
    }
  }

  const startedByName = new Map<string, { id: string; container: ResolvedEcsContainer }>();
  for (const containerName of startOrder) {
    const container = task.containers.find((c) => c.name === containerName)!;
    await awaitDependencies(container, startedByName);
    if (state.closing) throw interruptedError();

    let args = dockerCmds.get(container.name)!;
    const dockerName = dockerNames.get(container.name)!;
    const loopbackPorts = dockerLoopbackPorts.get(container.name) ?? [];
    const forwarderWiring = getActiveWorkloadAwsWiring();
    const forwarder = dockerForwarders.get(container.name);
    let joined: string | undefined;
    if (loopbackPorts.length > 0 && forwarderWiring && forwarder) {
      if (
        await startNamespaceForwarder(
          state,
          forwarder,
          container.name,
          loopbackPorts,
          forwarderWiring
        )
      ) {
        args = forwarder.args;
        joined = forwarder.name;
      }
    }
    logger.info(`Starting container '${container.name}' (image=${imagePlan.get(container.name)})`);
    if (state.taskId) args = [args[0]!, ...taskLabels(state.taskId), ...args.slice(1)];
    const sensitiveEnv = dockerEnvs.get(container.name)!;
    warnFinchArgvExposure(Object.keys(sensitiveEnv));
    const id = await runDockerStep(
      state,
      async () => {
        try {
          const { stdout } = await execFileAsync(getDockerCmd(), args, {
            maxBuffer: 10 * 1024 * 1024,
            env: dockerSpawnEnvWithSensitive(sensitiveEnv),
          });
          return stdout.trim();
        } catch (err) {
          // Never echo the raw exec error: it contains the whole `docker run` argv, including `-e
          // KEY=value` secrets.
          throw new DockerRunnerError(
            `docker run failed for container '${container.name}': ${describeDockerFailure(err, args)}`
          );
        }
      },
      (startedId) => {
        state.startedContainers.push({ name: container.name, id: startedId });
        // Mark joined here, not after the step: cleanup waits for `record`, so a ^C now must
        // already see it.
        if (joined !== undefined) {
          const owner = state.forwarders.find((f) => f.name === joined);
          if (owner) owner.joined = true;
        }
      },
      () => removeContainer(dockerName, { removeAnonymousVolumes: true }),
      namedSubject([
        { kind: 'container', name: dockerName, rm: 'docker rm -f -v', list: 'docker ps -a' },
      ])
    ).catch(async (err: unknown) => {
      const started = state.startedContainers.some((c) => c.name === container.name);
      if (joined !== undefined && !started) await removeNamespaceForwarder(state, joined);
      throw err;
    });
    startedByName.set(container.name, { id, container });

    if (!options.detach) {
      state.logStreams.push({ containerId: id, stream: streamContainerLogs(container.name, id) });
    }
  }

  if (options.detach) {
    return { exitCode: 0, state };
  }

  const essential = task.containers.find((c) => c.essential) ?? task.containers[0]!;
  const essentialId = startedByName.get(essential.name)?.id;
  if (!essentialId) {
    throw new EcsTaskRunnerError(`Essential container '${essential.name}' did not start.`);
  }
  const exitCode = await waitForContainerExit(essentialId);
  const essentialLogs = state.logStreams.find((l) => l.containerId === essentialId);
  if (essentialLogs) await essentialLogs.stream.drain(CONTAINER_LOG_DRAIN_TIMEOUT_MS);
  const clash = loopbackPortClash(
    essential,
    dockerLoopbackPorts.get(essential.name) ?? [],
    state.forwarders.some((f) => f.joined && f.container === dockerNames.get(essential.name))
  );
  if (exitCode !== 0 && clash !== undefined) {
    logger.warn(
      safeMsg`Container ${essential.name} exited with code ${exitCode} and listens on port ${clash}, which is also the loopback AWS endpoint's port: cdkd's forwarder holds 127.0.0.1:${clash} inside the task to reach the endpoint, so the app cannot bind it. Run the endpoint on another port.`
    );
  }
  return { exitCode, essentialContainerName: essential.name, state };
}
