import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import graphlib from 'graphlib';
import { describeDockerFailure, getDockerCmd } from '../../utils/docker-cmd.js';
import { getLogger } from '../../utils/logger.js';
import {
  DockerRunnerError,
  followContainerLogs,
  type ContainerLogStream,
} from '../docker-runner.js';
import type { ResolvedEcsContainer } from '../ecs-task-resolver.js';
import { EcsTaskRunnerError } from './types.js';
import { displayIdent } from '../../utils/display-safe.js';

const execFileAsync = promisify(execFile);

export function buildDependencyGraph(containers: ResolvedEcsContainer[]): graphlib.Graph {
  const g = new graphlib.Graph({ directed: true });
  for (const c of containers) g.setNode(c.name);
  for (const c of containers) {
    for (const d of c.dependsOn) {
      g.setEdge(c.name, d.containerName);
    }
  }
  const cycles = graphlib.alg.findCycles(g);
  if (cycles.length > 0) {
    throw new EcsTaskRunnerError(
      `Cyclic DependsOn detected: ${cycles.map((c) => c.join(' then ')).join(', and ')}`
    );
  }
  return g;
}

export function topoSort(g: graphlib.Graph, containers: ResolvedEcsContainer[]): string[] {
  const depth = new Map<string, number>();
  const computeDepth = (name: string): number => {
    const cached = depth.get(name);
    if (cached !== undefined) return cached;
    let max = -1;
    const successors = g.successors(name) ?? [];
    for (const s of successors) {
      const d = computeDepth(s);
      if (d > max) max = d;
    }
    const result = max + 1;
    depth.set(name, result);
    return result;
  };
  for (const node of g.nodes()) computeDepth(node);

  const byPosition = new Map<string, number>();
  containers.forEach((c, idx) => byPosition.set(c.name, idx));

  return containers
    .map((c) => c.name)
    .filter((n) => depth.has(n))
    .sort((a, b) => {
      const da = depth.get(a)!;
      const db = depth.get(b)!;
      if (da !== db) return da - db;
      return (byPosition.get(a) ?? 0) - (byPosition.get(b) ?? 0);
    });
}

export async function awaitDependencies(
  container: ResolvedEcsContainer,
  started: Map<string, { id: string; container: ResolvedEcsContainer }>
): Promise<void> {
  for (const dep of container.dependsOn) {
    const entry = started.get(dep.containerName);
    if (!entry) {
      throw new EcsTaskRunnerError(
        `Container '${container.name}' depends on '${dep.containerName}' but the latter never started.`
      );
    }
    switch (dep.condition) {
      case 'START':
        break;
      case 'COMPLETE':
        await waitForContainerExit(entry.id);
        break;
      case 'SUCCESS': {
        const code = await waitForContainerExit(entry.id);
        if (code !== 0) {
          throw new EcsTaskRunnerError(
            `Container '${container.name}' requires dependency '${dep.containerName}' to exit 0, but it exited ${code}.`
          );
        }
        break;
      }
      case 'HEALTHY':
        await waitForContainerHealthy(entry.id, dep.containerName);
        break;
    }
  }
}

async function waitForContainerHealthy(containerId: string, displayName: string): Promise<void> {
  const logger = getLogger().child('ecs-runner');
  const deadline = Date.now() + 5 * 60 * 1000;
  let lastStatus = '';
  while (Date.now() < deadline) {
    try {
      const status = (await readContainerState(containerId)).health ?? '';
      if (status !== lastStatus) {
        logger.debug(`Container '${displayName}' health status: ${status}`);
        lastStatus = status;
      }
      if (status === 'healthy') return;
      if (status === 'unhealthy') {
        throw new EcsTaskRunnerError(
          `Container '${displayName}' health status is 'unhealthy'; aborting before dependents start.`
        );
      }
    } catch (err) {
      if (err instanceof EcsTaskRunnerError) throw err;
      logger.debug(`docker inspect on '${displayName}' failed: ${(err as Error).message}`);
    }
    await sleep(1000);
  }
  throw new EcsTaskRunnerError(
    `Container '${displayName}' did not become healthy within 5 minutes.`
  );
}

export interface ContainerState {
  status: string;
  exitCode: number;
  health?: string;
}

export async function readContainerState(
  containerId: string,
  timeoutMs?: number
): Promise<ContainerState> {
  const inspectArgs = [
    'inspect',
    '--format',
    '{{.State.Status}} {{.State.ExitCode}} {{if .State.Health}}{{.State.Health.Status}}{{end}}',
    containerId,
  ];
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      getDockerCmd(),
      inspectArgs,
      timeoutMs === undefined ? {} : { timeout: timeoutMs }
    ));
  } catch (err) {
    throw new DockerRunnerError(
      `docker inspect failed: ${describeDockerFailure(err, inspectArgs)}`
    );
  }
  const [status = '', code = '', health] = stdout.trim().split(/\s+/);
  const exitCode = Number.parseInt(code, 10);
  return {
    status,
    exitCode: Number.isFinite(exitCode) ? exitCode : 1,
    ...(health && { health }),
  };
}

export async function waitForContainerExit(containerId: string): Promise<number> {
  const waitArgs = ['wait', containerId];
  try {
    const { stdout } = await execFileAsync(getDockerCmd(), waitArgs, {
      maxBuffer: 1024 * 1024,
    });
    const code = Number.parseInt(stdout.trim(), 10);
    return Number.isFinite(code) ? code : 1;
  } catch (err) {
    throw new DockerRunnerError(`docker wait failed: ${describeDockerFailure(err, waitArgs)}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

export function streamContainerLogs(
  containerName: string,
  containerId: string
): ContainerLogStream {
  const prefix = `[${displayIdent(containerName)}] `;
  const stdout = prefixedWriter(prefix, process.stdout);
  const stderr = prefixedWriter(prefix, process.stderr);
  const flushPartialLines = (): void => {
    stdout.flush();
    stderr.flush();
  };
  const follower = followContainerLogs(containerId, {
    stdout: (chunk) => stdout.push(chunk.toString('utf-8')),
    stderr: (chunk) => stderr.push(chunk.toString('utf-8')),
  });
  return {
    stop: (): void => {
      flushPartialLines();
      follower.stop();
    },
    drain: async (timeoutMs: number): Promise<boolean> => {
      const drained = await follower.drain(timeoutMs);
      flushPartialLines();
      return drained;
    },
  };
}

function prefixedWriter(
  prefix: string,
  out: NodeJS.WritableStream
): { push(text: string): void; flush(): void } {
  let buffer = '';
  return {
    push(text: string): void {
      const lines = (buffer + text).split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        // cdkd-raw-beside-safe: `line` is the workload's own output, passed through as `docker logs` does.
        out.write(prefix + line + '\n');
      }
    },
    flush(): void {
      // cdkd-raw-beside-safe: `buffer` is the workload's own output, passed through as `docker logs` does.
      if (buffer) out.write(prefix + buffer + '\n');
      buffer = '';
    },
  };
}
