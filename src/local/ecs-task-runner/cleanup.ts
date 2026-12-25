import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { describeDockerFailure, getDockerCmd } from '../../utils/docker-cmd.js';
import { isPasteableIdent, safeMsg } from '../../utils/display-safe.js';
import { getLogger } from '../../utils/logger.js';
import { CONTAINER_LOG_DRAIN_TIMEOUT_MS, removeContainer } from '../docker-runner.js';
import { destroyTaskNetwork } from '../ecs-network.js';
import { quotedOrDescribed } from '../../utils/pasteable-command.js';
import {
  EcsTaskInterruptedError,
  IN_FLIGHT_STEP_TIMEOUT_MS,
  type EcsRunState,
  type InFlightDockerStep,
} from './types.js';

const execFileAsync = promisify(execFile);

async function runAfterContainersStopped(
  hook: (() => Promise<void>) | undefined,
  logger: ReturnType<typeof getLogger>
): Promise<void> {
  if (!hook) return;
  try {
    await hook();
  } catch (err) {
    logger.debug(safeMsg`afterContainersStopped hook failed: ${describeAwsFailure(err).detail}`);
  }
}

async function settleInFlightStep(
  state: EcsRunState,
  logger: ReturnType<typeof getLogger>
): Promise<void> {
  const step = state.inFlight;
  if (!step) return;
  logger.info('Waiting for the in-flight docker command so what it creates can be removed...');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    step.settled.then(() => true),
    new Promise<false>((r) => {
      timer = setTimeout(() => r(false), IN_FLIGHT_STEP_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);
  if (settled) return;
  step.abandoned = true;
  try {
    await step.abandon();
  } catch (err) {
    logger.debug(safeMsg`in-flight step removal failed: ${describeAwsFailure(err).detail}`);
  }
  logger.warn(
    safeMsg`The in-flight docker command did not finish within ${IN_FLIGHT_STEP_TIMEOUT_MS / 1000}s; removed ${step.subject.what} if it existed, but a docker command that completes later can still create it -- run '${step.subject.remedy}' if it appears.`
  );
}

/**
 * `abandon` runs even when the step fails under a closing run (^C can abort the CLI after
 * creation); must be safe if nothing exists.
 */
export async function runDockerStep<T>(
  state: EcsRunState,
  step: () => Promise<T>,
  record: (result: T) => void,
  abandon: () => Promise<void>,
  subject: InFlightDockerStep['subject']
): Promise<T> {
  if (state.closing) throw interruptedError();
  const run = step();
  const removeByName = (): Promise<void> => abandon().catch(() => undefined);
  // Must be registered before the `await` below, so `record` runs first.
  const settled = run.then(
    async (result) => {
      if (entry.abandoned) await removeByName();
      else record(result);
    },
    async () => {
      if (state.closing) await removeByName();
    }
  );
  const entry: InFlightDockerStep = { settled, abandon, subject };
  state.inFlight = entry;
  let result: T;
  try {
    result = await run;
  } finally {
    if (state.inFlight === entry) state.inFlight = undefined;
  }
  if (state.closing) throw interruptedError();
  return result;
}

export function namedSubject(
  kinds: readonly { kind: string; name: string; rm: string; list: string }[]
): InFlightDockerStep['subject'] {
  const what = kinds
    .map((k) => `${k.kind} ${quotedOrDescribed(k.name, `${k.kind} name`)}`)
    .join(' and ');
  // Never put a non-plain name in a pasteable command; list unfiltered, since `--cluster` sets the
  // prefix.
  const remedy = kinds.every((k) => isPasteableIdent(k.name))
    ? kinds.map((k) => `${k.rm} ${k.name}`).join('; ')
    : kinds.map((k) => k.list).join('; ');
  return { what, remedy };
}

export function interruptedError(): EcsTaskInterruptedError {
  return new EcsTaskInterruptedError();
}

export async function cleanupEcsRun(
  state: EcsRunState,
  options: {
    keepRunning: boolean;
    retainTask?: () => boolean;
    /**
     * Must run before the bounded log drain, so a second ^C cannot strand it. Not run when the task
     * is retained: its containers keep running.
     */
    afterContainersStopped?: () => Promise<void>;
  }
): Promise<void> {
  const logger = getLogger().child('ecs-runner');
  state.closing = true;
  await settleInFlightStep(state, logger);
  const logStreams = state.logStreams;
  state.logStreams = [];

  if (options.keepRunning && (options.retainTask?.() ?? true)) {
    for (const { stream } of logStreams) {
      try {
        stream.stop();
      } catch (err) {
        logger.debug(`log stream stop failed: ${describeAwsFailure(err).detail}`);
      }
    }
    await removeForwarders(
      state.forwarders.filter((f) => !f.joined),
      logger
    );
    state.forwarders = state.forwarders.filter((f) => f.joined);
  } else {
    for (const c of state.startedContainers) {
      const stopArgs = dockerStopArgs(c.id, CLEANUP_STOP_GRACE_SECONDS);
      try {
        await stopContainer(c.id, CLEANUP_STOP_GRACE_SECONDS);
      } catch (err) {
        logger.debug(`docker stop ${c.id} failed: ${describeDockerFailure(err, stopArgs)}`);
      }
    }
    await runAfterContainersStopped(options.afterContainersStopped, logger);
    await Promise.all(
      logStreams.map(async ({ stream }) => {
        try {
          await stream.drain(CONTAINER_LOG_DRAIN_TIMEOUT_MS);
        } catch (err) {
          logger.debug(safeMsg`log stream drain failed: ${describeAwsFailure(err).detail}`);
        }
      })
    );
    for (const c of state.startedContainers) {
      try {
        await removeContainer(c.id, { removeAnonymousVolumes: true });
      } catch (err) {
        logger.debug(
          `docker rm -f -v ${c.id} failed: ${describeDockerFailure(err, ['rm', '-f', '-v', c.id])}`
        );
      }
    }
    state.startedContainers = [];
    // Remove forwarders after containers (they share its network); use `rm -f`, since node as PID
    // 1 ignores SIGTERM.
    await removeForwarders(state.forwarders, logger);
    state.forwarders = [];
  }

  if (state.network && !state.network.ownedByCaller) {
    await destroyTaskNetwork(state.network);
  }
  state.network = undefined;

  for (const v of state.dockerVolumeNames) {
    const rmArgs = ['volume', 'rm', v];
    try {
      await execFileAsync(getDockerCmd(), rmArgs);
      logger.debug(`Removed docker volume ${v}`);
    } catch (err) {
      logger.debug(`docker volume rm ${v} failed: ${describeDockerFailure(err, rmArgs)}`);
    }
  }
  state.dockerVolumeNames = [];
}

async function removeForwarders(
  forwarders: EcsRunState['forwarders'],
  logger: ReturnType<typeof getLogger>
): Promise<void> {
  for (const f of forwarders) {
    try {
      await removeContainer(f.id);
    } catch (err) {
      logger.debug(
        safeMsg`docker rm -f ${f.id} failed: ${describeDockerFailure(err, ['rm', '-f', f.id])}`
      );
    }
  }
}

const CLEANUP_STOP_GRACE_SECONDS = 10;

export function dockerStopArgs(
  containerId: string,
  graceSeconds = CLEANUP_STOP_GRACE_SECONDS
): string[] {
  return ['stop', '-t', String(graceSeconds), containerId];
}

async function stopContainer(containerId: string, graceSeconds: number): Promise<void> {
  try {
    await execFileAsync(getDockerCmd(), dockerStopArgs(containerId, graceSeconds));
  } catch {
    // Ignore — the subsequent `docker rm -f` covers stuck containers.
  }
}
