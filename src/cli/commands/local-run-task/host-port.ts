import { InvalidArgumentError } from 'commander';
import type { HostPortOverrides } from '../../../local/ecs-task-runner/host-ports.js';

export function parseHostPortOption(
  value: string,
  previous: HostPortOverrides | undefined
): HostPortOverrides {
  const m = /^(\d+)=(\d+)$/.exec(value.trim());
  if (!m) {
    throw new InvalidArgumentError('Expected <containerPort>=<hostPort>, for example 80=8080.');
  }
  const containerPort = Number(m[1]);
  const hostPort = Number(m[2]);
  for (const [label, port] of [
    ['container', containerPort],
    ['host', hostPort],
  ] as const) {
    if (port < 1 || port > 65535) {
      throw new InvalidArgumentError(`The ${label} port must be between 1 and 65535.`);
    }
  }
  return { ...previous, [containerPort]: hostPort };
}
