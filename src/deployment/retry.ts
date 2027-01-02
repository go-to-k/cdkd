import { phaseTimingsEnabled, recordPhase } from '../utils/phase-timings.js';
import {
  formatRetryClassificationSignals,
  hasReplayMayCollide,
  isAmbiguousOutcomeError,
  isIamPropagationError,
  isFreshRoleRefusalError,
  isResourcePolicyPrincipalError,
  markReplayMayCollide,
  isNameCooldownError,
  isTransientServerError,
  isMarkedNonRetryable,
  isRetryableTransientError,
  markNonRetryable,
  retryClassificationText,
} from './retryable-errors.js';
import { displaySafe, safeMsg, UNRENDERABLE } from '../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import {
  carryCreatedBeforeFailure,
  hasCreatedBeforeFailure,
  isAuxiliaryFailure,
  markAuxiliaryFailure,
  replayMadeAnotherResource,
  RETRY_AUXILIARY_OWNER,
} from '../provisioning/auxiliary-failure.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { isAmbiguousSocketError } from './retryable-errors/transient.js';
import {
  FRESH_PRINCIPAL_OPAQUE_INITIAL_DELAY_MS,
  FRESH_PRINCIPAL_OPAQUE_MAX_DELAY_MS,
  FRESH_PRINCIPAL_OPAQUE_MAX_RETRIES,
  FRESH_PRINCIPAL_OPAQUE_WINDOW_MS,
  isOpaqueHandlerFailure,
  isFreshPrincipalRefusal,
  isRequestShapeRefusal,
  mayHaveMadeUnnamed,
  speaksOfPermission,
} from './retryable-errors/fresh-principal-provenance.js';
import type { UpstreamWait } from '../provisioning/deferred-readiness.js';
import { mayClearOnceUpstreamIsReady } from './retryable-errors/unready-upstream-refusal.js';
import {
  LATE_ROLE_REFUSAL_INITIAL_DELAY_MS,
  LATE_ROLE_REFUSAL_MAX_DELAY_MS,
  LATE_ROLE_REFUSAL_MAX_RETRIES,
  lateRoleRefusalOf,
  roleNamesOf,
  type UnassumedRole,
} from './retryable-errors/late-role-refusal.js';
import { isNeverClearingRoleRefusal } from './retryable-errors/fresh-role-patterns.js';
import { isNameCollisionError } from './retryable-errors/name-collision.js';
import { enclosingDeadlineExpired, whileEnclosingDeadlinesPaused } from './resource-deadline.js';

export interface RetryLogger {
  debug(message: string): void;
  /**
   * Optional so a masking caller can omit it: passing an unmasked logger.warn could leak a
   * resolved secret.
   */
  warn?(message: string): void;
}

export const IAM_PROPAGATION_INITIAL_DELAY_MS = 250;

/**
 * Not below 2s: retried calls are rate-limited mutating APIs run in parallel, so denser polling
 * gets throttled.
 */
export const IAM_PROPAGATION_MAX_DELAY_MS = 2_000;

/** The dense IAM schedule must sleep at least as long in total as the generic one (47s). */
export const IAM_PROPAGATION_MAX_RETRIES = 26;

/**
 * Name-cooldown budget must exceed SQS's 60s wait after queue deletion before the name can be
 * reused.
 */
export const NAME_COOLDOWN_INITIAL_DELAY_MS = 2_000;

export const NAME_COOLDOWN_MAX_DELAY_MS = 10_000;

export const NAME_COOLDOWN_TOTAL_BUDGET_MS = 64_000;

export interface WithRetryOptions {
  /**
   * Sends no retry once the enclosing resource deadline has fired. Leave unset for cleanup that
   * must finish past it.
   */
  stopAtResourceDeadline?: boolean;
  /** Setting this or any other schedule knob opts out of the dense IAM and name-cooldown schedules. */
  maxRetries?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  logger?: RetryLogger;
  isInterrupted?: () => boolean;
  onInterrupted?: () => Error;
  sleep?: (ms: number) => Promise<void>;
  /**
   * The text may hold unredacted secrets and caller identity: classify on it, never log, throw or
   * persist it.
   */
  isRetryable?: (classificationText: string, error: unknown) => boolean;
  /**
   * Set only for creates declared idempotent: otherwise a create that may have landed is made
   * twice.
   */
  replayAmbiguousSocketError?: boolean;
  /**
   * Set only for creates declared idempotent: otherwise an error marked created-before-failure is
   * thrown, as a replay would send again a create that already returned.
   */
  replayCreatedResource?: boolean;
  /** Read at each failure, never up front: a policy can be written while the create is in flight. */
  freshPrincipalAtMs?: FreshPrincipalAtMs;
  /** When this run last wrote the role AWS says it could not assume. Read at each failure. */
  freshRoleAtMs?: (role: UnassumedRole) => number | undefined;
  /**
   * Read before each attempt: what this resource depends on and AWS has not finished (--no-wait).
   * After a refusal the returned wait runs, and the call is sent once more.
   */
  unreadyUpstream?: () => UpstreamWait | undefined;
  now?: () => number;
}

/** The newest write (`createdOnly`: creation) of a principal the resource references. */
export type FreshPrincipalAtMs = (options: {
  createdOnly?: boolean;
  /** Also through other resources. */
  indirect?: boolean;
}) => number | undefined;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const STOP_POLL_MS = 500;

/**
 * The wait has its own time limit, so this resource's deadline is paused. In a nested stack it
 * can wait for the stack around it, which does not hear that this stack has failed.
 */
async function untilStopped(
  wait: () => Promise<void>,
  isInterrupted: (() => boolean) | undefined
): Promise<void> {
  let poll: NodeJS.Timeout | undefined;
  const stopped = new Promise<void>((resolve) => {
    poll = setInterval(() => {
      if (isInterrupted?.() === true) resolve();
    }, STOP_POLL_MS);
  });
  try {
    await whileEnclosingDeadlinesPaused(() => Promise.race([wait(), stopped]));
  } finally {
    clearInterval(poll);
  }
}

export async function withRetry<T>(
  operation: () => Promise<T>,
  logicalId: string,
  opts: WithRetryOptions = {}
): Promise<T> {
  // logicalId can come from rollback-journal.json (writable by anyone with s3:PutObject), so
  // sanitize it.
  const shownId = displaySafe(logicalId, { asciiOnly: true }) || UNRENDERABLE;
  const maxRetries = opts.maxRetries ?? 8;
  const initialDelayMs = opts.initialDelayMs ?? 1_000;
  const maxDelayMs = opts.maxDelayMs ?? 8_000;
  const sleep = opts.sleep ?? defaultSleep;

  const defaultSchedule =
    opts.maxRetries === undefined &&
    opts.initialDelayMs === undefined &&
    opts.maxDelayMs === undefined &&
    opts.isRetryable === undefined;
  const attemptCeiling = defaultSchedule
    ? Math.max(maxRetries, IAM_PROPAGATION_MAX_RETRIES)
    : maxRetries;

  let lastError: unknown;
  // Latches: an interleaved throttle must not shrink the retry budget back to the generic limit.
  let sawPropagation = false;
  let propagationRetries = 0;
  let propagationSleptMs = 0;
  let nameCooldownRetries = 0;
  let nameCooldownSleptMs = 0;
  let serverErrorRetries = 0;
  let socketReplayRetries = 0;
  let freshPrincipalRetries = 0;
  let freshPrincipalSleptMs = 0;
  let lateRoleRetries = 0;
  let lateRoleSleptMs = 0;
  const now = opts.now ?? Date.now;
  // Latches once an attempt may have created the resource: a later "already exists" must not get a
  // live resource deleted.
  let replayMayCollide = false;
  // Carries the created-before-failure mark forward so the final error still names the resource to
  // journal.
  let previousError: unknown;
  const settle = (error: unknown): unknown =>
    replayMayCollide
      ? markReplayMayCollide(markAuxiliaryFailure(error, RETRY_AUXILIARY_OWNER))
      : error;

  let upstreamAwaited = false;

  for (let attempt = 0; attempt <= attemptCeiling; attempt++) {
    const awaitUpstream = upstreamAwaited ? undefined : opts.unreadyUpstream?.();
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      // Must read previousError before it is reassigned below.
      const replayMadeAnother = replayMadeAnotherResource(previousError, error);
      // Keep the old mark source if this error (frozen or primitive) could not take the mark.
      const carried = carryCreatedBeforeFailure(previousError, error);
      if (hasCreatedBeforeFailure(carried) || !hasCreatedBeforeFailure(previousError)) {
        previousError = carried;
      }
      if (
        isAuxiliaryFailure(error) ||
        hasReplayMayCollide(error) ||
        isAmbiguousOutcomeError(error)
      ) {
        replayMayCollide = true;
      }
      const message = describeAwsFailure(error).detail;
      // Redacted wrappers keep AWS's wording only on the cause chain; classifyText must never be
      // printed or thrown.
      const classifyText = retryClassificationText(error);

      // Must precede every classifier: a custom isRetryable replaces the default one, which is
      // what checks the marker.
      if (isMarkedNonRetryable(error)) {
        throw settle(error);
      }
      if (opts.replayCreatedResource !== true && hasCreatedBeforeFailure(error)) {
        opts.logger?.debug(
          safeMsg`  ${shownId}: not retrying - its create returned before this failure, and a retry would send it again`
        );
        throw settle(error);
      }
      // Do not log the physical id: it can be secret-derived and this logger has no mask.
      if (replayMadeAnother) {
        try {
          opts.logger?.warn?.(
            safeMsg`${shownId}: not retrying - a retried create made another resource instead of resuming the one an earlier attempt left behind, and only the latest is recorded for ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')}. Find the earlier one and delete it by hand`
          );
        } catch {
          // ignore: the error below matters
        }
        throw settle(error);
      }

      const shapeRefused = isRequestShapeRefusal(error, now());
      const lateRole = lateRoleRefusalOf(error);
      const lateRoleRetry =
        lateRole?.resendable === true &&
        lateRoleRetries < LATE_ROLE_REFUSAL_MAX_RETRIES &&
        !hasCreatedBeforeFailure(error) &&
        !isAuxiliaryFailure(error) &&
        !hasReplayMayCollide(error) &&
        lateRole.roles.every((role) => {
          const atMs = opts.freshRoleAtMs?.(role);
          return (
            atMs !== undefined && lateRole.acceptedAtMs - atMs < FRESH_PRINCIPAL_OPAQUE_WINDOW_MS
          );
        });
      const wordingRetryable =
        // Only the role's age decides a late refusal: a wording match would repeat it 26 times.
        lateRole === undefined &&
        ((opts.isRetryable
          ? opts.isRetryable(classifyText, error)
          : // The refusal quotes the refused value, which can hold a retryable wording.
            !shapeRefused && isRetryableTransientError(error, classifyText)) ||
          (opts.replayAmbiguousSocketError === true && isAmbiguousSocketError(error)));
      const isFresh = (options: Parameters<FreshPrincipalAtMs>[0]): boolean => {
        const atMs = opts.freshPrincipalAtMs?.(options);
        return atMs !== undefined && now() - atMs < FRESH_PRINCIPAL_OPAQUE_WINDOW_MS;
      };
      const freshPrincipalRefused =
        lateRole === undefined &&
        !wordingRetryable &&
        !isNeverClearingRoleRefusal(classifyText) &&
        !isNameCollisionError(classifyText) &&
        !hasCreatedBeforeFailure(error) &&
        !isAuxiliaryFailure(error) &&
        !hasReplayMayCollide(error) &&
        // Opaque handler failures are excluded so they keep their own schedule.
        !isOpaqueHandlerFailure(error) &&
        isFreshPrincipalRefusal(error) &&
        !shapeRefused &&
        (isFresh({ createdOnly: true }) ||
          (speaksOfPermission(error) && isFresh({ createdOnly: true, indirect: true })));
      const retryable = wordingRetryable || freshPrincipalRefused;
      const propagation =
        defaultSchedule &&
        lateRole === undefined &&
        (freshPrincipalRefused ||
          isIamPropagationError(classifyText) ||
          isFreshRoleRefusalError(classifyText));
      if (propagation) {
        sawPropagation = true;
      }
      const nameCooldown = defaultSchedule && !propagation && isNameCooldownError(classifyText);
      const freshPrincipalOpaque =
        !wordingRetryable &&
        lateRole === undefined &&
        freshPrincipalRetries < FRESH_PRINCIPAL_OPAQUE_MAX_RETRIES &&
        isOpaqueHandlerFailure(error) &&
        isFresh({ indirect: true });
      if (freshPrincipalOpaque && mayHaveMadeUnnamed(error)) replayMayCollide = true;
      const attemptLimit = sawPropagation ? IAM_PROPAGATION_MAX_RETRIES : maxRetries;
      if ((!retryable && !freshPrincipalOpaque && !lateRoleRetry) || attempt >= attemptLimit) {
        if (
          awaitUpstream !== undefined &&
          !shapeRefused &&
          mayClearOnceUpstreamIsReady(error, classifyText, awaitUpstream.names) &&
          !hasCreatedBeforeFailure(error) &&
          !(opts.stopAtResourceDeadline === true && enclosingDeadlineExpired()) &&
          opts.isInterrupted?.() !== true
        ) {
          upstreamAwaited = true;
          const refusal = safeMsg`${shownId}: AWS refused it before this wait: ${message}`;
          opts.logger?.debug(safeMsg`  ${refusal}`);
          try {
            await untilStopped(awaitUpstream, opts.isInterrupted);
          } catch (waitError) {
            // The wait's own error is thrown, and it does not hold what AWS said.
            opts.logger?.warn?.(refusal);
            throw waitError;
          }
          if (opts.isInterrupted?.() === true) {
            throw carryCreatedBeforeFailure(
              previousError,
              opts.onInterrupted ? opts.onInterrupted() : new Error('Interrupted')
            );
          }
          // Send once more, even when the schedule is used up.
          attempt -= 1;
          continue;
        }
        if (
          propagationRetries > 0 ||
          serverErrorRetries > 0 ||
          nameCooldownRetries > 0 ||
          socketReplayRetries > 0 ||
          freshPrincipalRetries > 0 ||
          lateRoleRetries > 0
        ) {
          // Key on the loop's exit condition, not the retry count: an interleaved throttle leaves
          // the count short.
          const budgetExhausted = sawPropagation && attempt >= attemptLimit;
          // Needs both: all cooldown retries spent AND the loop exhausted, not ended by another
          // error.
          const nameCooldownBudgetExhausted =
            nameCooldownRetries >= maxRetries && attempt >= attemptLimit;
          const spent: string[] = [];
          if (propagationRetries > 0) {
            spent.push(
              `${propagationRetries} IAM-propagation ` +
                `${propagationRetries === 1 ? 'retry' : 'retries'} over ` +
                `${(propagationSleptMs / 1000).toFixed(2)}s of propagation backoff` +
                `${budgetExhausted ? ' (the full propagation budget)' : ''}`
            );
          }
          if (nameCooldownRetries > 0) {
            spent.push(
              `${nameCooldownRetries} name-cooldown ` +
                `${nameCooldownRetries === 1 ? 'retry' : 'retries'} over ` +
                `${(nameCooldownSleptMs / 1000).toFixed(2)}s waiting for the name to be released` +
                `${nameCooldownBudgetExhausted ? ' (the full name-cooldown budget)' : ''}`
            );
          }
          if (serverErrorRetries > 0) {
            spent.push(
              `${serverErrorRetries} transient server-error ` +
                `${serverErrorRetries === 1 ? 'retry' : 'retries'} (HTTP 5xx)`
            );
          }
          if (socketReplayRetries > 0) {
            spent.push(
              `${socketReplayRetries} socket-reset ` +
                `${socketReplayRetries === 1 ? 'retry' : 'retries'} of an idempotent create`
            );
          }
          if (freshPrincipalRetries > 0) {
            spent.push(
              `${freshPrincipalRetries} ${freshPrincipalRetries === 1 ? 'retry' : 'retries'} ` +
                `over ${(freshPrincipalSleptMs / 1000).toFixed(2)}s of an unexplained handler ` +
                `failure while an IAM principal it references was seconds old`
            );
          }
          if (lateRoleRetries > 0) {
            spent.push(
              `${lateRoleRetries} ${lateRoleRetries === 1 ? 'retry' : 'retries'} over ` +
                `${(lateRoleSleptMs / 1000).toFixed(2)}s of backoff for an IAM role that AWS ` +
                `could not use yet`
            );
          }
          const summary = (): string =>
            `${shownId}: gave up after ${spent.join(' and ')} - ${message}` +
            formatRetryClassificationSignals(error);
          try {
            opts.logger?.warn?.(summary());
          } catch {
            // ignore: the original error matters
          }
        }
        throw settle(error);
      }

      const pastDeadline = (): boolean =>
        opts.stopAtResourceDeadline === true && enclosingDeadlineExpired();
      if (pastDeadline()) {
        opts.logger?.debug(safeMsg`  ${shownId}: not retrying - its --resource-timeout has passed`);
        throw settle(error);
      }

      const delay = lateRoleRetry
        ? Math.min(
            LATE_ROLE_REFUSAL_INITIAL_DELAY_MS * Math.pow(2, lateRoleRetries),
            LATE_ROLE_REFUSAL_MAX_DELAY_MS
          )
        : propagation
          ? Math.min(
              IAM_PROPAGATION_INITIAL_DELAY_MS * Math.pow(2, attempt),
              IAM_PROPAGATION_MAX_DELAY_MS
            )
          : nameCooldown
            ? Math.min(
                NAME_COOLDOWN_INITIAL_DELAY_MS * Math.pow(2, attempt),
                NAME_COOLDOWN_MAX_DELAY_MS
              )
            : freshPrincipalOpaque
              ? Math.min(
                  FRESH_PRINCIPAL_OPAQUE_INITIAL_DELAY_MS * Math.pow(2, freshPrincipalRetries),
                  FRESH_PRINCIPAL_OPAQUE_MAX_DELAY_MS
                )
              : Math.min(initialDelayMs * Math.pow(2, attempt), maxDelayMs);
      const backoffThroughThisAttemptMs = propagation
        ? propagationSleptMs + delay
        : propagationSleptMs;
      // Record the error class only, never its message (it can quote a value).
      if (phaseTimingsEnabled()) {
        recordPhase(
          'retries (every stack)',
          `retry after ${retryErrorClass(error)}`,
          delay,
          shownId
        );
      }
      opts.logger?.debug(
        `  ⏳ Retrying ${shownId} in ${delay / 1000}s (attempt ${attempt + 1}/${attemptLimit}${
          propagation
            ? `, ${(backoffThroughThisAttemptMs / 1000).toFixed(2)}s backoff through this attempt`
            : ''
        }) - ${message}`
      );

      if (lateRoleRetry) {
        opts.logger?.warn?.(
          safeMsg`${shownId}: AWS could not use an IAM role this deploy had just written (${roleNamesOf(lateRole.roles)}); trying again in ${delay / 1000}s`
        );
      }

      for (let waited = 0; waited < delay; waited += 1000) {
        if (opts.isInterrupted?.()) {
          // The interrupt error must inherit the created-before-failure mark, or the resource is
          // journaled with no id.
          throw carryCreatedBeforeFailure(
            previousError,
            opts.onInterrupted ? opts.onInterrupted() : new Error('Interrupted')
          );
        }
        if (pastDeadline()) throw settle(error);
        await sleep(Math.min(1000, delay - waited));
      }
      if (pastDeadline()) throw settle(error);

      if (lateRoleRetry) {
        lateRoleRetries++;
        lateRoleSleptMs += delay;
      } else if (propagation) {
        propagationRetries++;
        propagationSleptMs = backoffThroughThisAttemptMs;
      } else if (nameCooldown) {
        nameCooldownRetries++;
        nameCooldownSleptMs += delay;
      } else if (freshPrincipalOpaque) {
        freshPrincipalRetries++;
        freshPrincipalSleptMs += delay;
      } else if (opts.isRetryable === undefined && isTransientServerError(error)) {
        // Default classifier only: custom-classifier callers must get no give-up warn, and their
        // $metadata may throw.
        serverErrorRetries++;
      } else if (opts.replayAmbiguousSocketError === true && isAmbiguousSocketError(error)) {
        socketReplayRetries++;
      }
    }
  }

  throw lastError;
}

function retryErrorClass(error: unknown): string {
  const ident = (value: unknown): string | undefined =>
    typeof value === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(value) ? value : undefined;
  const name = ident((error as { name?: unknown } | null)?.name) ?? 'Error';
  const code = ident((error as { ccErrorCode?: unknown } | null)?.ccErrorCode);
  let root: string | undefined;
  let current: unknown = (error as { cause?: unknown } | null)?.cause;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth++) {
    root = ident((current as { name?: unknown }).name) ?? root;
    const next = (current as { cause?: unknown }).cause;
    if (next === current) break;
    current = next;
  }
  const parts = [code, root !== undefined && root !== name ? root : undefined].filter(
    (part): part is string => part !== undefined
  );
  return parts.length > 0 ? `${name} (${parts.join(', ')})` : name;
}

/**
 * On exhaustion, rethrow as non-retryable: replaying the whole create() would collide with the
 * resource it made.
 */
export async function withResourcePolicyPrincipalRetry<T>(
  op: () => Promise<T>,
  logicalId: string,
  opts: Pick<WithRetryOptions, 'logger' | 'isInterrupted' | 'onInterrupted' | 'sleep'>
): Promise<T> {
  try {
    return await withRetry(op, logicalId, {
      ...opts,
      stopAtResourceDeadline: true,
      isRetryable: (classificationText) => isResourcePolicyPrincipalError(classificationText),
      maxRetries: IAM_PROPAGATION_MAX_RETRIES,
      initialDelayMs: IAM_PROPAGATION_INITIAL_DELAY_MS,
      maxDelayMs: IAM_PROPAGATION_MAX_DELAY_MS,
    });
  } catch (error) {
    if (error instanceof Error && isResourcePolicyPrincipalError(retryClassificationText(error))) {
      opts.logger?.warn?.(
        safeMsg`${logicalId}: AWS still refused a principal in the resource policy after ${IAM_PROPAGATION_MAX_RETRIES} retries; giving up`
      );
      throw markNonRetryable(error);
    }
    throw error;
  }
}
