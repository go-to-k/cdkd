import { execFile } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect } from 'node:net';
import { promisify } from 'node:util';
import { safeMsg, terminalSafe } from '../utils/display-safe.js';
import { describeDockerFailure, getDockerCmd } from '../utils/docker-cmd.js';
import { getLogger } from '../utils/logger.js';
import type { ResolvedEcsContainer, ResolvedEcsTask } from './ecs-task-resolver.js';
import { readContainerState, type ContainerState } from './ecs-task-runner/containers.js';

const execFileAsync = promisify(execFile);

/**
 * `cdkd local run-task --detach` waits until the task is healthy before it
 * exits (go-to-k/cdkd#8403). The health source is each essential container's
 * own `HealthCheck`, polled as a `HEALTHY` dependency is
 * (`readContainerState`); with none, the health check of the ALB / NLB target
 * group the same-template `AWS::ECS::Service` registers the task in, probed on
 * the host-published port. A container `HealthCheck` wins.
 */

/** Default for `--wait-timeout`, the cap a `HEALTHY` dependency waits. */
export const DEFAULT_WAIT_TIMEOUT_SECONDS = 300;

export interface TargetGroupProbe {
  /** The container the target group sends traffic to. */
  containerName: string;
  /** The target group's logical ID, for messages. */
  targetGroup: string;
  protocol: 'HTTP' | 'HTTPS' | 'TCP';
  /** The container port the health check reaches. */
  containerPort: number;
  /** HTTP(S) only. */
  path: string;
  /** HTTP(S) only: the `Matcher.HttpCode` ranges. */
  codes: [number, number][];
  /** The literal `Matcher.HttpCode`, for messages. */
  matcher: string;
}

export type HealthPlan =
  | { kind: 'container'; containers: string[] }
  | { kind: 'target-group'; probe: TargetGroupProbe }
  | { kind: 'none'; reason: string };

export type HealthResult =
  | { status: 'none'; reason: string }
  | {
      status: 'healthy';
      source: 'container-health-check' | 'target-group';
      containers: string[];
      url?: string;
    }
  | {
      status: 'unhealthy' | 'exited' | 'timeout';
      source: 'container-health-check' | 'target-group';
      container: string;
      exitCode?: number;
      url?: string;
    };

type Resources = Record<string, { Type?: unknown; Properties?: Record<string, unknown> }>;

function refTo(value: unknown): string | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const ref = (value as Record<string, unknown>)['Ref'];
    if (typeof ref === 'string') return ref;
  }
  return undefined;
}

function literalPort(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
}

/**
 * `Matcher.HttpCode` as ranges: `200`, `200,202`, `200-299`. Undefined when
 * it is not a literal in that form.
 */
export function parseHttpCodes(value: string): [number, number][] | undefined {
  const ranges: [number, number][] = [];
  for (const part of value.split(',')) {
    const m = /^\s*(\d{3})(?:\s*-\s*(\d{3}))?\s*$/.exec(part);
    if (!m) return undefined;
    const lo = Number(m[1]);
    const hi = m[2] ? Number(m[2]) : lo;
    if (hi < lo) return undefined;
    ranges.push([lo, hi]);
  }
  return ranges.length ? ranges : undefined;
}

/** One candidate: a service's `LoadBalancers` entry and its target group. */
interface Candidate {
  service: string;
  containerName: string;
  containerPort: number;
  targetGroup: string;
}

/**
 * Read the target group health check of the `AWS::ECS::Service` that runs
 * `taskDefinitionLogicalId` in the same template, with the ELB defaults for
 * what the template leaves out. Never guesses silently: several candidates
 * log which one was taken, and no usable one returns the reason.
 */
export function targetGroupProbe(
  resources: Resources,
  taskDefinitionLogicalId: string,
  containers: readonly ResolvedEcsContainer[]
): { probe: TargetGroupProbe } | { reason: string } {
  const essential = new Set(containers.filter((c) => c.essential).map((c) => c.name));
  const candidates: Candidate[] = [];
  const unreadable: string[] = [];
  for (const [service, r] of Object.entries(resources)) {
    if (r.Type !== 'AWS::ECS::Service') continue;
    if (refTo(r.Properties?.['TaskDefinition']) !== taskDefinitionLogicalId) continue;
    const lbs = r.Properties?.['LoadBalancers'];
    for (const lb of Array.isArray(lbs) ? lbs : []) {
      const entry = (lb ?? {}) as Record<string, unknown>;
      const containerName = entry['ContainerName'];
      const containerPort = literalPort(entry['ContainerPort']);
      const targetGroup = refTo(entry['TargetGroupArn']);
      if (typeof containerName !== 'string' || !containerPort || !targetGroup) {
        unreadable.push(service);
        continue;
      }
      if (resources[targetGroup]?.Type !== 'AWS::ElasticLoadBalancingV2::TargetGroup') {
        unreadable.push(service);
        continue;
      }
      candidates.push({ service, containerName, containerPort, targetGroup });
    }
  }
  if (!candidates.length) {
    return {
      reason: unreadable.length
        ? `the load balancer settings of service ${unreadable.join(', ')} are not literal values in this template`
        : 'no ECS service in this template registers the task definition with a load balancer target group',
    };
  }
  const chosen = candidates.find((c) => essential.has(c.containerName)) ?? candidates[0]!;
  const tgs = [...new Set(candidates.map((c) => c.targetGroup))];
  if (tgs.length > 1) {
    getLogger().warn(
      safeMsg`Several target groups health-check this task (${tgs.join(', ')}). Waiting on ${chosen.targetGroup} of service ${chosen.service}, container ${chosen.containerName}.`
    );
  }
  const props = resources[chosen.targetGroup]!.Properties ?? {};
  if (props['HealthCheckEnabled'] === false || props['HealthCheckEnabled'] === 'false') {
    return { reason: `target group ${chosen.targetGroup} has its health check disabled` };
  }
  const protocolValue = props['HealthCheckProtocol'] ?? props['Protocol'] ?? 'HTTP';
  if (protocolValue !== 'HTTP' && protocolValue !== 'HTTPS' && protocolValue !== 'TCP') {
    return {
      reason: `target group ${chosen.targetGroup} health-checks over ${String(protocolValue)}, which cdkd does not probe`,
    };
  }
  if (props['ProtocolVersion'] === 'GRPC') {
    return {
      reason: `target group ${chosen.targetGroup} health-checks over gRPC, which cdkd does not probe`,
    };
  }
  const portValue = props['HealthCheckPort'] ?? 'traffic-port';
  const containerPort =
    portValue === 'traffic-port' ? chosen.containerPort : literalPort(portValue);
  if (!containerPort) {
    return { reason: `target group ${chosen.targetGroup}'s HealthCheckPort is not a literal port` };
  }
  const pathValue = props['HealthCheckPath'] ?? '/';
  const matcher = (props['Matcher'] as Record<string, unknown> | undefined)?.['HttpCode'] ?? '200';
  if (typeof pathValue !== 'string' || typeof matcher !== 'string') {
    return {
      reason: `target group ${chosen.targetGroup}'s HealthCheckPath or Matcher is not a literal value`,
    };
  }
  const codes = parseHttpCodes(matcher);
  if (!codes)
    return {
      reason: `target group ${chosen.targetGroup}'s Matcher ${matcher} is not an HTTP code list`,
    };
  return {
    probe: {
      containerName: chosen.containerName,
      targetGroup: chosen.targetGroup,
      protocol: protocolValue,
      containerPort,
      path: pathValue.startsWith('/') ? pathValue : `/${pathValue}`,
      codes,
      matcher,
    },
  };
}

/** Decide what the wait watches: a container `HealthCheck` wins. */
export function planHealthWait(task: ResolvedEcsTask): HealthPlan {
  const checked = task.containers.filter((c) => c.essential && c.healthCheck).map((c) => c.name);
  if (checked.length) return { kind: 'container', containers: checked };
  const resources = (task.stack.template?.Resources ?? {}) as Resources;
  const found = targetGroupProbe(resources, task.taskDefinitionLogicalId, task.containers);
  if ('probe' in found) {
    const { probe } = found;
    const target = task.containers.find((c) => c.name === probe.containerName);
    if (target && publishedPort(target, probe.containerPort) !== undefined) {
      return { kind: 'target-group', probe };
    }
    return {
      kind: 'none',
      reason: `no essential container defines a HealthCheck, and container ${probe.containerName} does not publish port ${probe.containerPort}, which target group ${probe.targetGroup} health-checks`,
    };
  }
  return {
    kind: 'none',
    reason: `no essential container defines a HealthCheck, and ${found.reason}`,
  };
}

/** The host address a container port published on `--container-host` answers at. */
export function probeHost(containerHost: string): string {
  if (containerHost === '0.0.0.0' || containerHost === '') return '127.0.0.1';
  if (containerHost === '::') return '::1';
  return containerHost;
}

/** The host port Docker published for `containerPort`, as `docker-run-args.ts` maps it. */
export function publishedPort(
  container: ResolvedEcsContainer,
  containerPort: number
): number | undefined {
  const pm = container.portMappings.find(
    (p) => p.containerPort === containerPort && p.protocol === 'tcp'
  );
  return pm ? (pm.hostPort ?? pm.containerPort) : undefined;
}

/** One probe attempt: the status code, `0` for a TCP connect, undefined on failure. */
async function probeOnce(
  protocol: TargetGroupProbe['protocol'],
  host: string,
  port: number,
  path: string,
  timeoutMs: number
): Promise<number | undefined> {
  return new Promise((resolve) => {
    if (protocol === 'TCP') {
      const socket = connect({ host, port, timeout: timeoutMs });
      const done = (ok: boolean): void => {
        socket.destroy();
        resolve(ok ? 0 : undefined);
      };
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
      socket.once('timeout', () => done(false));
      return;
    }
    const request = protocol === 'HTTPS' ? httpsRequest : httpRequest;
    // A target group health check does not verify the target's certificate.
    const req = request(
      { host, port, path, method: 'GET', timeout: timeoutMs, rejectUnauthorized: false },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      }
    );
    req.once('timeout', () => req.destroy());
    req.once('error', () => resolve(undefined));
    req.end();
  });
}

function bracketHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

export interface WaitOptions {
  timeoutMs: number;
  containerHost: string;
  /** Poll interval; the `HEALTHY` dependency wait's one second by default. */
  intervalMs?: number;
}

/**
 * Wait for the plan: every container `HealthCheck` reports `healthy`, or the
 * target group probe answers a matching code. Fails at once when a watched
 * container reports `unhealthy` or any essential container exits; at the
 * deadline, names what was still not healthy.
 */
export async function waitForTaskHealth(
  task: ResolvedEcsTask,
  started: readonly { name: string; id: string }[],
  plan: Exclude<HealthPlan, { kind: 'none' }>,
  opts: WaitOptions
): Promise<HealthResult> {
  const logger = getLogger();
  const interval = opts.intervalMs ?? 1000;
  const deadline = Date.now() + opts.timeoutMs;
  const idOf = new Map(started.map((c) => [c.name, c.id]));
  const essentials = task.containers.filter((c) => c.essential && idOf.has(c.name));
  const source = plan.kind === 'container' ? 'container-health-check' : 'target-group';
  let url: string | undefined;
  let port: number | undefined;
  const host = probeHost(opts.containerHost);
  if (plan.kind === 'target-group') {
    const { probe } = plan;
    const container = task.containers.find((c) => c.name === probe.containerName);
    port = container ? publishedPort(container, probe.containerPort) : undefined;
    if (port === undefined) {
      throw new Error(
        safeMsg`Cannot wait on target group ${probe.targetGroup}: container ${probe.containerName} does not publish port ${probe.containerPort}.`
      );
    }
    url =
      probe.protocol === 'TCP'
        ? `tcp://${bracketHost(host)}:${port}`
        : `${probe.protocol.toLowerCase()}://${bracketHost(host)}:${port}${probe.path}`;
    logger.info(
      safeMsg`Waiting for ${url} to answer ${probe.protocol === 'TCP' ? 'a connection' : probe.matcher} (target group ${probe.targetGroup}).`
    );
  } else {
    logger.info(safeMsg`Waiting for container(s) ${plan.containers.join(', ')} to report healthy.`);
  }
  const pending = new Set(plan.kind === 'container' ? plan.containers : [plan.probe.containerName]);
  for (;;) {
    const states = new Map<string, ContainerState>();
    for (const c of essentials) {
      try {
        states.set(c.name, await readContainerState(idOf.get(c.name)!));
      } catch (err) {
        // Transient right after start, as for a `HEALTHY` dependency.
        logger.debug(`docker inspect on '${c.name}' failed: ${(err as Error).message}`);
      }
    }
    for (const [name, s] of states) {
      if (s.status === 'exited' || s.status === 'dead') {
        return {
          status: 'exited',
          source,
          container: name,
          exitCode: s.exitCode,
          ...(url && { url }),
        };
      }
    }
    if (plan.kind === 'container') {
      for (const name of [...pending]) {
        const health = states.get(name)?.health;
        if (health === 'healthy') pending.delete(name);
        if (health === 'unhealthy') return { status: 'unhealthy', source, container: name };
      }
    } else {
      const code = await probeOnce(
        plan.probe.protocol,
        host,
        port!,
        plan.probe.path,
        Math.max(1, Math.min(2000, deadline - Date.now()))
      );
      if (
        code !== undefined &&
        (plan.probe.protocol === 'TCP' ||
          plan.probe.codes.some(([lo, hi]) => code >= lo && code <= hi))
      ) {
        pending.clear();
      }
    }
    if (!pending.size) {
      return {
        status: 'healthy',
        source,
        containers: plan.kind === 'container' ? plan.containers : [plan.probe.containerName],
        ...(url && { url }),
      };
    }
    if (Date.now() >= deadline) {
      const name = [...pending][0]!;
      return { status: 'timeout', source, container: name, ...(url && { url }) };
    }
    await new Promise((r) => setTimeout(r, Math.min(interval, Math.max(0, deadline - Date.now()))));
  }
}

/** The container's last log lines, for a failed wait. Never throws. */
export async function lastLogLines(containerId: string, lines = 20): Promise<string> {
  const args = ['logs', '--tail', String(lines), containerId];
  try {
    const { stdout, stderr } = await execFileAsync(getDockerCmd(), args, {
      maxBuffer: 1024 * 1024,
    });
    return `${stdout}${stderr}`.trimEnd();
  } catch (err) {
    return `(docker logs failed: ${describeDockerFailure(err, args)})`;
  }
}

/** The one-line reason a failed wait prints, naming the container. */
export function describeFailure(
  result: Exclude<HealthResult, { status: 'none' | 'healthy' }>,
  timeoutSeconds: number
): string {
  switch (result.status) {
    case 'unhealthy':
      return safeMsg`Container ${result.container} reported unhealthy.`;
    case 'exited':
      return safeMsg`Essential container ${result.container} exited with code ${result.exitCode ?? 'unknown'} before the task was healthy.`;
    case 'timeout':
      return result.url
        ? safeMsg`Container ${result.container} was not healthy within ${timeoutSeconds} seconds (${result.url}).`
        : safeMsg`Container ${result.container} was not healthy within ${timeoutSeconds} seconds.`;
  }
}

export interface DetachedWaitOptions {
  /** `--wait-timeout`, in seconds. */
  timeoutSeconds: number;
  containerHost: string;
  /** The `stop-task` command for the retained task; absent when untracked. */
  stopCommand?: string;
}

/**
 * The `--detach` wait end to end: plan, wait, and on a failure print the
 * cause, the container's last log lines, and that the task is kept with the
 * command that removes it, setting exit code 1. With no health source, one
 * info line says there was nothing to wait on.
 */
export async function waitForDetachedTask(
  task: ResolvedEcsTask,
  started: readonly { name: string; id: string }[],
  opts: DetachedWaitOptions
): Promise<HealthResult> {
  const logger = getLogger();
  const plan = planHealthWait(task);
  if (plan.kind === 'none') {
    logger.info(
      safeMsg`Nothing to wait on: ${plan.reason}. Returning as soon as the containers started.`
    );
    return { status: 'none', reason: plan.reason };
  }
  const result = await waitForTaskHealth(task, started, plan, {
    timeoutMs: opts.timeoutSeconds * 1000,
    containerHost: opts.containerHost,
  });
  if (result.status === 'healthy') {
    logger.info(safeMsg`Task is healthy (${result.containers.join(', ')}).`);
    return result;
  }
  if (result.status === 'none') return result;
  logger.error(describeFailure(result, opts.timeoutSeconds));
  const id = started.find((c) => c.name === result.container)?.id;
  if (id) {
    const logs = await lastLogLines(id);
    if (logs) {
      process.stderr.write(
        logs
          .split('\n')
          .map((line) => terminalSafe(`[${result.container}] ${line}`))
          .join('\n') + '\n'
      );
    }
  }
  logger.error(
    opts.stopCommand
      ? `The task is kept for inspection. To clean up, run: ${opts.stopCommand}`
      : 'The task is kept for inspection. Remove its containers, network and volumes manually.'
  );
  process.exitCode = 1;
  return result;
}
