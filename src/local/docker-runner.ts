import {
  LOOPBACK_FORWARDER_IMAGE,
  awsEmulatorSqsHostBlocks,
  envVarsExpandedKeys,
  noImplicitEcrPullArgs,
  repointLocalSqsQueueUrlsInEnv,
  sqsEmulatorOriginOf,
} from 'cdk-local/internal';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import {
  dockerSpawnEnvWithSensitive,
  getDockerCmd,
  partitionSensitiveEnv,
  describeDockerCapturedOutput,
  describeDockerFailure,
  dockerImageOperand,
  finchSecretArgvRefusal,
  redactDockerArgvValues,
  runDockerForeground,
  runDockerStreaming,
  warnFinchArgvExposure,
} from '../utils/docker-cmd.js';
import { displayIdent, safeMsg } from '../utils/display-safe.js';
import { getLogger, isStdoutReservedForPayload } from '../utils/logger.js';
import {
  applyLocalAwsWiring,
  attachLocalLoopbackForwarder,
  getActiveWorkloadAwsWiring,
  loopbackPortsFor,
  prepareLocalLoopbackForwarder,
} from './local-aws-wiring.js';

const execFileAsync = promisify(execFile);

export class DockerRunnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DockerRunnerError';
    Object.setPrototypeOf(this, DockerRunnerError.prototype);
  }
}

export interface DockerRunOptions {
  image: string;
  mounts: { hostPath: string; containerPath: string; readOnly?: boolean }[];
  /**
   * Docker rejects duplicate mount targets: merge all Lambda layers into one host dir for `/opt`,
   * last layer winning.
   */
  extraMounts?: { hostPath: string; containerPath: string; readOnly?: boolean }[];
  env: Record<string, string>;
  cmd: string[];
  hostPort: number;
  containerPort?: number;
  sensitiveEnvKeys?: ReadonlySet<string>;
  host?: string;
  debugPort?: number;
  platform?: string;
  entryPoint?: string[];
  workingDir?: string;
  name?: string;
  network?: string;
  tmpfs?: { target: string; sizeMb: number };
  /** Applied after the `--aws-emulator` wiring, which would otherwise scrub or replace these. */
  envAfterWiring?: Record<string, string>;
  extraLoopbackPorts?: readonly number[];
  extraHosts?: { host: string; ip: string }[];
}

export async function pullImage(
  image: string,
  skipPull: boolean,
  platform?: string
): Promise<void> {
  const logger = getLogger().child('docker');
  if (skipPull) {
    logger.debug(`Skipping docker pull for ${image} (--no-pull)`);
    return;
  }
  const pullArgs = [
    'pull',
    ...(platform ? ['--platform', platform] : []),
    dockerImageOperand(image),
  ];
  if (getLogger().getLevel() === 'debug') {
    logger.info(`Pulling ${image}...`);
    try {
      await runDockerForeground(pullArgs);
    } catch (err) {
      throw new DockerRunnerError(
        `docker pull ${image} failed: ${describeDockerFailure(err, pullArgs)}`
      );
    }
    return;
  }
  logger.debug(`Pulling ${image} (silent — pass --verbose to stream progress)`);
  try {
    await runDockerStreaming(pullArgs, { streamLive: false });
  } catch (err) {
    const e = err as { exitCode?: number | null };
    if (e.exitCode === undefined || e.exitCode === null) {
      throw new DockerRunnerError(
        `docker pull ${image} failed: ${describeDockerFailure(err, pullArgs)}`
      );
    }
    const detail = describeDockerCapturedOutput(err, pullArgs, '(no output)');
    throw new DockerRunnerError(`docker pull ${image} exited with code ${e.exitCode}: ${detail}`);
  }
}

export async function runDetached(opts: DockerRunOptions): Promise<string> {
  const wiring = getActiveWorkloadAwsWiring();
  if (!wiring) {
    return runDetachedContainer(
      opts.envAfterWiring === undefined
        ? opts
        : { ...opts, env: { ...opts.env, ...opts.envAfterWiring } }
    );
  }
  const wired = await applyLocalAwsWiring(
    wiring,
    opts.env,
    opts.extraMounts ?? [],
    opts.mounts.map((m) => m.containerPath)
  );
  if (
    opts.network === 'host' &&
    wiring.sidecar?.passthrough &&
    wired.env['AWS_ENDPOINT_URL_SQS'] === wiring.sidecar.endpoint
  ) {
    delete wired.env['AWS_ENDPOINT_URL_SQS'];
    const emulator = sqsEmulatorOriginOf(wired.env);
    if (emulator) repointLocalSqsQueueUrlsInEnv(wired.env, wiring.sidecar.endpoint, emulator);
  }
  const finalEnv = { ...wired.env, ...opts.envAfterWiring };
  const sqsBlocks = awsEmulatorSqsHostBlocks(finalEnv, wiring);
  const wiredOpts: DockerRunOptions = {
    ...opts,
    env: finalEnv,
    extraMounts: wired.extraMounts,
    ...(opts.sensitiveEnvKeys !== undefined && {
      sensitiveEnvKeys: callerSecretKeysAfterWiring(opts, wiring.env, wired.env),
    }),
    ...(sqsBlocks.length > 0 && { extraHosts: [...(opts.extraHosts ?? []), ...sqsBlocks] }),
  };
  // Extra ports go last: under `--aws-emulator` the forwarder probes the first port, which must be
  // the emulator's.
  const ports = [
    ...new Set([
      ...loopbackPortsFor(wiring, wired.env, opts.network),
      ...(opts.network === 'host' ? [] : (opts.extraLoopbackPorts ?? [])),
    ]),
  ];
  if (ports.length > 0) await prepareLocalLoopbackForwarder(wiring);
  const id = await runDetachedContainer(wiredOpts);
  await attachLocalLoopbackForwarder(id, ports);
  return id;
}

/**
 * A key whose value the wiring replaced holds no caller secret; keeping it marked would drop
 * docker-client names like `AWS_CA_BUNDLE`.
 */
function callerSecretKeysAfterWiring(
  opts: DockerRunOptions,
  wiringEnv: Readonly<Record<string, string>>,
  wiredEnv: Readonly<Record<string, string>>
): Set<string> {
  const keys = new Set<string>();
  for (const k of opts.sensitiveEnvKeys ?? []) {
    const wiringOwned =
      Object.hasOwn(wiringEnv, k) &&
      wiredEnv[k] === wiringEnv[k] &&
      opts.env[k] !== wiredEnv[k] &&
      opts.envAfterWiring?.[k] === undefined;
    if (!wiringOwned) keys.add(k);
  }
  return keys;
}

async function runDetachedContainer(opts: DockerRunOptions): Promise<string> {
  const args: string[] = ['run', '-d', '--rm'];

  if (opts.name) {
    args.push('--name', opts.name);
  }
  if (opts.network) {
    args.push('--network', opts.network);
  }
  if (opts.platform) {
    args.push('--platform', opts.platform);
  }
  if (opts.extraHosts) {
    for (const entry of opts.extraHosts) {
      args.push('--add-host', `${entry.host}:${entry.ip}`);
    }
  }

  const host = opts.host ?? '127.0.0.1';
  args.push('-p', `${host}:${opts.hostPort}:${opts.containerPort ?? 8080}`);
  if (opts.debugPort !== undefined) {
    args.push('-p', `${host}:${opts.debugPort}:${opts.debugPort}`);
  }

  for (const mount of opts.mounts) {
    const ro = mount.readOnly ? ':ro' : '';
    args.push('-v', `${mount.hostPath}:${mount.containerPath}${ro}`);
  }
  if (opts.extraMounts) {
    for (const mount of opts.extraMounts) {
      const ro = mount.readOnly ? ':ro' : '';
      args.push('-v', `${mount.hostPath}:${mount.containerPath}${ro}`);
    }
  }

  const sensitiveKeys =
    opts.sensitiveEnvKeys && opts.sensitiveEnvKeys.size > 0
      ? new Set<string>([...SENSITIVE_ENV_KEYS, ...opts.sensitiveEnvKeys])
      : SENSITIVE_ENV_KEYS;
  const {
    flags,
    sensitiveEnv: passthroughEnv,
    collisions,
  } = partitionSensitiveEnv(opts.env, sensitiveKeys, {
    ...(opts.name !== undefined && { subject: `Container '${opts.name}'` }),
  });
  args.push(...flags);

  if (opts.tmpfs) {
    args.push('--tmpfs', `${opts.tmpfs.target}:rw,size=${opts.tmpfs.sizeMb}m`);
  }

  if (opts.workingDir) {
    args.push('--workdir', opts.workingDir);
  }

  let entryPointTail: string[] = [];
  if (opts.entryPoint && opts.entryPoint.length > 0) {
    args.push('--entrypoint', opts.entryPoint[0]!);
    entryPointTail = opts.entryPoint.slice(1);
  }

  args.push(
    ...noImplicitEcrPullArgs(opts.image),
    dockerImageOperand(opts.image),
    ...entryPointTail,
    ...opts.cmd
  );

  const logger = getLogger().child('docker');
  logger.debug(`${getDockerCmd()} ${redactDockerArgvValues(args).join(' ')}`);

  if (collisions.length > 0) {
    logger.warn(
      `Env var(s) ${collisions.map((k) => JSON.stringify(k)).join(', ')} share a name with a variable the container client reads (docker, or the CDK_DOCKER binary) or have a malformed name (empty, or containing '=' / NUL), and were NOT passed to the container at all (a colliding name would hijack that client; a malformed name cannot form a valid environment variable). Rename the env var if the container needs it.`
    );
  }

  // Finch's Lima VM puts value-less `-e KEY` values on argv anyway.
  const forwardedKeys = Object.keys(passthroughEnv);
  const expandedKeys = envVarsExpandedKeys();
  const refusal = finchSecretArgvRefusal(
    forwardedKeys.filter((k) => opts.sensitiveEnvKeys?.has(k) || expandedKeys.has(k)),
    `Container for image ${displayIdent(opts.image)}`
  );
  if (refusal !== undefined) throw new DockerRunnerError(refusal);
  warnFinchArgvExposure(forwardedKeys);

  try {
    const { stdout } = await execFileAsync(getDockerCmd(), args, {
      maxBuffer: 10 * 1024 * 1024,
      env: dockerSpawnEnvWithSensitive(passthroughEnv),
    });
    return stdout.trim();
  } catch (error) {
    // `execFile` puts the whole command line, `-e KEY=value` included, in `err.message`: never
    // echo it unredacted.
    throw new DockerRunnerError(`docker run failed: ${describeDockerFailure(error, args)}`);
  }
}

export function streamLogs(containerId: string): () => void {
  const stream = followContainerLogs(containerId);
  return () => stream.stop();
}

export interface ContainerLogStream {
  stop(): void;
  /** Stop the container before draining and remove it after. Resolves false on timeout. */
  drain(timeoutMs: number): Promise<boolean>;
}

export interface ContainerLogSinks {
  stdout(chunk: Buffer): void;
  stderr(chunk: Buffer): void;
}

const RESERVATION_ROUTED_SINKS: ContainerLogSinks = {
  stdout: (chunk) => {
    if (isStdoutReservedForPayload()) process.stderr.write(chunk);
    else process.stdout.write(chunk);
  },
  stderr: (chunk) => {
    process.stderr.write(chunk);
  },
};

export function followContainerLogs(
  containerId: string,
  sinks: ContainerLogSinks = RESERVATION_ROUTED_SINKS
): ContainerLogStream {
  const proc = spawn(getDockerCmd(), ['logs', '-f', containerId], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout?.on('data', (chunk: Buffer) => sinks.stdout(chunk));
  proc.stderr?.on('data', (chunk: Buffer) => sinks.stderr(chunk));
  let markClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolveClosed) => {
    markClosed = resolveClosed;
  });
  proc.on('close', () => markClosed());
  proc.on('error', () => {
    markClosed();
  });
  const stop = (): void => {
    if (!proc.killed) proc.kill('SIGTERM');
  };
  return {
    stop,
    drain: async (timeoutMs: number): Promise<boolean> => {
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<boolean>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(false), timeoutMs);
      });
      try {
        const drained = await Promise.race([closed.then(() => true), timedOut]);
        if (!drained) {
          getLogger()
            .child('docker')
            .debug(
              safeMsg`docker logs -f ${containerId} did not end within ${timeoutMs}ms; stopping it (later log lines may be missing)`
            );
          stop();
        }
        return drained;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export async function killContainer(
  containerId: string,
  timeoutMs: number = 10_000
): Promise<void> {
  if (!containerId) return;
  const args = ['kill', containerId];
  try {
    await execFileAsync(getDockerCmd(), args, { timeout: timeoutMs });
  } catch (error) {
    getLogger()
      .child('docker')
      .debug(safeMsg`docker kill ${containerId} failed: ${describeDockerFailure(error, args)}`);
  }
}

export const CONTAINER_LOG_DRAIN_TIMEOUT_MS = 5000;

export async function killAndDrainContainerLogs(
  containerId: string | undefined,
  stream: ContainerLogStream | undefined,
  timeoutMs: number = CONTAINER_LOG_DRAIN_TIMEOUT_MS
): Promise<void> {
  if (!stream) return;
  if (containerId) await killContainer(containerId);
  await stream.drain(timeoutMs);
}

/** Pipe writes are asynchronous on macOS, so `process.exit` without this truncates output. */
export async function flushStdio(timeoutMs: number = 2000): Promise<void> {
  const flushed = (stream: NodeJS.WriteStream): Promise<void> =>
    new Promise<void>((resolveFlush) => {
      try {
        stream.write('', () => resolveFlush());
      } catch {
        resolveFlush();
      }
    });
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all([flushed(process.stdout), flushed(process.stderr)]),
    new Promise<void>((resolveTimeout) => {
      timer = setTimeout(resolveTimeout, timeoutMs);
    }),
  ]);
  clearTimeout(timer);
}

export async function removeContainer(
  containerId: string,
  options?: { removeAnonymousVolumes: boolean }
): Promise<void> {
  if (!containerId) return;
  const logger = getLogger().child('docker');
  const args = ['rm', '-f', ...(options?.removeAnonymousVolumes ? ['-v'] : []), containerId];
  try {
    await execFileAsync(getDockerCmd(), args);
    logger.debug(`Removed container ${containerId}`);
  } catch (error) {
    logger.debug(`docker rm -f ${containerId} failed: ${describeDockerFailure(error, args)}`);
  }
}

export function removeContainersSync(ids: readonly string[]): void {
  if (ids.length === 0) return;
  const args = ['rm', '-f', ...ids];
  try {
    execFileSync(getDockerCmd(), args, { stdio: 'ignore', timeout: 10_000 });
  } catch (error) {
    getLogger()
      .child('docker')
      .debug(`docker rm -f failed: ${describeDockerFailure(error, args)}`);
  }
}

export async function imageInLocalCache(image: string): Promise<boolean> {
  const args = ['image', 'inspect', '--format', '{{.Id}}', dockerImageOperand(image)];
  try {
    await execFileAsync(getDockerCmd(), args);
    return true;
  } catch (error) {
    getLogger()
      .child('docker')
      .debug(`${image} is not in the local cache: ${describeDockerFailure(error, args)}`);
    return false;
  }
}

export const NAMESPACE_PORT_FORWARDER_SCRIPT =
  "const net=require('net');const [l,t]=process.argv.slice(1).map(Number);" +
  'const h=(c)=>{const u=net.connect(t,c.localAddress);c.pipe(u);u.pipe(c);' +
  "u.on('error',()=>c.destroy());c.on('error',()=>u.destroy());};" +
  "const s6=net.createServer(h);s6.on('error',()=>{});s6.listen(l,'::1');" +
  "net.createServer(h).listen(l,'127.0.0.1',()=>console.log('ready'));";

export async function startNamespacePortForwarder(
  containerId: string,
  listenPort: number,
  targetPort: number,
  readyTimeoutMs = 15_000,
  name?: string
): Promise<string> {
  const args = [
    'run',
    '-d',
    '--rm',
    ...(name !== undefined ? ['--name', name] : []),
    '--network',
    `container:${containerId}`,
    '--entrypoint',
    'node',
    dockerImageOperand(LOOPBACK_FORWARDER_IMAGE),
    '-e',
    NAMESPACE_PORT_FORWARDER_SCRIPT,
    String(listenPort),
    String(targetPort),
  ];
  let sidecarId: string;
  try {
    sidecarId = (await execFileAsync(getDockerCmd(), args)).stdout.trim();
  } catch (error) {
    throw new Error(`Port forwarder failed to start: ${describeDockerFailure(error, args)}`);
  }
  const deadline = Date.now() + readyTimeoutMs;
  const logArgs = ['logs', sidecarId];
  for (;;) {
    try {
      if ((await execFileAsync(getDockerCmd(), logArgs)).stdout.includes('ready')) return sidecarId;
    } catch (error) {
      getLogger()
        .child('docker')
        .debug(`docker logs ${sidecarId} failed: ${describeDockerFailure(error, logArgs)}`);
    }
    if (Date.now() > deadline) {
      await removeContainer(sidecarId);
      throw new Error(
        `Port forwarder ${listenPort} -> ${targetPort} did not listen within ${readyTimeoutMs}ms`
      );
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 200));
  }
}

export async function dockerBridgeGateway(): Promise<string | undefined> {
  const args = [
    'network',
    'inspect',
    'bridge',
    '--format',
    '{{range .IPAM.Config}}{{.Gateway}} {{end}}',
  ];
  try {
    const { stdout } = await execFileAsync(getDockerCmd(), args);
    return stdout
      .trim()
      .split(/\s+/)
      .find((a) => /^(\d{1,3}\.){3}\d{1,3}$/.test(a));
  } catch (error) {
    getLogger()
      .child('docker')
      .debug(`docker network inspect failed: ${describeDockerFailure(error, args)}`);
    return undefined;
  }
}

export async function ensureDockerAvailable(): Promise<void> {
  const cmd = getDockerCmd();
  const args = ['version', '--format', '{{.Server.Version}}'];
  try {
    await execFileAsync(cmd, args);
  } catch (error) {
    const err = error as { code?: string; stderr?: string; message?: string };
    if (err.code === 'ENOENT') {
      throw new DockerRunnerError(
        `${cmd} is not installed or not on PATH. cdkd local invoke needs Docker (or a compatible CLI specified via CDK_DOCKER) — install it and retry.`
      );
    }
    throw new DockerRunnerError(
      `${cmd} daemon is not reachable: ${describeDockerFailure(error, args)}. ` +
        'Start Docker Desktop / the docker daemon and retry.'
    );
  }
}

export function pickFreePort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.on('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        rejectPort(new Error('Could not allocate a host port'));
        return;
      }
      const port = address.port;
      server.close(() => resolvePort(port));
    });
  });
}

// cdkd-local-env-identity: a list of KEY NAMES whose values must travel off the
// docker argv — it supplies no identity and reads no credential source, so
// whichever identity the caller decided on upstream is what it routes.
export const SENSITIVE_ENV_KEYS: ReadonlySet<string> = new Set([
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
]);
