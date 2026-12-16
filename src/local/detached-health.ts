import { execFile } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect } from 'node:net';
import { promisify } from 'node:util';
import { safeMsg, terminalSafe } from '../utils/display-safe.js';
import { describeDockerFailure, getDockerCmd } from '../utils/docker-cmd.js';
import { getLogger } from '../utils/logger.js';
import { coerceCfnBoolean } from '../provisioning/config-shape.js';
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

/** Target group protocols of a Network Load Balancer, whose health check defaults differ. */
const NLB_PROTOCOLS = new Set(['TCP', 'TLS', 'UDP', 'TCP_UDP', 'QUIC', 'TCP_QUIC']);

/**
 * One candidate's health check, with the ELB defaults for what the template
 * leaves out: an ALB target group (`HTTP` / `HTTPS`) checks `HTTP` on `/`
 * for `200`; an NLB one (`TCP` / `TLS` / `UDP` / `TCP_UDP` / `QUIC` /
 * `TCP_QUIC`) checks
 * `TCP`, and `200-399` when it is set to HTTP(S). `traffic-port` is the
 * service's `ContainerPort`.
 */
function probeFor(
  resources: Resources,
  c: Candidate,
  containers: readonly ResolvedEcsContainer[]
): { probe: TargetGroupProbe } | { reason: string } {
  const tg = c.targetGroup;
  const props = resources[tg]!.Properties ?? {};
  // CloudFormation reads a boolean string in any case (go-to-k/cdkd#8038).
  if (coerceCfnBoolean(props['HealthCheckEnabled']) === false) {
    return { reason: `target group ${tg} has its health check disabled` };
  }
  if (props['ProtocolVersion'] === 'GRPC') {
    return { reason: `target group ${tg} health-checks over gRPC, which cdkd does not probe` };
  }
  const tgProtocol = props['Protocol'] ?? 'HTTP';
  if (typeof tgProtocol !== 'string') {
    return { reason: `target group ${tg}'s Protocol is not a literal value` };
  }
  const nlb = NLB_PROTOCOLS.has(tgProtocol);
  // An ALB target group checks HTTP whatever its own protocol; an NLB one, TCP.
  const protocol = props['HealthCheckProtocol'] ?? (nlb ? 'TCP' : 'HTTP');
  if (protocol !== 'HTTP' && protocol !== 'HTTPS' && protocol !== 'TCP') {
    return {
      reason: `target group ${tg} health-checks over ${typeof protocol === 'string' ? protocol : 'a non-literal protocol'}, which cdkd does not probe`,
    };
  }
  const portValue = props['HealthCheckPort'] ?? 'traffic-port';
  const containerPort = portValue === 'traffic-port' ? c.containerPort : literalPort(portValue);
  if (!containerPort)
    return { reason: `target group ${tg}'s HealthCheckPort is not a literal port` };
  const pathValue = props['HealthCheckPath'] ?? '/';
  const matcher =
    (props['Matcher'] as Record<string, unknown> | undefined)?.['HttpCode'] ??
    (nlb ? '200-399' : '200');
  if (typeof pathValue !== 'string' || typeof matcher !== 'string') {
    return { reason: `target group ${tg}'s HealthCheckPath or Matcher is not a literal value` };
  }
  const path = pathValue.startsWith('/') ? pathValue : `/${pathValue}`;
  // Node refuses a request path with a space or a non-ASCII character.
  if (!/^[\x21-\x7e]*$/.test(path)) {
    return { reason: `target group ${tg}'s HealthCheckPath is not a plain URL path` };
  }
  const codes = parseHttpCodes(matcher);
  if (!codes) return { reason: `target group ${tg}'s Matcher ${matcher} is not an HTTP code list` };
  const container = containers.find((x) => x.name === c.containerName);
  if (!container || publishedPort(container, containerPort) === undefined) {
    return {
      reason: `container ${c.containerName} does not publish port ${containerPort}, which target group ${tg} health-checks`,
    };
  }
  return {
    probe: {
      containerName: c.containerName,
      targetGroup: tg,
      protocol,
      containerPort,
      path,
      codes,
      matcher,
    },
  };
}

/**
 * Read the target group health check of the `AWS::ECS::Service` that runs
 * `taskDefinitionLogicalId` in the same template. Never guesses silently:
 * when more than one registration could be waited on, or some cannot, a
 * warning names the one taken; with no usable one, the reason comes back.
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
      if (
        typeof containerName !== 'string' ||
        !containerPort ||
        !targetGroup ||
        resources[targetGroup]?.Type !== 'AWS::ElasticLoadBalancingV2::TargetGroup'
      ) {
        unreadable.push(service);
        continue;
      }
      candidates.push({ service, containerName, containerPort, targetGroup });
    }
  }
  if (!candidates.length) {
    return {
      reason: unreadable.length
        ? `the load balancer settings of service ${[...new Set(unreadable)].join(', ')} are not literal values in this template`
        : 'no ECS service in this template registers the task definition with a load balancer target group',
    };
  }
  // Essential containers first, then template order.
  const ordered = [
    ...candidates.filter((c) => essential.has(c.containerName)),
    ...candidates.filter((c) => !essential.has(c.containerName)),
  ];
  const results = ordered.map((c) => ({ c, found: probeFor(resources, c, containers) }));
  const usable = results.find((r) => 'probe' in r.found);
  if (!usable) return { reason: (results[0]!.found as { reason: string }).reason };
  const name = (c: Candidate): string =>
    `${c.targetGroup} (service ${c.service}, container ${c.containerName} port ${c.containerPort})`;
  if (results.length > 1 || unreadable.length) {
    const others = results.filter((r) => r !== usable).map((r) => name(r.c));
    getLogger().warn(
      safeMsg`Several load balancer registrations could health-check this task. Waiting on target group ${name(usable.c)}; not on ${[...others, ...[...new Set(unreadable)].map((s) => `service ${s} (settings not literal)`)].join(', ')}.`
    );
  }
  return usable.found as { probe: TargetGroupProbe };
}

/**
 * Decide what the wait watches: a container `HealthCheck` wins. The target
 * group is probed from this machine, so a remote Docker engine
 * (`DOCKER_HOST` over TCP or SSH) has nothing it can wait on that way.
 */
export function planHealthWait(task: ResolvedEcsTask): HealthPlan {
  const checked = task.containers.filter((c) => c.essential && c.healthCheck).map((c) => c.name);
  if (checked.length) return { kind: 'container', containers: checked };
  const resources = (task.stack.template?.Resources ?? {}) as Resources;
  const found = targetGroupProbe(resources, task.taskDefinitionLogicalId, task.containers);
  if ('reason' in found) {
    return {
      kind: 'none',
      reason: `no essential container defines a HealthCheck, and ${found.reason}`,
    };
  }
  const dockerHost = process.env['DOCKER_HOST'] ?? '';
  if (/^(tcp|ssh|https?):\/\//i.test(dockerHost)) {
    return {
      kind: 'none',
      reason: `no essential container defines a HealthCheck, and target group ${found.probe.targetGroup} cannot be probed on a remote Docker engine (DOCKER_HOST)`,
    };
  }
  return { kind: 'target-group', probe: found.probe };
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

/**
 * How long a TCP connection must stay open to count. Docker's port publisher
 * (docker-proxy, Docker Desktop's forwarder) accepts on the host port and then
 * closes when nothing listens in the container, so a bare connect proves
 * nothing.
 */
const TCP_HOLD_MS = 300;

/** One probe attempt: the status code, `0` for a TCP connection, undefined on failure. */
export async function probeOnce(
  protocol: TargetGroupProbe['protocol'],
  host: string,
  port: number,
  path: string,
  timeoutMs: number
): Promise<number | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    let cancel = (): void => {};
    const settle = (value: number | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(hard);
      cancel();
      resolve(value);
    };
    // An absolute cap: a socket's own timeout measures inactivity only, and a
    // trickling response would outlive the wait's deadline.
    const hard = setTimeout(() => settle(undefined), timeoutMs);
    if (protocol === 'TCP') {
      const socket = connect({ host, port });
      cancel = () => socket.destroy();
      let hold: NodeJS.Timeout | undefined;
      // Read and drop any banner, so a peer's close surfaces as `end`.
      socket.resume();
      socket.once('connect', () => {
        hold = setTimeout(() => settle(0), Math.min(TCP_HOLD_MS, timeoutMs));
      });
      const lost = (): void => {
        if (hold) clearTimeout(hold);
        settle(undefined);
      };
      socket.once('end', lost);
      socket.once('close', lost);
      socket.once('error', lost);
      return;
    }
    const request = protocol === 'HTTPS' ? httpsRequest : httpRequest;
    try {
      // A target group health check does not verify the target's certificate.
      const req = request({ host, port, path, method: 'GET', rejectUnauthorized: false }, (res) => {
        res.resume();
        settle(res.statusCode);
      });
      cancel = () => req.destroy();
      req.once('error', () => settle(undefined));
      req.end();
    } catch {
      settle(undefined);
    }
  });
}

function bracketHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

/**
 * The container that owns `containerId`'s published ports: itself, or the
 * loopback forwarder whose network namespace it joined
 * (`--network container:<id>`, go-to-k/cdkd#6142), which Docker publishes on.
 */
async function portOwner(containerId: string, timeoutMs: number): Promise<string> {
  const args = ['inspect', '--format', '{{.HostConfig.NetworkMode}}', containerId];
  try {
    const { stdout } = await execFileAsync(getDockerCmd(), args, { timeout: timeoutMs });
    const m = /^container:([a-zA-Z0-9][a-zA-Z0-9_.-]*)$/.exec(stdout.trim());
    return m ? m[1]! : containerId;
  } catch (err) {
    getLogger().debug(safeMsg`docker inspect failed: ${describeDockerFailure(err, args)}`);
    return containerId;
  }
}

/** The host port Docker assigned to a container port published as host port 0. */
async function assignedPort(
  containerId: string,
  containerPort: number,
  /** The time left for the next call, recomputed before each. */
  budget: () => number
): Promise<number | undefined> {
  const owner = await portOwner(containerId, budget());
  const args = ['port', owner, `${containerPort}/tcp`];
  try {
    const { stdout } = await execFileAsync(getDockerCmd(), args, { timeout: budget() });
    const m = /:(\d+)\s*$/m.exec(stdout.split('\n')[0] ?? '');
    return m ? Number(m[1]) : undefined;
  } catch (err) {
    getLogger().debug(safeMsg`docker port failed: ${describeDockerFailure(err, args)}`);
    return undefined;
  }
}

export interface WaitOptions {
  timeoutMs: number;
  containerHost: string;
  /** Poll interval; the `HEALTHY` dependency wait's one second by default. */
  intervalMs?: number;
}

/** Cap on one docker call or probe, so the wait ends near its deadline. */
const STEP_MS = 5000;

/**
 * Wait for the plan: every watched container `HealthCheck` reports `healthy`
 * in the same poll, or the target group probe answers a matching code, while
 * every essential container's state was read and is running. Fails at once
 * when a watched container reports `unhealthy` or an essential container
 * exits; at the deadline, names what was still not healthy. Every docker call
 * and probe is bounded by the time left.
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
  const left = (cap: number): number => Math.max(1, Math.min(cap, deadline - Date.now()));
  const idOf = new Map(started.map((c) => [c.name, c.id]));
  const essentials = task.containers.filter((c) => c.essential && idOf.has(c.name));
  const source = plan.kind === 'container' ? 'container-health-check' : 'target-group';
  const watched = plan.kind === 'container' ? plan.containers : [plan.probe.containerName];
  let url: string | undefined;
  let port: number | undefined;
  let blocker = watched[0]!;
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
    logger.info(
      safeMsg`Waiting for target group ${probe.targetGroup}'s health check: ${probe.protocol === 'TCP' ? 'a TCP connection' : `${probe.protocol} ${probe.path} answering ${probe.matcher}`} on container ${probe.containerName} port ${probe.containerPort}.`
    );
  } else {
    logger.info(safeMsg`Waiting for container(s) ${plan.containers.join(', ')} to report healthy.`);
  }
  for (;;) {
    const states = new Map<string, ContainerState>();
    for (const c of essentials) {
      try {
        states.set(c.name, await readContainerState(idOf.get(c.name)!, left(STEP_MS)));
      } catch (err) {
        // Transient right after start, as for a `HEALTHY` dependency.
        logger.debug(safeMsg`docker inspect on ${c.name} failed: ${(err as Error).message}`);
      }
    }
    for (const [name, st] of states) {
      if (st.status === 'exited' || st.status === 'dead') {
        return {
          status: 'exited',
          source,
          container: name,
          exitCode: st.exitCode,
          ...(url && { url }),
        };
      }
    }
    // Healthy only on a poll that read every essential container as running
    // (not paused or restarting).
    const notRunning = essentials.find(
      (c) => states.has(c.name) && states.get(c.name)!.status !== 'running'
    );
    const allRead = states.size === essentials.length && !notRunning;
    // What a timeout names, from what this poll could read (a failed read
    // keeps the last one): an essential container not running, else the first
    // watched one not yet healthy.
    if (notRunning) blocker = notRunning.name;
    let healthy = false;
    if (plan.kind === 'container') {
      const bad = plan.containers.filter(
        (name) => states.has(name) && states.get(name)!.health !== 'healthy'
      );
      const unhealthy = plan.containers.find((name) => states.get(name)?.health === 'unhealthy');
      if (unhealthy) return { status: 'unhealthy', source, container: unhealthy };
      healthy = allRead && !bad.length;
      if (bad.length && !notRunning) blocker = bad[0]!;
    } else {
      if (port === 0) {
        const id = idOf.get(plan.probe.containerName);
        if (id) port = (await assignedPort(id, plan.probe.containerPort, () => left(STEP_MS))) || 0;
      }
      if (port) {
        url ??=
          plan.probe.protocol === 'TCP'
            ? `tcp://${bracketHost(host)}:${port}`
            : `${plan.probe.protocol.toLowerCase()}://${bracketHost(host)}:${port}${plan.probe.path}`;
        const code = await probeOnce(plan.probe.protocol, host, port, plan.probe.path, left(2000));
        healthy =
          allRead &&
          code !== undefined &&
          (plan.probe.protocol === 'TCP' ||
            plan.probe.codes.some(([lo, hi]) => code >= lo && code <= hi));
      }
      // Every essential container runs: the probe's container is what waits.
      if (allRead) blocker = plan.probe.containerName;
    }
    // Past the deadline nothing counts, not even a success that just landed.
    if (Date.now() > deadline) {
      return { status: 'timeout', source, container: blocker, ...(url && { url }) };
    }
    if (healthy) return { status: 'healthy', source, containers: watched, ...(url && { url }) };
    await new Promise((r) => setTimeout(r, Math.min(interval, Math.max(0, deadline - Date.now()))));
    // No poll starts at the deadline: it would only have a millisecond.
    if (Date.now() >= deadline) {
      return { status: 'timeout', source, container: blocker, ...(url && { url }) };
    }
  }
}

/** The container's last log lines, for a failed wait. Never throws. */
export async function lastLogLines(containerId: string, lines = 20): Promise<string> {
  const args = ['logs', '--tail', String(lines), containerId];
  try {
    const { stdout, stderr } = await execFileAsync(getDockerCmd(), args, {
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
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
      ? safeMsg`The task is kept for inspection. To clean up, run: ${opts.stopCommand}`
      : 'The task is kept for inspection. Remove its containers, network and volumes manually.'
  );
  process.exitCode = 1;
  return result;
}
