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

/**
 * Wraps `docker pull` / `docker run` / `docker rm` for `cdkd local invoke`.
 *
 * Mirrors the style of `src/assets/docker-asset-publisher.ts` (execFile for
 * one-shot calls, spawn for long-running ones). Kept as a separate file so
 * the command layer's wiring stays small; PR 5 (container Lambda) is
 * expected to add a second non-build call site, at which point the
 * common surface can be lifted into a shared helper.
 */

export class DockerRunnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DockerRunnerError';
    Object.setPrototypeOf(this, DockerRunnerError.prototype);
  }
}

export interface DockerRunOptions {
  /** Image to run (e.g. `public.ecr.aws/lambda/nodejs:20`). */
  image: string;
  /**
   * Bind mounts: `[hostPath, containerPath]` pairs. cdkd uses this to
   * expose the function's local code at `/var/task` (read-only). Empty
   * for container Lambdas (PR 5) — the image already has the code at
   * `/var/task`, no host bind-mount needed.
   */
  mounts: { hostPath: string; containerPath: string; readOnly?: boolean }[];
  /**
   * Additional bind mounts applied AFTER `mounts` (PR 6 of #224, issue
   * #232 — Lambda Layers). The split is purely organizational: it lets
   * the call site keep "the function's own code" (`mounts`) separate
   * from any extra mounts the caller wants to compose. The docker-runner
   * emits one `-v <hostPath>:<containerPath>:<ro?>` per entry, in
   * order, with NO target-path coalescing — Docker rejects duplicate
   * targets (`Error response from daemon: Duplicate mount point: ...`),
   * so the caller MUST ensure each entry's `containerPath` is unique
   * across `mounts` + `extraMounts`. For Lambda Layers specifically:
   * AWS's "last layer wins on file collision" semantic is realized by
   * the caller (`materializeLambdaLayers` in `local-invoke.ts` /
   * `local-start-api.ts`) merging every layer's asset
   * directory into ONE host tmpdir in template order, then passing a
   * single `{hostPath: <tmpdir>, containerPath: '/opt'}` entry here —
   * NOT one mount per layer.
   */
  extraMounts?: { hostPath: string; containerPath: string; readOnly?: boolean }[];
  /** Environment variables to forward into the container. */
  env: Record<string, string>;
  /**
   * Container CMD. For ZIP Lambda base images this is the handler string,
   * e.g. `index.handler`. For container Lambdas (PR 5) this is the
   * `ImageConfig.Command` array — passed verbatim, may be empty when the
   * image's own CMD is sufficient.
   */
  cmd: string[];
  /** Host port to bind the container port to. */
  hostPort: number;
  /**
   * Container port to bind {@link hostPort} to. Defaults to 8080 (the RIE
   * port the Lambda local-invoke path uses); the AgentCore local-invoke path
   * passes 8000 (MCP Streamable-HTTP) or 9000 (A2A JSON-RPC) here so the
   * docker `-p` flag publishes the right port, not the RIE default.
   */
  containerPort?: number;
  /**
   * Extra env keys (beyond the always-sensitive AWS credential set) whose
   * VALUES must be routed through docker's value-from-process-env form
   * (`-e KEY` rather than `-e KEY=value`) so they never appear on the
   * `docker run` argv (`ps` / `/proc/<pid>/cmdline` / verbose debug logs).
   * The AgentCore local-invoke path passes the env keys that resolved to a
   * decrypted SSM `SecureString` value under `--from-cfn-stack` here so the
   * decrypted secret never lands on the argv. Always unioned with the
   * built-in AWS credential set ({@link SENSITIVE_ENV_KEYS}).
   */
  sensitiveEnvKeys?: ReadonlySet<string>;
  /** Host to bind to (default `127.0.0.1`). */
  host?: string;
  /**
   * Optional Node.js inspector port. When set the container also publishes
   * `<port>:<port>` and the caller is expected to have set
   * `NODE_OPTIONS=--inspect-brk=0.0.0.0:<port>` in `env`.
   */
  debugPort?: number;
  /**
   * `--platform <linux/amd64|linux/arm64>`. PR 5: container Lambdas
   * declare `Architectures`, and the run-time platform must match the
   * built image. Without this an arm64 host running an x86_64 Lambda
   * hits emulation (slow) and an x86_64 host running arm64 fails with
   * `exec format error`. Omitted when undefined (the ZIP path on the
   * host's default arch is the original behavior).
   */
  platform?: string;
  /**
   * `--entrypoint <first>` for container Lambdas (PR 5,
   * `ImageConfig.EntryPoint`). When set, only the first entry is passed
   * to docker as `--entrypoint` (docker accepts a single binary there);
   * the remaining entries are pre-pended to `cmd` as positional args.
   * The Lambda paths set it to the mounted RIE (`src/local/rie-mount.ts`,
   * issue #6018), or to `ImageConfig.EntryPoint` when no RIE is mounted.
   */
  entryPoint?: string[];
  /** `--workdir <dir>` for container Lambdas (PR 5, `ImageConfig.WorkingDirectory`). */
  workingDir?: string;
  /**
   * Optional `--name` for the container. `cdkd local start-api` sets a
   * stable `cdkd-local-<logicalId>-<pid>-<rand>` name so the verify.sh
   * trap can sweep orphans (`docker ps --filter name=cdkd-local-`)
   * regardless of how the server exited. `cdkd local invoke` leaves it
   * unset and lets docker auto-assign — short-lived containers don't
   * benefit from a stable name.
   */
  name?: string;
  /**
   * Optional `--network <name>` for the container. `cdkd local run-task`
   * uses this so every container in a task lands on the same per-task
   * docker network and can reach the metadata-endpoints sidecar at
   * `169.254.170.2`. Unset → docker's default bridge network (current
   * behavior for `cdkd local invoke` / `cdkd local start-api`).
   */
  network?: string;
  /**
   * Optional sized tmpfs mount (issue #440 — Lambda
   * `Properties.EphemeralStorage.Size`). When set, emits
   * `--tmpfs <target>:rw,size=<sizeMb>m` so the container's `<target>`
   * (typically `/tmp`) is a memory-backed filesystem capped at
   * `sizeMb` MiB. Handlers that exceed the cap fail with `ENOSPC`
   * the way they would on AWS, and handlers that detect free space
   * via `statvfs` / `df` see the configured cap rather than the
   * host's overlay-fs.
   *
   * Unset → no `--tmpfs` flag, the container's `/tmp` is whatever
   * the base image provides (preserves the pre-#440 behavior for
   * Lambdas without `EphemeralStorage`).
   */
  tmpfs?: { target: string; sizeMb: number };
  /**
   * Variables set AFTER the active `--aws-emulator` wiring, which would
   * otherwise scrub or replace them. The custom-resource runtime's local
   * Lambda / Step Functions endpoint (`AWS_ENDPOINT_URL_LAMBDA` /
   * `AWS_ENDPOINT_URL_SFN`, go-to-k/cdkd#6213) is the one user.
   */
  envAfterWiring?: Record<string, string>;
  /**
   * Host loopback ports the container's loopback forwarder serves in
   * addition to the wiring's own, for an `envAfterWiring` endpoint on
   * `127.0.0.1:<port>`. Ignored without an active wiring.
   */
  extraLoopbackPorts?: readonly number[];
  /**
   * Extra `--add-host <host>:<ip>` mappings written into the
   * container's `/etc/hosts`. Used by `cdkd local start-api`'s
   * WebSocket support (#462) to add
   * `host.docker.internal:host-gateway` so the Lambda container can
   * reach the host's `@connections` HTTP endpoint regardless of OS
   * (Docker Desktop on macOS / Windows already resolves
   * `host.docker.internal`; Linux native dockerd needs the explicit
   * `host-gateway` flag since 20.10+).
   */
  extraHosts?: { host: string; ip: string }[];
}

/**
 * Pull the image. No-op when `skipPull` is true.
 *
 * In verbose mode (`--verbose` / global log level `debug`), streams the
 * full `docker pull` progress live so the user sees per-layer downloads.
 * NOT necessarily to stdout: on a command holding a payload reservation --
 * which `cdkd local invoke` and `cdkd local invoke-agentcore` both do, and
 * both reach this function -- the child's fd 1 is redirected to stderr by
 * `spawnForeground` (`src/utils/docker-cmd/spawn.ts`, issue
 * [#2410](https://github.com/go-to-k/cdkd/issues/2410)), so the progress
 * lands there instead. Do not build on the fd-1 assumption; that is the one
 * this file's own leak was made of. In the default compact mode the call is
 * silent (cached
 * images are the common case; a fresh pull still shows progress only
 * via `--verbose`). Errors are always surfaced: the captured stderr is
 * folded into the thrown `DockerRunnerError` message.
 */
export async function pullImage(image: string, skipPull: boolean): Promise<void> {
  const logger = getLogger().child('docker');
  if (skipPull) {
    logger.debug(`Skipping docker pull for ${image} (--no-pull)`);
    return;
  }
  if (getLogger().getLevel() === 'debug') {
    logger.info(`Pulling ${image}...`);
    try {
      await runDockerForeground(['pull', image]);
    } catch (err) {
      throw new DockerRunnerError(
        `docker pull ${image} failed: ${describeDockerFailure(err, ['pull', image])}`
      );
    }
    return;
  }
  logger.debug(`Pulling ${image} (silent — pass --verbose to stream progress)`);
  // Captured-mode pull: stdout/stderr collected, mirrored only when
  // --verbose is on (which the branch above already handles via
  // runDockerForeground), so streamLive: false keeps the silent
  // contract on the default compact log level.
  try {
    await runDockerStreaming(['pull', image], { streamLive: false });
  } catch (err) {
    const e = err as { exitCode?: number | null };
    // Distinguish spawn-level failure (ENOENT — docker binary missing,
    // surfaces with the helpful Install-Docker / CDK_DOCKER hint from
    // `spawnStreaming`'s ENOENT branch) from non-zero exit (genuine
    // pull failure with captured stderr). The ENOENT path rejects with
    // a plain `Error` (no `exitCode` field); the non-zero-exit path
    // rejects with `SpawnError` (`exitCode` + `stderr` + `stdout`).
    if (e.exitCode === undefined || e.exitCode === null) {
      throw new DockerRunnerError(
        `docker pull ${image} failed: ${describeDockerFailure(err, ['pull', image])}`
      );
    }
    // Redacted like every other docker failure text, even though this argv
    // is `['pull', <image>]` and carries no user data: the rule is uniform so
    // no future edit has to re-derive whether THIS site needs it (issue #2440
    // review round 2 found this exact site unwrapped, hidden from the first
    // fence by the intermediate variable).
    const detail = describeDockerCapturedOutput(err, ['pull', image], '(no output)');
    throw new DockerRunnerError(`docker pull ${image} exited with code ${e.exitCode}: ${detail}`);
  }
}

/**
 * Run the container detached. Returns the container ID.
 *
 * The caller is responsible for:
 *   - polling `host:port` for RIE readiness,
 *   - issuing the invoke,
 *   - calling `removeContainer` from a `try`/`finally` so the container
 *     is cleaned up on any error path including SIGINT.
 */
export async function runDetached(opts: DockerRunOptions): Promise<string> {
  // The process-wide AWS wiring (endpoint forwarding, CA bundle, default-chain
  // credentials, `--aws-emulator`; `local-aws-wiring.ts`) applies to every
  // workload container started here. No wiring is active outside the
  // `cdkd local` commands, so their callers' argv is unchanged.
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
  // On the host network no sidecar runs (the workload's loopback is the
  // host's, shared by every workload): full emulator mode then sends SQS
  // straight to the emulator, as before the SQS sidecar (cdkd#6178).
  if (
    opts.network === 'host' &&
    wiring.sidecar?.passthrough &&
    wired.env['AWS_ENDPOINT_URL_SQS'] === wiring.sidecar.endpoint
  ) {
    delete wired.env['AWS_ENDPOINT_URL_SQS'];
    // The env's queue URLs were pointed at the sidecar (go-to-k/cdk-local#947):
    // point them at the emulator, where SQS now goes.
    const emulator = sqsEmulatorOriginOf(wired.env);
    if (emulator) repointLocalSqsQueueUrlsInEnv(wired.env, wiring.sidecar.endpoint, emulator);
  }
  const finalEnv = { ...wired.env, ...opts.envAfterWiring };
  // Under --aws-emulator, the real SQS hosts are unreachable from a container
  // whose SQS goes to the emulator, so a queue URL the workload reads at run
  // time (SSM, Secrets Manager, an event) fails closed instead of reaching
  // real SQS (go-to-k/cdkd#6257, go-to-k/cdk-local#947). Empty for a container
  // whose SQS is excepted to real AWS.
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
  // The extra ports go LAST: under `--aws-emulator` the forwarder's health
  // probe goes to the first port, which must be the emulator's.
  const ports = [
    ...new Set([
      ...loopbackPortsFor(wiring, wired.env, opts.network),
      // On the host network `127.0.0.1` is the host's: nothing to forward.
      ...(opts.network === 'host' ? [] : (opts.extraLoopbackPorts ?? [])),
    ]),
  ];
  // Pull the forwarder image BEFORE the workload starts, so the forwarder is
  // up within moments of the workload's own start.
  if (ports.length > 0) await prepareLocalLoopbackForwarder(wiring);
  const id = await runDetachedContainer(wiredOpts);
  // Returns once the forwarder is READY, so a Lambda invoke issued after this
  // reaches the endpoint on its first call.
  await attachLocalLoopbackForwarder(id, ports);
  return id;
}

/**
 * The caller's sensitive keys that still carry the CALLER's value once the
 * wiring has run (go-to-k/cdkd#6248). Under `--aws-emulator` the wiring forces
 * its own entries (the CA trust variables, the endpoints) over the caller's:
 * a key whose final value is the wiring's own, replacing a different caller
 * value, holds no caller secret any more, so it goes on the argv like any
 * wiring entry. Kept sensitive, a docker-client name among them (CDK's
 * BucketDeployment handler sets `AWS_CA_BUNDLE`) was dropped with a "Rename
 * the env var" warning the user cannot act on. A key the wiring leaves alone
 * keeps its mark, so a caller value that collides still warns; the
 * always-sensitive credential set is re-added by `runDetachedContainer`.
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
  // PR 6 (#232): layer mounts are emitted after the function's own
  // mounts. Order within `extraMounts` is preserved — the caller (the
  // CLI's `resolveZipImagePlan`) feeds layers in the same order they
  // appear in `Properties.Layers`, so AWS's "last layer wins on file
  // collision" semantics hold.
  if (opts.extraMounts) {
    for (const mount of opts.extraMounts) {
      const ro = mount.readOnly ? ':ro' : '';
      args.push('-v', `${mount.hostPath}:${mount.containerPath}${ro}`);
    }
  }

  // Sensitive env keys (decrypted SecureString SSM values from
  // `--from-cfn-stack` + the always-sensitive AWS credential set) are emitted
  // as value-less `-e KEY` so the value is read from the spawn-time process env
  // rather than the `docker run` argv. A key that NAMES a docker-client var is
  // dropped entirely (no flag) — emitting `-e DOCKER_HOST` for a key the spawn
  // env refuses to set would make docker resolve it against the CLIENT's own
  // env and hand the container the HOST's value (issue #2184). Shared with the
  // ECS path via `partitionSensitiveEnv`.
  const sensitiveKeys =
    opts.sensitiveEnvKeys && opts.sensitiveEnvKeys.size > 0
      ? new Set<string>([...SENSITIVE_ENV_KEYS, ...opts.sensitiveEnvKeys])
      : SENSITIVE_ENV_KEYS;
  const {
    flags,
    sensitiveEnv: passthroughEnv,
    collisions,
  } = partitionSensitiveEnv(opts.env, sensitiveKeys, {
    // Names the container in the win32 letter-case warnings (#2190); `cdkd
    // local start-api` sets a name carrying the function's logical id.
    ...(opts.name !== undefined && { subject: `Container '${opts.name}'` }),
  });
  args.push(...flags);

  // Issue #440 — Lambda EphemeralStorage.Size: emit `--tmpfs
  // <target>:rw,size=<N>m` so the container's `/tmp` is capped at the
  // templated value. Placed AFTER -e flags and BEFORE --workdir to
  // keep the order stable with the existing `-p` / `-v` / `-e`
  // mount-shaped block; downstream `--workdir` / `--entrypoint`
  // / image / cmd ordering is unchanged.
  if (opts.tmpfs) {
    args.push('--tmpfs', `${opts.tmpfs.target}:rw,size=${opts.tmpfs.sizeMb}m`);
  }

  if (opts.workingDir) {
    args.push('--workdir', opts.workingDir);
  }

  // ImageConfig.EntryPoint maps to `--entrypoint <first>` plus the rest
  // as positional args before CMD. Docker only accepts a single value
  // for `--entrypoint`; multi-arg entrypoints carry their tail through
  // the positional CMD slot. Most container Lambdas omit EntryPoint
  // entirely so `/lambda-entrypoint.sh` stays in charge of RIE dispatch.
  let entryPointTail: string[] = [];
  if (opts.entryPoint && opts.entryPoint.length > 0) {
    args.push('--entrypoint', opts.entryPoint[0]!);
    entryPointTail = opts.entryPoint.slice(1);
  }

  // ECR images are pulled or cache-verified by `pullEcrImage` beforehand; the
  // daemon must never pull one itself with the host's credentials (#6187).
  args.push(...noImplicitEcrPullArgs(opts.image), opts.image, ...entryPointTail, ...opts.cmd);

  const logger = getLogger().child('docker');
  // ONE verdict about this argv, on both channels. This line used to run a
  // narrower redactor (AWS credential keys only) than the error path below,
  // which is the shape issue #2440 reported one level down — and the review
  // showed the divergence pointed the WRONG way: `--verbose` renders the argv
  // on EVERY run, while the error path reaches it only when docker writes no
  // stderr. The rare channel was hardened and the certain one left open.
  // Masking the VALUE keeps what `--verbose` is actually read for (which
  // variables were passed, in what order, with which mounts and flags).
  logger.debug(`${getDockerCmd()} ${redactDockerArgvValues(args).join(' ')}`);

  if (collisions.length > 0) {
    logger.warn(
      `Env var(s) ${collisions.map((k) => JSON.stringify(k)).join(', ')} share a name with a variable the container client reads (docker, or the CDK_DOCKER binary) or have a malformed name (empty, or containing '=' / NUL), and were NOT passed to the container at all (a colliding name would hijack that client; a malformed name cannot form a valid environment variable). Rename the env var if the container needs it.`
    );
  }

  // Under finch's Lima VM the value-less `-e KEY` flags do not keep the value
  // off argv (#3600): refuse a caller-marked secret unless the operator opted
  // in, and warn about the rest (the AWS credential set). An `--env-vars`
  // value a `${NAME}` reference filled counts as caller-marked (go-to-k/cdkd#7993).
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
      // The value-less `-e KEY` flags read their values from here.
      // `dockerSpawnEnvWithSensitive` keeps the docker client's own critical
      // vars (DOCKER_HOST / PATH / ...) authoritative — but this is DEFENCE IN
      // DEPTH, redundant by construction, since `partitionSensitiveEnv` already
      // excluded every colliding key from `passthroughEnv`. Do not read a green
      // suite as proof this call is load-bearing; the guard lives in the
      // partition (issue #2184).
      env: dockerSpawnEnvWithSensitive(passthroughEnv),
    });
    return stdout.trim();
  } catch (error) {
    // `execFile` embeds the WHOLE `docker run` command line in `err.message`
    // (and in `String(error)`), so an unredacted fallback echoes every
    // `-e KEY=value` pair back to the user — the same argv the debug line
    // above masks (issue #2440). Both channels now use the same redactor;
    // they used to disagree, which is what the issue reported.
    throw new DockerRunnerError(`docker run failed: ${describeDockerFailure(error, args)}`);
  }
}

/**
 * `docker logs -f <id>` plumbed to stdout/stderr. Returns a function that
 * stops the stream (used by the caller in a `finally` block).
 *
 * The container's STDOUT follows the payload reservation
 * ({@link isStdoutReservedForPayload}), decided per chunk, the same way
 * `spawnStreaming` in `src/utils/docker-cmd/spawn.ts` routes its live mirror
 * (issue #2419). On `cdkd local invoke` / `local invoke-agentcore`, which
 * reserve stdout for the response, the Lambda RIE puts `START` / `END` /
 * `REPORT` and every handler log line — `console.error` included — on the
 * container's stdout, so it joins the container's stderr on OURS. The
 * long-running servers (`local start-api` / `run-task` / `start-service`,
 * via `container-pool.ts`) reserve nothing, so their stdout stays the human
 * log surface, byte-identical to before.
 *
 * Stopping is immediate: whatever the daemon has not relayed yet is lost. A
 * caller that must show every line the container printed uses
 * {@link followContainerLogs} and drains it instead.
 */
export function streamLogs(containerId: string): () => void {
  const stream = followContainerLogs(containerId);
  return () => stream.stop();
}

/** A running `docker logs -f` follower; see {@link followContainerLogs}. */
export interface ContainerLogStream {
  /** SIGTERM the follower now, dropping anything the daemon has not relayed. */
  stop(): void;
  /**
   * Resolve once the follower has exited AND its stdout / stderr are fully
   * read (the child's `close` event), so every line it relayed has been
   * written to ours. `docker logs -f` ends on its own once the container
   * stops, so the caller stops the container FIRST ({@link killContainer})
   * and removes it only after this resolves. Bounded: after `timeoutMs` the
   * follower is SIGTERMed and the promise resolves anyway. Resolves `true`
   * when the follower closed on its own, `false` on the timeout.
   */
  drain(timeoutMs: number): Promise<boolean>;
}

/** Where a {@link followContainerLogs} follower writes the container's two streams. */
export interface ContainerLogSinks {
  stdout(chunk: Buffer): void;
  stderr(chunk: Buffer): void;
}

/** {@link streamLogs}'s routing: stdout follows the payload reservation. */
const RESERVATION_ROUTED_SINKS: ContainerLogSinks = {
  stdout: (chunk) => {
    if (isStdoutReservedForPayload()) process.stderr.write(chunk);
    else process.stdout.write(chunk);
  },
  stderr: (chunk) => {
    process.stderr.write(chunk);
  },
};

/**
 * {@link streamLogs} with a drain (issue #4480). The daemon relays a
 * container's output to `docker logs -f` with a lag that grows under host
 * load, so a follower SIGTERMed right after the request returns drops the
 * handler's last lines — under load, all of them.
 */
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
  // Swallow the exit code; this child is just plumbing. A spawn failure
  // relays nothing, so there is nothing to drain either.
  proc.on('error', () => {
    /* the parent flow surfaces docker errors via runDetached / removeContainer */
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
          // Nothing waits for the SIGTERMed follower to close, so a chunk it
          // had in flight can still land after this resolves — only on this
          // timeout arm, which already gave up on a complete relay.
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

/**
 * Best-effort `docker kill <id>`: stops the container so a
 * {@link followContainerLogs} follower ends once it has relayed the
 * container's last line. SIGKILL is the signal `docker rm -f` delivers, so a
 * teardown that kills before it removes changes nothing for the container —
 * and, unlike `docker stop`, never waits out a grace period on a server that
 * ignores SIGTERM. Errors are swallowed (logged at debug), like
 * {@link removeContainer}: the container may already have exited.
 *
 * Bounded by `timeoutMs`: the teardown keeps the SIGINT handler installed
 * while it runs, so a hung daemon would otherwise make it un-interruptible.
 */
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

/** How long a teardown waits for `docker logs -f` to relay the container's last lines. */
export const CONTAINER_LOG_DRAIN_TIMEOUT_MS = 5000;

/**
 * Teardown order for a container whose logs are followed: kill it, wait for
 * the follower to relay everything (bounded), and only then let the caller
 * `docker rm -f` it (issue #4480). A missing stream or id is a no-op step.
 */
export async function killAndDrainContainerLogs(
  containerId: string | undefined,
  stream: ContainerLogStream | undefined,
  timeoutMs: number = CONTAINER_LOG_DRAIN_TIMEOUT_MS
): Promise<void> {
  if (!stream) return;
  if (containerId) await killContainer(containerId);
  await stream.drain(timeoutMs);
}

/**
 * Resolve once every write already queued on `process.stdout` and
 * `process.stderr` has been handed to the OS, or after `timeoutMs`. A
 * `process.exit` right after relaying container logs would otherwise truncate
 * them: writes to a pipe are asynchronous on macOS (issue #4480).
 */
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

/**
 * Best-effort `docker rm -f <id>`. Errors are swallowed (logged at debug)
 * because this typically runs from a `finally` and the parent has its own
 * error to surface.
 */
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

/**
 * `docker rm -f` for `ids`, SYNCHRONOUSLY: for a `process.on('exit')`
 * teardown, where no promise settles. Best-effort; errors are logged at debug.
 */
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

/** Whether `image` is in the local Docker image cache (`docker image inspect`). */
export async function imageInLocalCache(image: string): Promise<boolean> {
  const args = ['image', 'inspect', '--format', '{{.Id}}', image];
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

/**
 * The script of {@link startNamespacePortForwarder}: listen on
 * `127.0.0.1:<argv[1]>` and pipe each connection to `127.0.0.1:<argv[2]>`.
 * Bytes pass through untouched, so TLS stays end to end.
 */
export const NAMESPACE_PORT_FORWARDER_SCRIPT =
  "const net=require('net');const [l,t]=process.argv.slice(1).map(Number);" +
  // Each connection goes on in its own address family: one that came in on
  // `::1` (an `https://[::1]:<port>` emulator) is piped to `[::1]:<target>`.
  'const h=(c)=>{const u=net.connect(t,c.localAddress);c.pipe(u);u.pipe(c);' +
  "u.on('error',()=>c.destroy());c.on('error',()=>u.destroy());};" +
  // `::1` too, ignoring an error: a namespace without IPv6 still forwards IPv4.
  "const s6=net.createServer(h);s6.on('error',()=>{});s6.listen(l,'::1');" +
  "net.createServer(h).listen(l,'127.0.0.1',()=>console.log('ready'));";

/**
 * Forward `127.0.0.1:<listenPort>` to `127.0.0.1:<targetPort>` inside
 * `containerId`'s network namespace, from a sidecar on the loopback
 * forwarder's image, and wait until it listens. Returns the sidecar's id,
 * which the caller removes ({@link removeContainer}). The `--aws-emulator`
 * custom-resource runtime uses it to give CDK's Node.js handlers, which PUT
 * their response to port 443, a way to the emulator's port
 * (go-to-k/cdkd#6206).
 */
export async function startNamespacePortForwarder(
  containerId: string,
  listenPort: number,
  targetPort: number,
  readyTimeoutMs = 15_000,
  /** A name the caller can `docker rm -f` before this resolves (an exit mid-start). */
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
    LOOPBACK_FORWARDER_IMAGE,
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

/**
 * The default bridge network's gateway (`172.17.0.1` by default): where a
 * container's `host.docker.internal` (`host-gateway`) lands on Linux. Only an
 * IPv4 address is returned; anything else is `undefined`.
 */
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

/**
 * Verify the docker daemon is reachable. Surfaces a friendlier error than
 * the raw `ENOENT` / "Cannot connect to the Docker daemon" the user would
 * otherwise see at the first run call. Called once up front.
 */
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

/**
 * Allocate a free TCP port on `127.0.0.1`. Used to pick a host port for
 * publishing the RIE :8080 endpoint without colliding with whatever else
 * the user has running. The OS assigns a port via `port: 0` and we
 * close the probe before returning so docker can bind it next.
 *
 * There is a tiny race window between close and `docker run -p` — in
 * practice it's never been observed for local invoke; if it ever
 * surfaces, the caller can retry with a fresh port.
 */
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

/**
 * Built-in sensitive env keys whose VALUES are always routed through
 * docker's value-from-process-env form (`-e KEY` rather than
 * `-e KEY=value`) by {@link runDetached}. Stronger than any log-time
 * masking: the value is kept off the docker `run` argv entirely (and
 * therefore off `ps` / `/proc/<pid>/cmdline` as well as every rendering of
 * the argv) instead of only being hidden at display time. A caller
 * may extend this set via the `sensitiveEnvKeys` option (used by the
 * AgentCore local-invoke path to keep decrypted `--from-cfn-stack`
 * SecureString SSM values off the argv).
 */
// cdkd-local-env-identity: a list of KEY NAMES whose values must travel off the
// docker argv — it supplies no identity and reads no credential source, so
// whichever identity the caller decided on upstream is what it routes.
export const SENSITIVE_ENV_KEYS: ReadonlySet<string> = new Set([
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
]);
