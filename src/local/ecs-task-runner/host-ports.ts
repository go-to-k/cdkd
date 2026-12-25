import type { ResolvedEcsContainer, ResolvedEcsTask } from '../ecs-task-resolver.js';
import { injectiveKey } from '../../state/record-keys.js';
import { safeMsg } from '../../utils/display-safe.js';
import { getLogger } from '../../utils/logger.js';
import { formatAuthority } from '../../utils/url-authority.js';
import { EcsTaskRunnerError } from './types.js';

export type HostPortOverrides = Record<number, number>;

type PortTask = Pick<ResolvedEcsTask, 'containers'>;
type PortMapping = ResolvedEcsContainer['portMappings'][number];

function publishedHostPort(pm: PortMapping): number {
  return pm.hostPort ?? pm.containerPort;
}

export function applyHostPortOverrides(
  task: PortTask,
  overrides: HostPortOverrides | undefined
): void {
  if (!overrides) return;
  const applied = new Set<number>();
  for (const container of task.containers) {
    for (const pm of container.portMappings) {
      const hostPort = overrides[pm.containerPort];
      if (hostPort === undefined) continue;
      pm.hostPort = hostPort;
      applied.add(pm.containerPort);
    }
  }
  const unmatched = Object.keys(overrides)
    .map(Number)
    .filter((port) => !applied.has(port))
    .sort((a, b) => a - b);
  if (unmatched.length > 0) {
    const declared = [
      ...new Set(task.containers.flatMap((c) => c.portMappings.map((pm) => pm.containerPort))),
    ].sort((a, b) => a - b);
    const declares =
      declared.length > 0
        ? safeMsg`Its PortMappings declare: ${declared.join(', ')}.`
        : 'The task definition declares no PortMappings.';
    getLogger().warn(
      safeMsg`--host-port names container port ${unmatched.join(', ')}, which no container in the task definition publishes; ignoring it. ${declares}`
    );
  }
  refuseOverrideCollision(task, overrides);
}

function refuseOverrideCollision(task: PortTask, overrides: HostPortOverrides): void {
  const publishers = new Map<
    string,
    { published: string; containers: Set<string>; mappingsByContainerPort: Map<number, number> }
  >();
  for (const container of task.containers) {
    for (const pm of container.portMappings) {
      const hostPort = publishedHostPort(pm);
      if (hostPort === 0) continue;
      const key = injectiveKey(hostPort, pm.protocol);
      const entry = publishers.get(key) ?? {
        published: [hostPort, pm.protocol].join('/'),
        containers: new Set<string>(),
        mappingsByContainerPort: new Map<number, number>(),
      };
      entry.containers.add(container.name);
      entry.mappingsByContainerPort.set(
        pm.containerPort,
        (entry.mappingsByContainerPort.get(pm.containerPort) ?? 0) + 1
      );
      publishers.set(key, entry);
    }
  }
  const flagFor = (port: number): string => `--host-port ${port}=${overrides[port]}`;
  for (const entry of publishers.values()) {
    const mappings = [...entry.mappingsByContainerPort.values()].reduce((a, b) => a + b, 0);
    if (mappings < 2) continue;
    const named = [...entry.mappingsByContainerPort.keys()].filter(
      (port) => overrides[port] !== undefined
    );
    if (named.length === 0) continue;
    const shared = named.filter((port) => (entry.mappingsByContainerPort.get(port) ?? 0) > 1);
    const remedy =
      shared.length > 0
        ? safeMsg`The flag moves every port mapping of a container port and cannot name one container, so drop ${shared.map(flagFor).join(' and ')} and give each mapping its own HostPort in the task definition.`
        : 'Give each container port its own host port.';
    throw new EcsTaskRunnerError(
      safeMsg`${named.map(flagFor).join(' and ')} would publish host port ${entry.published} from more than one port mapping (containers ${[...entry.containers].join(', ')}), and Docker publishes a host port once. ${remedy}`
    );
  }
}

export function logPublishedHostPorts(
  task: PortTask,
  opts: { overrides: HostPortOverrides | undefined; containerHost: string }
): void {
  const logger = getLogger();
  for (const container of task.containers) {
    for (const pm of container.portMappings) {
      const hostPort = publishedHostPort(pm);
      if (hostPort === 0) {
        logger.info(
          safeMsg`Container ${container.name} container port ${pm.containerPort}/${pm.protocol} is published on a host port Docker assigns.`
        );
        continue;
      }
      const note = opts.overrides?.[pm.containerPort] !== undefined ? ' (--host-port)' : '';
      logger.info(
        safeMsg`Container ${container.name} container port ${pm.containerPort}/${pm.protocol} is published on ${formatAuthority(opts.containerHost, hostPort)}${note}.`
      );
    }
  }
}
