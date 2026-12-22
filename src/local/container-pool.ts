import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { isPasteableIdent, safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';
import { quotedOrDescribed } from '../utils/pasteable-command.js';
import { pickFreePort, removeContainer, runDetached, streamLogs } from './docker-runner.js';
import type { ResolvedImageLambda, ResolvedZipLambda } from './lambda-resolver.js';
import { waitForRieReady } from './rie-client.js';
import { resolveRuntimeCodeMountPath, resolveRuntimeImage } from './runtime-image.js';

export interface ContainerHandle {
  logicalId: string;
  containerId: string;
  containerName: string;
  hostPort: number;
  containerHost: string;
  stopLogStream: () => void;
}

interface ContainerPoolEntry {
  logicalId: string;
  warm: ContainerHandle[];
  inUse: Set<ContainerHandle>;
  waitQueue: Array<{ resolve: (h: ContainerHandle) => void; reject: (err: Error) => void }>;
  idleTimer: NodeJS.Timeout | null;
  growthMutex: Promise<void>;
  drainResolvers: Array<() => void>;
}

export type ContainerSpec = ZipContainerSpec | ImageContainerSpec;

interface ContainerSpecBase {
  env: Record<string, string>;
  containerHost: string;
  debugPort?: number;
  tmpfs?: { target: string; sizeMb: number };
  extraHosts?: { host: string; ip: string }[];
  profileCredentialsFile?: { hostPath: string; containerPath: string };
  /** Env keys whose values must stay off the `docker run` argv (resolved secrets). */
  sensitiveEnvKeys?: ReadonlySet<string>;
}

export interface ZipContainerSpec extends ContainerSpecBase {
  kind: 'zip';
  lambda: ResolvedZipLambda;
  codeDir: string;
  platform: string;
  optDir?: string;
}

export interface ImageContainerSpec extends ContainerSpecBase {
  kind: 'image';
  lambda: ResolvedImageLambda;
  image: string;
  platform: string;
  command: string[];
  entryPoint?: string[];
  /**
   * `rieMount` is set together with an `entryPoint` naming it and a `command` holding the image's
   * EntryPoint + Cmd.
   */
  rieMount?: { hostPath: string; containerPath: string; readOnly: true };
  workingDir?: string;
}

export interface ContainerPoolOptions {
  perLambdaConcurrency: number;
  skipPull?: boolean;
  idleMs?: number;
  streamLogs?: boolean;
}

export interface ContainerPool {
  acquire(logicalId: string): Promise<ContainerHandle>;
  release(handle: ContainerHandle): void;
  dispose(): Promise<void>;
}

const DEFAULT_IDLE_MS = 60_000;
/** `docker run` has no timeout and may hang, so `dispose()` bounds its wait on in-flight starts. */
export const IN_FLIGHT_START_TIMEOUT_MS = 20_000;
const MAX_PER_LAMBDA_CONCURRENCY = 4;
const MIN_PER_LAMBDA_CONCURRENCY = 1;

export function createContainerPool(
  specs: Map<string, ContainerSpec>,
  options: ContainerPoolOptions
): ContainerPool {
  const logger = getLogger().child('container-pool');
  const concurrencyCap = clampConcurrency(options.perLambdaConcurrency);
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  const streamingEnabled = options.streamLogs !== false;

  const entries = new Map<string, ContainerPoolEntry>();
  let disposed = false;
  let disposeRun: Promise<void> | undefined;
  const disposeWaiters = new Set<() => void>();

  const inFlightStarts = new Map<Promise<ContainerHandle>, string>();

  for (const logicalId of specs.keys()) {
    entries.set(logicalId, emptyEntry(logicalId));
  }

  function emptyEntry(logicalId: string): ContainerPoolEntry {
    return {
      logicalId,
      warm: [],
      inUse: new Set(),
      waitQueue: [],
      idleTimer: null,
      growthMutex: Promise.resolve(),
      drainResolvers: [],
    };
  }

  async function startOne(spec: ContainerSpec, name: string): Promise<ContainerHandle> {
    const hostPort = await pickFreePort();
    if (disposed) throw disposedDuringStart(spec);
    logger.debug(
      `Starting container ${name} for ${spec.lambda.logicalId} (kind=${spec.kind}) on ${spec.containerHost}:${hostPort}`
    );

    let containerId: string;
    if (spec.kind === 'zip') {
      // Layers are pre-merged into one dir: Docker rejects two `-v` mounts at `/opt`.
      const optMount = spec.optDir
        ? [{ hostPath: spec.optDir, containerPath: '/opt', readOnly: true }]
        : [];
      // Read-only, so a compromised handler cannot tamper with the host-side credentials file.
      const extraMounts = spec.profileCredentialsFile
        ? [
            ...optMount,
            {
              hostPath: spec.profileCredentialsFile.hostPath,
              containerPath: spec.profileCredentialsFile.containerPath,
              readOnly: true,
            },
          ]
        : optMount;
      const containerCodePath = resolveRuntimeCodeMountPath(spec.lambda.runtime);
      const image = resolveRuntimeImage(spec.lambda.runtime);
      containerId = await removedIfDisposedOnFailure(
        name,
        runDetached({
          image,
          mounts: [{ hostPath: spec.codeDir, containerPath: containerCodePath, readOnly: true }],
          extraMounts,
          env: spec.env,
          ...(spec.sensitiveEnvKeys !== undefined && { sensitiveEnvKeys: spec.sensitiveEnvKeys }),
          cmd: [spec.lambda.handler],
          hostPort,
          host: spec.containerHost,
          name,
          platform: spec.platform,
          ...(spec.debugPort !== undefined && { debugPort: spec.debugPort }),
          ...(spec.tmpfs !== undefined && { tmpfs: spec.tmpfs }),
          ...(spec.extraHosts !== undefined && { extraHosts: spec.extraHosts }),
        })
      );
    } else {
      containerId = await removedIfDisposedOnFailure(
        name,
        runDetached({
          image: spec.image,
          mounts: [],
          extraMounts: [
            ...(spec.rieMount ? [spec.rieMount] : []),
            ...(spec.profileCredentialsFile
              ? [
                  {
                    hostPath: spec.profileCredentialsFile.hostPath,
                    containerPath: spec.profileCredentialsFile.containerPath,
                    readOnly: true,
                  },
                ]
              : []),
          ],
          env: spec.env,
          ...(spec.sensitiveEnvKeys !== undefined && { sensitiveEnvKeys: spec.sensitiveEnvKeys }),
          cmd: spec.command,
          hostPort,
          host: spec.containerHost,
          name,
          platform: spec.platform,
          ...(spec.entryPoint !== undefined && { entryPoint: spec.entryPoint }),
          ...(spec.workingDir !== undefined && { workingDir: spec.workingDir }),
          ...(spec.debugPort !== undefined && { debugPort: spec.debugPort }),
          ...(spec.tmpfs !== undefined && { tmpfs: spec.tmpfs }),
          ...(spec.extraHosts !== undefined && { extraHosts: spec.extraHosts }),
        })
      );
    }
    // Remove the container before this start settles, since `dispose()` waits for it.
    if (disposed) {
      await removeContainer(containerId).catch(() => undefined);
      throw disposedDuringStart(spec);
    }
    const stopLogStream = streamingEnabled ? streamLogs(containerId) : (): void => undefined;
    let ready: boolean;
    let wakeOnDispose: (() => void) | undefined;
    try {
      ready = await Promise.race([
        waitForRieReady(spec.containerHost, hostPort, 30_000).then(() => true),
        new Promise<false>((resolve) => {
          wakeOnDispose = () => resolve(false);
          disposeWaiters.add(wakeOnDispose);
        }),
      ]);
    } catch (err) {
      if (wakeOnDispose) disposeWaiters.delete(wakeOnDispose);
      stopLogStream();
      await removeContainer(containerId).catch(() => undefined);
      throw err;
    }
    if (wakeOnDispose) disposeWaiters.delete(wakeOnDispose);
    if (!ready || disposed) {
      stopLogStream();
      await removeContainer(containerId).catch(() => undefined);
      throw disposedDuringStart(spec);
    }
    return {
      logicalId: spec.lambda.logicalId,
      containerId,
      containerName: name,
      hostPort,
      containerHost: spec.containerHost,
      stopLogStream,
    };
  }

  async function withMutex<T>(entry: ContainerPoolEntry, body: () => Promise<T>): Promise<T> {
    const previous = entry.growthMutex;
    let release!: () => void;
    entry.growthMutex = new Promise<void>((r) => (release = r));
    try {
      await previous;
      return await body();
    } finally {
      release();
    }
  }

  async function tearDown(handle: ContainerHandle): Promise<void> {
    try {
      handle.stopLogStream();
    } catch (err) {
      logger.debug(
        `stopLogStream(${handle.containerName}) failed: ${describeAwsFailure(err).detail}`
      );
    }
    try {
      await removeContainer(handle.containerId);
    } catch (err) {
      logger.warn(
        `Failed to remove container ${handle.containerName}: ${describeAwsFailure(err).detail}. Continuing cleanup.`
      );
    }
  }

  /**
   * A failed `docker run` may still have created the container (^C can abort between create and
   * start).
   */
  async function removedIfDisposedOnFailure(name: string, run: Promise<string>): Promise<string> {
    try {
      return await run;
    } catch (err) {
      if (disposed) await removeContainer(name).catch(() => undefined);
      throw err;
    }
  }

  function disposedDuringStart(spec: ContainerSpec): Error {
    return new Error(`Container pool disposed while ${spec.lambda.logicalId} was starting`);
  }

  function poolSize(entry: ContainerPoolEntry): number {
    return entry.warm.length + entry.inUse.size;
  }

  function resetIdleTimer(entry: ContainerPoolEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (entry.warm.length === 0) return;
    entry.idleTimer = setTimeout(() => {
      void gcIdle(entry);
    }, idleMs);
    entry.idleTimer.unref?.();
  }

  async function gcIdle(entry: ContainerPoolEntry): Promise<void> {
    const handles = entry.warm.splice(0, entry.warm.length);
    entry.idleTimer = null;
    if (handles.length === 0) return;
    logger.debug(`Idle GC: tearing down ${handles.length} container(s) for ${entry.logicalId}`);
    await Promise.allSettled(handles.map((h) => tearDown(h)));
  }

  const pool: ContainerPool = {
    async acquire(logicalId: string): Promise<ContainerHandle> {
      const entry = entries.get(logicalId);
      if (!entry) {
        throw new Error(
          `containerPool.acquire: no spec registered for Lambda '${logicalId}'. This is a bug — every reachable route's Lambda should be registered at server boot.`
        );
      }

      if (entry.warm.length > 0) {
        const handle = entry.warm.shift()!;
        entry.inUse.add(handle);
        if (entry.idleTimer) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = null;
        }
        return handle;
      }

      return await withMutex(entry, async () => {
        if (entry.warm.length > 0) {
          const handle = entry.warm.shift()!;
          entry.inUse.add(handle);
          return handle;
        }

        if (poolSize(entry) < concurrencyCap) {
          const spec = specs.get(logicalId)!;
          const name = `cdkd-local-${spec.lambda.logicalId}-${process.pid}-${Math.floor(
            Math.random() * 1_000_000
          )}`;
          const startPromise = startOne(spec, name);
          inFlightStarts.set(startPromise, name);
          let handle: ContainerHandle;
          try {
            handle = await startPromise;
          } finally {
            inFlightStarts.delete(startPromise);
          }
          entry.inUse.add(handle);
          return handle;
        }

        return await new Promise<ContainerHandle>((resolveAcquire, rejectAcquire) => {
          entry.waitQueue.push({ resolve: resolveAcquire, reject: rejectAcquire });
        });
      });
    },

    release(handle: ContainerHandle): void {
      const entry = entries.get(handle.logicalId);
      if (!entry) return;
      entry.inUse.delete(handle);

      // Once `dispose()` starts, never hand off the handle; push it to `warm` so dispose removes
      // it.
      if (disposed) {
        entry.warm.push(handle);
        if (entry.inUse.size === 0) {
          for (const resolve of entry.drainResolvers.splice(0, entry.drainResolvers.length)) {
            try {
              resolve();
            } catch {
              /** swallow */
            }
          }
        }
        return;
      }

      const waiter = entry.waitQueue.shift();
      if (waiter) {
        entry.inUse.add(handle);
        waiter.resolve(handle);
        return;
      }

      entry.warm.push(handle);
      resetIdleTimer(entry);

      if (entry.inUse.size === 0 && entry.drainResolvers.length > 0) {
        for (const resolve of entry.drainResolvers.splice(0, entry.drainResolvers.length)) {
          try {
            resolve();
          } catch {
            /** swallow */
          }
        }
      }
    },

    dispose(): Promise<void> {
      disposeRun ??= disposeOnce();
      return disposeRun;
    },
  };

  async function settleInFlightStarts(): Promise<ContainerHandle[]> {
    const settledHandles: ContainerHandle[] = [];
    const starts = [...inFlightStarts];
    if (starts.length > 0) {
      logger.info(
        `Waiting for ${starts.length} in-flight container start(s) so their containers can be removed...`
      );
      const wrapped = starts.map(([p, name]) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        return Promise.race([
          p.then((h): { kind: 'ok'; handle: ContainerHandle } => ({ kind: 'ok', handle: h })),
          new Promise<{ kind: 'timeout'; name: string }>((r) => {
            timer = setTimeout(() => r({ kind: 'timeout', name }), IN_FLIGHT_START_TIMEOUT_MS);
          }),
        ])
          .catch((err: unknown) => {
            logger.debug(
              `In-flight startOne rejected during dispose: ${describeAwsFailure(err).detail}`
            );
            return { kind: 'rejected' as const };
          })
          .finally(() => clearTimeout(timer));
      });
      const results = await Promise.all(wrapped);
      const abandoned: string[] = [];
      for (const r of results) {
        if (r.kind === 'ok') {
          settledHandles.push(r.handle);
        } else if (r.kind === 'timeout') {
          abandoned.push(r.name);
        }
      }
      await Promise.allSettled(abandoned.map((name) => removeContainer(name)));
      for (const name of abandoned) {
        const shown = quotedOrDescribed(name, 'container name');
        const remedy = isPasteableIdent(name)
          ? `docker rm -f ${name}`
          : 'docker ps -a --filter name=cdkd-local-';
        // cdkd-raw-beside-safe: a constant number, and a remedy built only from a
        // name `isPasteableIdent` admitted or a fixed command.
        logger.warn(
          safeMsg`A container start was still pending after ${IN_FLIGHT_START_TIMEOUT_MS / 1000}s; removed container ${shown} if it existed, but a docker run that completes later can still start it -- run '${remedy}' if it appears.`
        );
      }
      inFlightStarts.clear();
    }
    return settledHandles;
  }

  async function disposeOnce(): Promise<void> {
    disposed = true;
    for (const wake of disposeWaiters) wake();
    disposeWaiters.clear();
    logger.debug('Disposing container pool');

    for (const entry of entries.values()) {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      for (const waiter of entry.waitQueue.splice(0, entry.waitQueue.length)) {
        try {
          waiter.reject(new Error(`Container pool disposed while ${entry.logicalId} was waiting`));
        } catch {
          /** swallow */
        }
      }
    }

    const startsSettled = settleInFlightStarts();

    const drainTimeoutMs = 30_000;
    const drainStart = Date.now();
    const entryDrains: Array<Promise<{ entry: ContainerPoolEntry; timedOut: boolean }>> = [];
    for (const entry of entries.values()) {
      if (entry.inUse.size === 0) continue;
      entryDrains.push(
        new Promise<{ entry: ContainerPoolEntry; timedOut: boolean }>((resolveDrain) => {
          entry.drainResolvers.push(() => resolveDrain({ entry, timedOut: false }));
          const t = setTimeout(() => {
            resolveDrain({ entry, timedOut: true });
          }, drainTimeoutMs);
          t.unref?.();
        })
      );
    }
    if (entryDrains.length > 0) {
      logger.debug(
        `Waiting for ${entryDrains.length} entry/entries' in-flight handle(s) to drain before teardown`
      );
      const drainResults = await Promise.all(entryDrains);
      let anyTimedOut = false;
      for (const r of drainResults) {
        if (r.timedOut) {
          anyTimedOut = true;
          logger.warn(
            `Container pool dispose timed out waiting for ${r.entry.inUse.size} in-flight handle(s) on ${r.entry.logicalId} after ${drainTimeoutMs}ms; tearing down anyway. The verify.sh \`docker rm -f cdkd-local-*\` sweep is the safety net.`
          );
        }
      }
      if (!anyTimedOut) {
        logger.debug(`In-flight drain completed in ${Date.now() - drainStart}ms`);
      }
    }

    const allHandles: ContainerHandle[] = [];
    for (const entry of entries.values()) {
      allHandles.push(...entry.warm.splice(0, entry.warm.length));
      for (const h of entry.inUse) allHandles.push(h);
      entry.inUse.clear();
    }

    allHandles.push(...(await startsSettled));

    await Promise.allSettled(allHandles.map((h) => tearDown(h)));
    entries.clear();
  }

  return pool;
}

function clampConcurrency(input: number): number {
  if (!Number.isFinite(input)) return 2;
  return Math.min(
    MAX_PER_LAMBDA_CONCURRENCY,
    Math.max(MIN_PER_LAMBDA_CONCURRENCY, Math.trunc(input))
  );
}
