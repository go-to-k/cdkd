import { ListResourcesCommand, type CloudControlClient } from '@aws-sdk/client-cloudcontrol';
import {
  deadlineAllowsRetryAfter,
  deadlineSleep,
  enclosingDeadlineRemainingMs,
  enclosingDeadlineSignal,
  throwIfDeadlineExpired,
  whileEnclosingDeadlinesPaused,
} from '../../deployment/resource-deadline.js';
import {
  getPriorAttempts,
  markRefusedBeforeApplying,
} from '../../deployment/prior-attempt-scope.js';
import { markNonRetryable } from '../../deployment/retryable-errors/marks.js';
import { isAmbiguousOutcomeError } from '../../deployment/retryable-errors/transient.js';
import { injectiveKey } from '../../state/record-keys.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { deployStopCause } from '../deferred-readiness.js';
import {
  InterruptedWaitError,
  type InterruptWatch,
  startInterruptWatch,
} from '../interrupt-watch.js';
import { ccPollCapMs } from '../slow-cc-operation-timeouts.js';
import { withReadDeadline } from './companion-read-deadline.js';
import { handlerVerdict, regionOrUndefined } from './handler-settle.js';

/**
 * Types whose service accepts one create at a time per account and Region, and whose handler
 * reports the refusal as InternalFailure. That code is ambiguous, so the engine never re-sends
 * after one that names no resource (unlike Throttling); the wait comes before the send. The value
 * is the `Status` a create in progress shows.
 */
export const ONE_CREATE_AT_A_TIME: ReadonlyMap<string, string> = new Map([
  ['AWS::PCS::Cluster', 'CREATING'],
]);

/**
 * Types whose service limits how often a create is requested, reported as InternalFailure too.
 * HealthLake: 1 CreateFHIRDatastore per minute, plus room for how late the handler sends it.
 */
export const CREATE_INTERVAL_MS: ReadonlyMap<string, number> = new Map([
  ['AWS::HealthLake::FHIRDatastore', 65_000],
]);

export const CREATE_SLOT_POLL_MS = 15_000;
const LIST_TIMEOUT_MS = 60_000;
/** Kept before the resource deadline, so a create is not sent too late to record its request. */
const SEND_ROOM_MS = 15_000;
/** Added to the poll cap: how long a create that no deadline bounds may keep its place. */
const HOLD_HEADROOM_MS = 15 * 60_000;

export interface CreateSlotDeps {
  client: CloudControlClient;
  sleep: (ms: number) => Promise<void>;
  info: (message: string) => void;
  debug: (message: string) => void;
}

/** Keyed by type and region; the value settles when the last create in line has ended. */
const lines = new Map<string, Promise<void>>();

export async function withCreateSlot<T>(
  logicalId: string,
  resourceType: string,
  deps: CreateSlotDeps,
  create: () => Promise<T>
): Promise<T> {
  const creating = ONE_CREATE_AT_A_TIME.get(resourceType);
  if (creating === undefined) {
    const intervalMs = CREATE_INTERVAL_MS.get(resourceType);
    if (intervalMs === undefined) return create();
    return withCreateInterval(logicalId, resourceType, intervalMs, deps, create);
  }

  const key = injectiveKey(resourceType, (await regionOrUndefined(deps.client)) ?? '');
  const ahead = lines.get(key);
  let leave!: () => void;
  const mine = new Promise<void>((resolve) => {
    leave = resolve;
  });
  // A waiter that gives up must not let the next one past the create still ahead of both.
  const last = ahead === undefined ? mine : Promise.all([ahead, mine]).then(() => undefined);
  lines.set(key, last);
  void last.then(() => {
    if (lines.get(key) === last) lines.delete(key);
  });

  // A call that never answers would hold the others for good: their clocks are paused in line.
  const deadline = enclosingDeadlineSignal();
  const watch = startInterruptWatch(waitingTo(logicalId, resourceType));
  const end = (): void => {
    watch.dispose();
    leave();
  };
  deadline?.addEventListener('abort', end, { once: true });
  let lifetime: NodeJS.Timeout | undefined;
  const throwIfStopped = stopCheck(logicalId, resourceType, watch);
  try {
    if (ahead !== undefined) {
      deps.info(
        safeMsg`${logicalId}: waiting for another ${resourceType} to finish creating; AWS creates one at a time per account and Region`
      );
      // The create ahead is bounded, so this one's budget starts after it.
      await whileEnclosingDeadlinesPaused(() => untilSettled(ahead, throwIfStopped, deps.sleep));
    }
    const listed = await untilNoneCreating(logicalId, resourceType, creating, throwIfStopped, deps);
    if (deadline === undefined) {
      // A rollback runs outside every deadline.
      lifetime = setTimeout(
        end,
        ccPollCapMs(resourceType, 'CREATE', CREATE_SLOT_POLL_MS) + HOLD_HEADROOM_MS
      );
      lifetime.unref();
    }
    try {
      return await create();
    } catch (error) {
      if (isAmbiguousOutcomeError(error)) getPriorAttempts(logicalId)?.notePossiblyLanded();
      if (!listed) {
        deps.info(
          safeMsg`${logicalId}: cdkd could not list ${resourceType} before this create. AWS creates one at a time per account and Region, so another one still creating may be why it failed.`
        );
      }
      throw error;
    }
  } finally {
    clearTimeout(lifetime);
    deadline?.removeEventListener('abort', end);
    watch.dispose();
    leave();
  }
}

function mayHaveLanded(logicalId: string): boolean {
  return getPriorAttempts(logicalId)?.possiblyLanded() === true;
}

/** After an earlier attempt that may have landed, the failure must still be journaled. */
function unsent(logicalId: string, error: Error): Error {
  return markNonRetryable(mayHaveLanded(logicalId) ? error : markRefusedBeforeApplying(error));
}

/** Keyed by type and region: when this process last sent a create. */
const lastSent = new Map<string, number>();

async function withCreateInterval<T>(
  logicalId: string,
  resourceType: string,
  intervalMs: number,
  deps: CreateSlotDeps,
  create: () => Promise<T>
): Promise<T> {
  const key = injectiveKey(resourceType, (await regionOrUndefined(deps.client)) ?? '');
  const remainingMs = (): number =>
    (lastSent.get(key) ?? Number.NEGATIVE_INFINITY) + intervalMs - performance.now();
  if (remainingMs() > 0) {
    deps.info(
      safeMsg`${logicalId}: waiting to create; AWS accepts one ${resourceType} create per minute per account and Region`
    );
    const watch = startInterruptWatch(waitingTo(logicalId, resourceType));
    const throwIfStopped = stopCheck(logicalId, resourceType, watch);
    try {
      // Again after each pause: another waiter may take the minute while it unwinds.
      while (remainingMs() > 0) {
        await whileEnclosingDeadlinesPaused(async () => {
          while (remainingMs() > 0) {
            throwIfStopped();
            await deps.sleep(Math.min(1_000, remainingMs()));
          }
        });
        throwIfStopped();
      }
    } finally {
      watch.dispose();
    }
  }
  // No await since the last check, so two waiters never take the same minute.
  lastSent.set(key, performance.now());
  try {
    return await create();
  } catch (error) {
    const code = handlerVerdict(error, 'CREATE')?.ccErrorCode;
    if (isAmbiguousOutcomeError(error)) {
      getPriorAttempts(logicalId)?.notePossiblyLanded();
      // The answer was lost: a second send could create a second one.
      if (code === undefined && error instanceof Error) markNonRetryable(error);
    }
    if (code === 'InternalFailure') {
      deps.info(
        safeMsg`${logicalId}: AWS accepts one ${resourceType} create per minute per account and Region. A recent create, or another process, may have used it. Check that this create left none behind, then deploy again after a minute.`
      );
    }
    throw error;
  }
}

function stopCheck(logicalId: string, resourceType: string, watch: InterruptWatch): () => void {
  return () => {
    const cause = watch.isInterrupted() ? 'user' : deployStopCause(logicalId, resourceType);
    if (cause === undefined) return;
    // This rejection can surface before the failure that caused it. As an InterruptedWaitError it
    // would then make the stack skip its rollback.
    const stop = new InterruptedWaitError(waitingTo(logicalId, resourceType), cause);
    throw unsent(logicalId, cause === 'user' ? stop : new Error(stop.message));
  };
}

function waitingTo(logicalId: string, resourceType: string): string {
  return safeMsg`Waiting to create ${logicalId} (${resourceType})`;
}

async function untilSettled(
  ahead: Promise<void>,
  throwIfStopped: () => void,
  sleep: (ms: number) => Promise<void>
): Promise<void> {
  let settled = false;
  const done = ahead.then(() => {
    settled = true;
  });
  while (!settled) {
    throwIfStopped();
    await Promise.race([done, sleep(1_000)]);
  }
}

/**
 * A create another process started, or one cdkd stopped watching, also holds the quota. A list
 * that was never readable does not block; a later failed read keeps the last answer. Past the cap
 * the create is sent: a holder stuck in this status must not hold it back for good. Returns whether
 * the last list was readable.
 */
async function untilNoneCreating(
  logicalId: string,
  resourceType: string,
  creating: string,
  throwIfStopped: () => void,
  deps: CreateSlotDeps
): Promise<boolean> {
  const capMs = ccPollCapMs(resourceType, 'CREATE', CREATE_SLOT_POLL_MS);
  let holder: string | undefined;
  let told = false;
  let listed = false;
  // The engine's own timeout would report and journal a create that was never sent.
  const notSent = (why: string): Error =>
    unsent(
      logicalId,
      new Error(
        safeMsg`cdkd did not send the create of ${resourceType}${mayHaveLanded(logicalId) ? ' again' : ''}: ${why}, and the resource timeout is about to end. Deploy again, or raise --resource-timeout.`
      )
    );
  const throwIfTooLate = (): void => {
    if (!deadlineAllowsRetryAfter(SEND_ROOM_MS)) {
      throw notSent(
        safeMsg`cdkd first checks that no other one is still creating, and too little time is left`
      );
    }
  };
  const startedAt = Date.now();
  const leftMs = (): number => capMs - (Date.now() - startedAt);
  for (;;) {
    throwIfTooLate();
    if (leftMs() <= 0) return listed;
    try {
      // A list that never answers would hold every create in line, whose own deadlines are paused.
      const timeoutMs = Math.min(
        LIST_TIMEOUT_MS,
        leftMs(),
        enclosingDeadlineRemainingMs() - SEND_ROOM_MS
      );
      const known = holder;
      holder = await withReadDeadline(
        (signal) => findCreating(deps.client, resourceType, creating, known, signal),
        timeoutMs
      );
      listed = true;
    } catch (error) {
      listed = false;
      deps.debug(
        safeMsg`${logicalId}: could not list ${resourceType} before the create: ${describeAwsFailure(error).summary}`
      );
    }
    // Also after the read: the create ahead may have just failed this deploy.
    throwIfStopped();
    throwIfDeadlineExpired();
    if (holder === undefined || leftMs() <= 0) {
      throwIfTooLate();
      return listed;
    }
    if (!told) {
      deps.info(
        safeMsg`${logicalId}: waiting for ${holder}, which is still creating; AWS creates one ${resourceType} at a time per account and Region`
      );
      told = true;
    }
    if (!deadlineAllowsRetryAfter(CREATE_SLOT_POLL_MS + 2 * SEND_ROOM_MS)) {
      throw notSent(
        safeMsg`${holder} is still creating, AWS creates one at a time per account and Region`
      );
    }
    for (let slept = 0; slept < CREATE_SLOT_POLL_MS; slept += 1_000) {
      await deadlineSleep(1_000, deps.sleep);
      throwIfStopped();
    }
  }
}

/** One unreadable entry must not hide a create in progress beside it. */
function statusOf(properties: string | undefined): unknown {
  try {
    return (JSON.parse(properties ?? '{}') as { Status?: unknown } | null)?.Status;
  } catch {
    return undefined;
  }
}

async function findCreating(
  client: CloudControlClient,
  resourceType: string,
  creating: string,
  held: string | undefined,
  abortSignal: AbortSignal
): Promise<string | undefined> {
  let nextToken: string | undefined;
  do {
    const page = await client.send(
      new ListResourcesCommand({
        TypeName: resourceType,
        ...(nextToken !== undefined && { NextToken: nextToken }),
      }),
      { abortSignal }
    );
    for (const { Identifier, Properties } of page.ResourceDescriptions ?? []) {
      const status = statusOf(Properties);
      const unreadable = held !== undefined && status === undefined && Identifier === held;
      if (status === creating || unreadable) return Identifier ?? 'another one';
    }
    nextToken = page.NextToken;
  } while (nextToken !== undefined);
  return undefined;
}
