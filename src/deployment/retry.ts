/**
 * Retry helper for resource provisioning operations that hit transient
 * AWS eventual-consistency errors (IAM propagation, Lambda Pending state,
 * dependency violations, etc.).
 *
 * Extracted from DeployEngine so the backoff schedule can be unit-tested
 * in isolation. The retryable-error classifier itself lives in
 * `./retryable-errors.ts`.
 */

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
} from './retryable-errors/fresh-principal-provenance.js';
import { isNeverClearingRoleRefusal } from './retryable-errors/fresh-role-patterns.js';
import { isNameCollisionError } from './retryable-errors/name-collision.js';
import { enclosingDeadlineExpired } from './resource-deadline.js';

export interface RetryLogger {
  debug(message: string): void;
  /**
   * Issue #2018: the one line that survives a run without `--verbose`.
   *
   * OPTIONAL because a caller may need to TRANSFORM the message rather than
   * forward it -- `drift.ts`'s revert threads a masking `debug` so a resolved
   * secret quoted back by an AWS error cannot reach the log (issue #1914), and
   * a required `warn` would have been silently satisfied by an unmasked
   * `logger.warn`. A caller that omits it loses only the give-up summary; the
   * retry behavior is identical either way.
   *
   * Do NOT describe every production caller as threading a real `Logger` -- an
   * earlier revision of this comment did, and it was false for exactly the
   * masking caller above.
   */
  warn?(message: string): void;
}

/**
 * Initial backoff for the IAM-propagation error class (issue: EC2 instance
 * launches burning ~10s of backoff waiting on a fresh instance profile).
 *
 * cdkd creates an `AWS::IAM::InstanceProfile` and issues `RunInstances` ~2.8s
 * later; CloudFormation and Terraform are slow enough between resources that
 * IAM has propagated by the time they call, cdkd outruns it. The measured
 * failure usually recovers within seconds, so the first re-probe should be
 * sub-second rather than the generic 1s.
 */
export const IAM_PROPAGATION_INITIAL_DELAY_MS = 250;

/**
 * Cap for the IAM-propagation backoff. Once the ramp reaches this value the
 * schedule stays FLAT — the whole point is a tight, predictable probe grid
 * across the window in which propagation completes, so the worst-case
 * overshoot is ~2s instead of the generic schedule's up-to-8s.
 *
 * Not lower than 2s on purpose: the retried call is usually a mutating,
 * tightly-rate-limited API (`RunInstances` refills ~2 req/s per account), and
 * the retry runs per-resource in parallel — three instances polling at 1s
 * would sit at 3 req/s and trade an IAM stall for a throttle stall. (If a
 * throttle DOES happen, its error classifies as non-propagation and the
 * generic exponential schedule takes over for that attempt, which is exactly
 * the desired self-correction.)
 */
export const IAM_PROPAGATION_MAX_DELAY_MS = 2_000;

/**
 * Retry budget for the IAM-propagation class.
 *
 * A denser schedule must NOT shrink the window in which propagation can still
 * be caught — that would trade latency for flakiness. The generic default
 * (1s/2s/4s/8s then capped, 8 retries) sleeps 47s in total, so the dense
 * schedule is given enough retries to cover at least as long:
 *
 *   0.25 + 0.5 + 1 + 2 x 23 = 47.75s over 26 retries
 *
 * Probe grid (seconds after the first failure): 0.25, 0.75, 1.75, 3.75, then
 * every 2s out to 47.75 — versus the generic 1, 3, 7, 15, 23, 31, 39, 47.
 * From 3.75s onwards the dense grid is strictly ahead, and it never lags the
 * generic one by more than 0.75s in the early band.
 */
export const IAM_PROPAGATION_MAX_RETRIES = 26;

/**
 * Backoff for the NAME-COOLDOWN class on the DEFAULT schedule — an AWS service
 * still holding a resource's name while an asynchronous delete of the previous
 * holder finishes (`NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS` in
 * ./retryable-errors.ts). Issue
 * [#2116](https://github.com/go-to-k/cdkd/issues/2116).
 *
 * **Why this class does not inherit the generic schedule.** The generic one
 * sleeps 1+2+4+8+8+8+8+8 = 47s, and the longest window in this class NAMES its
 * own duration: SQS's own sentence is "You must wait 60 seconds after deleting
 * a queue before you can create another with the same name." A 47s budget
 * against a 60s window does not converge — it just fails 47s later, which is
 * strictly worse than failing at once. That mismatch was live for as long as
 * `wait 60 seconds` has been in the generic table.
 *
 * **Where the numbers come from — precedent, not a fresh guess.** They are the
 * delete-then-re-create sites' existing budget, chosen for this exact window
 * (`deploy-engine/replacement.ts`'s `--replace` fallback and the rollback replay's
 * reverse-replacement (`rollback-executor/replay-retry.ts`) both pass `maxRetries: 8, initialDelayMs: 2_000,
 * maxDelayMs: 10_000`). Adopting it here makes the ordinary create path and
 * the re-create sites ride the SAME window with the SAME budget, which is the
 * property #2116 is about: whether a cooldown is survivable must not depend on
 * which call site met it.
 *
 *   2 + 4 + 8 + 10 x 5 = 64s over 8 retries
 *
 * Probe grid (seconds after the first failure): 2, 6, 14, 24, 34, 44, 54, 64 —
 * covering SQS's 60s and, with room to spare, the ~23s of `status: DELETING`
 * measured on an idle Step Functions state machine
 * (`tests/integration/custom-resource-provider`).
 *
 * **What it does NOT claim.** A window LONGER than 64s still fails, with the
 * same AWS message as before. This class converts "always fails" into "fails
 * only past a budget derived from the longest window AWS itself documents" —
 * and, unlike the generic schedule, a run that exhausts it now says so (see
 * the give-up summary in {@link withRetry}), so a too-short budget is
 * reportable rather than indistinguishable from having no retry at all.
 *
 * The retry COUNT is deliberately the generic 8 rather than a new ceiling, so
 * nothing about the loop's own exit condition moves. Same reason the dense IAM
 * grid needed its own count and this does not.
 *
 * **But "only the delay grid changes" understates the effect at the NESTED
 * sites, so state the compounding rather than implying there is none.** Three
 * call sites wrap a DEFAULT-schedule `withRetry` inside their own outer loop
 * (`deploy-engine/replacement.ts`'s `--replace` fallback,
 * `deploy-engine/update-replace/recreate.ts`'s named replacement, and
 * `rollback-executor/replay-reverse-replacement.ts`'s reverse-replacement). The inner loop is the one
 * this grid changes, and the outer one re-enters it per attempt, so the
 * product grows with it: total sleep on a cooldown at those sites measures
 * **487s -> 640s (8.1 -> 10.7 min)**. That is accepted, not overlooked -- it
 * stays inside the 30-minute per-resource `withResourceDeadline`, and the
 * alternative is an inner loop that cannot ride out the window it is nested
 * for. A reader auditing those budgets needs the number, which is why it is
 * here and not left to be re-derived.
 *
 * `dynamodb-index-busy-delete.ts` is unaffected and that was checked rather
 * than assumed: it passes all four knobs, so `defaultSchedule` is false and
 * this grid never applies to it -- its own deadline arithmetic stands.
 */
export const NAME_COOLDOWN_INITIAL_DELAY_MS = 2_000;

/** Cap for the name-cooldown backoff. See {@link NAME_COOLDOWN_INITIAL_DELAY_MS}. */
export const NAME_COOLDOWN_MAX_DELAY_MS = 10_000;

/**
 * Total sleep the name-cooldown grid spends across the generic 8 retries, in
 * milliseconds — 64s. Exported so a test can assert the budget covers the 60s
 * SQS window by ARITHMETIC rather than by re-summing the schedule by hand, and
 * so the JSDoc above cannot drift from what the loop does.
 */
export const NAME_COOLDOWN_TOTAL_BUDGET_MS = 64_000;

export interface WithRetryOptions {
  /**
   * go-to-k/cdkd#8836: start no new attempt once the per-resource deadline
   * enclosing the call (`--resource-timeout`) has fired. Set ONLY by the deploy
   * engine's retry of the operation the deadline times. Off for every other
   * caller, such as a provider's cleanup of a failed create, which must keep
   * its retries even inside an expired deadline.
   */
  stopAtResourceDeadline?: boolean;
  /**
   * Max number of retries after the first attempt. Defaults to 8.
   *
   * Setting this (or any other schedule knob) opts the call OUT of the dense
   * IAM-propagation schedule — see {@link withRetry}.
   */
  maxRetries?: number;
  /**
   * Initial backoff in milliseconds. Subsequent retries double it
   * (1s -> 2s -> 4s -> ... at the default of 1_000ms).
   *
   * The default of 1_000ms is tuned for the typical AWS eventual-consistency
   * window of 2-5s (a freshly-created Lambda leaving Pending state, an async
   * delete releasing a dependency). A longer initial delay (e.g. 10s) adds
   * idle time on the deploy critical path even when the underlying window is
   * much shorter. IAM-propagation errors are denser still and have their own
   * schedule ({@link IAM_PROPAGATION_INITIAL_DELAY_MS}), which this option
   * disables when set.
   */
  initialDelayMs?: number;
  /**
   * Cap for the per-retry delay in milliseconds. Once the doubling schedule
   * reaches this value it stays flat instead of growing further. Defaults to
   * 8_000ms.
   *
   * Why cap: an eventual-consistency window has a long-ish tail (occasional
   * 20-30s waits past the typical 2-5s window). Pure exponential backoff turns
   * a single stall into 16s, 32s, 64s waits — far more than the underlying
   * window. Capping at 8s lets us still poll roughly every 8s once we're past
   * the early ramp-up, recovering as soon as AWS stabilises.
   */
  maxDelayMs?: number;
  /** Optional debug logger; receives one line per retry attempt. */
  logger?: RetryLogger;
  /**
   * Optional interrupt check — invoked once per second while sleeping.
   * Throws an interrupt error (e.g. on SIGINT) to abort the retry loop early.
   */
  isInterrupted?: () => boolean;
  /** Thrown when `isInterrupted()` returns true mid-sleep. */
  onInterrupted?: () => Error;
  /** Override the sleep implementation (used by tests to skip real waits). */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Override the retryable-error classifier. When set, this replaces
   * {@link isRetryableTransientError} for THIS call — used by callers that
   * need to retry an error shape the shared transient table deliberately
   * excludes (e.g. the --replace delete-first fallback retrying
   * "already exists" while an async delete releases the name).
   *
   * `classificationText` is NOT `error.message`, and the difference is
   * load-bearing (issue [#2302](https://github.com/go-to-k/cdkd/issues/2302)).
   * For an error that declared its message incomplete via `markRedactedCause`,
   * it is {@link retryClassificationText}'s join of the whole `.cause` chain,
   * so a wrapper that withheld AWS's wording can still be classified on it.
   *
   * **Never LOG, THROW or persist this string.** It is the union of exactly
   * the text the redaction exists to withhold — for the S3 wraps that is an
   * `AccessDenied` naming the caller's account, role and session — and it can
   * also contain text `maskErrorMessage` deliberately kept OUT of the
   * top-level message, since `elbv2-provider.ts` and
   * `servicediscovery-provider.ts` mask their message while threading the raw
   * error as `cause` (the issue #2038 masking surface). Classify on it; print
   * `error.message`, which is what this function's own `warn` / `debug` lines
   * use.
   */
  isRetryable?: (classificationText: string, error: unknown) => boolean;
  /**
   * go-to-k/cdkd#7141: also retry an AMBIGUOUS SOCKET error
   * (`isAmbiguousSocketError`: a reset, a broken pipe or a client-side timeout
   * after the send), within the same budget. Set ONLY around a create its
   * provider declared idempotent (`ResourceProvider.idempotentCreateTypes`), a
   * put of the whole document whose replay converges on what a landed attempt
   * did. Every other call leaves it unset: a create that may have landed is
   * not made twice. Not a schedule knob, so it keeps the default schedule.
   */
  replayAmbiguousSocketError?: boolean;
  /**
   * go-to-k/cdkd#8106: when (epoch ms) this deploy last wrote an IAM principal
   * the wrapped create / update references. Set only by the deploy engine.
   * A Cloud Control handler failure whose text explains nothing
   * (`isOpaqueHandlerFailure`) is then retried while that principal is younger
   * than `FRESH_PRINCIPAL_OPAQUE_WINDOW_MS`, at most
   * `FRESH_PRINCIPAL_OPAQUE_MAX_RETRIES` times. Not a schedule knob.
   */
  freshPrincipalWrittenAtMs?: number;
  /**
   * go-to-k/cdkd#8803: when (epoch ms) this deploy last wrote an IAM principal
   * it CREATED that the wrapped write references. Set only by the deploy
   * engine. Any refusal is then retried as IAM propagation (the dense grid)
   * while that principal is younger than `FRESH_PRINCIPAL_OPAQUE_WINDOW_MS`,
   * whatever its wording; the exclusions are `freshPrincipalRefused`'s.
   */
  freshPrincipalCreatedAtMs?: number;
  /** Clock override for the fresh-principal window (tests). */
  now?: () => number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Run `operation`, retrying transient failures with exponential backoff
 * capped at `maxDelayMs`.
 *
 * Backoff at the defaults (initialDelayMs=1_000, maxDelayMs=8_000, maxRetries=8):
 *   1s -> 2s -> 4s -> 8s -> 8s -> 8s -> 8s -> 8s   (cumulative 47s)
 *
 * IAM-propagation failures (see `isIamPropagationError`) instead use the dense
 * schedule 0.25s -> 0.5s -> 1s -> 2s -> 2s ... over
 * {@link IAM_PROPAGATION_MAX_RETRIES} retries (cumulative 47.75s), because that
 * class usually resolves within seconds and the generic schedule's coarse
 * 4s/8s steps overshoot it. The dense schedule applies ONLY when the caller
 * left the schedule at its defaults — a caller that passed its own
 * `maxRetries` / `initialDelayMs` / `maxDelayMs` / `isRetryable` picked that
 * schedule deliberately (e.g. the DELETE path's 3 retries from 5s — 5s/8s/8s,
 * since it passes `initialDelayMs` but leaves `maxDelayMs` at the 8s default —
 * or the delete-then-re-create sites' ~64s budget covering SQS's 60s name
 * cooldown) and gets it verbatim.
 *
 * A THIRD class rides its own grid on the default schedule since issue
 * [#2116](https://github.com/go-to-k/cdkd/issues/2116): a NAME COOLDOWN (a
 * service still holding a name while an async delete finishes) gets
 * 2s/4s/8s then 10s to a 64s total, because the longest window in that class
 * NAMES its duration -- SQS says "wait 60 seconds" -- and the generic 47s
 * cannot ride out a 60s wait. See {@link NAME_COOLDOWN_INITIAL_DELAY_MS}.
 *
 * The class is re-evaluated per attempt, so a propagation retry that runs into
 * a throttle backs OFF exponentially for that attempt instead of hammering.
 *
 * Non-retryable errors are rethrown immediately. The transient-error
 * classifier is `isRetryableTransientError` from ./retryable-errors.ts, or
 * `opts.isRetryable` when the caller supplies one — EXCEPT for an error marked
 * by `markNonRetryable`, which is rethrown ahead of either, so a deliberate
 * cdkd refusal cannot be turned back into a retry by a custom classifier
 * (issue #1778).
 *
 * REPORTING (issue #2018). A propagation sequence that gives up emits ONE
 * `warn` line naming how many retries it spent and how much of the budget it
 * slept, and the per-attempt `debug` lines carry the running total. Before
 * this, an exhausted retry rethrew the raw AWS error and nothing in a
 * default-verbosity run distinguished "cdkd retried for 47.75s" from "cdkd
 * has no retry for this at all" — which is why a field report of exactly this
 * failure could only be diagnosed by reading the source and diffing two
 * releases. Neither counter feeds a control decision; they are reporting only.
 */
export async function withRetry<T>(
  operation: () => Promise<T>,
  logicalId: string,
  opts: WithRetryOptions = {}
): Promise<T> {
  // `logicalId` is display-only here -- it names the operation in the give-up
  // summary and the per-attempt debug line -- and the rollback executor hands
  // it a value straight from `rollback-journal.json`, which anyone with
  // `s3:PutObject` writes (issue #3092). Sanitized ONCE at the entry so every
  // caller inherits it: the ASCII allowlist, since every label a caller passes
  // is ASCII (a CFn logical id, `Fn::GetAtt [X, Arn]`, `<id> (<dimension>)`)
  // and is identity under it. NOT `displayIdent`: a label here is not always a
  // plain identifier, so its boundary quoting would change the resolver's and
  // the providers' ordinary lines; the executor passes an already-rendered
  // label instead.
  const shownId = displaySafe(logicalId, { asciiOnly: true }) || UNRENDERABLE;
  const maxRetries = opts.maxRetries ?? 8;
  const initialDelayMs = opts.initialDelayMs ?? 1_000;
  const maxDelayMs = opts.maxDelayMs ?? 8_000;
  const sleep = opts.sleep ?? defaultSleep;

  // Only the default schedule gets the propagation fast path; any explicit
  // knob means the caller owns the cadence.
  const defaultSchedule =
    opts.maxRetries === undefined &&
    opts.initialDelayMs === undefined &&
    opts.maxDelayMs === undefined &&
    opts.isRetryable === undefined;
  const attemptCeiling = defaultSchedule
    ? Math.max(maxRetries, IAM_PROPAGATION_MAX_RETRIES)
    : maxRetries;

  let lastError: unknown;
  // Latches on the first propagation error and never clears. The DELAY is
  // re-derived per attempt (a throttle mid-propagation still backs off
  // exponentially), but the BUDGET must not be, or an interleaved throttle
  // collapses the window the dense schedule exists to cover: the generic
  // limit is 8, so a throttle on attempt 9 of a propagation sequence would
  // abort at ~9.5s of the intended 47.75s -- shorter than the generic
  // schedule it is supposed to be a superset of. A sequence that never sees
  // a propagation error keeps the generic 8.
  let sawPropagation = false;
  // Issue #2018: the retry's own work has to be READABLE from a normal run.
  // Both counters are for reporting only -- neither feeds a control decision,
  // so a mis-count can never change how long the loop runs.
  //
  // `propagationSleptMs` accumulates the INTENDED delay rather than measured
  // wall-clock: it is the budget the schedule spent, which is the number the
  // 47.75s cap is expressed in and therefore the one a reader compares against
  // it. Measured elapsed would additionally carry each attempt's API latency
  // and make "did we reach the cap?" unanswerable from the line.
  let propagationRetries = 0;
  let propagationSleptMs = 0;
  // Issue #2116: retries this sequence spent riding out a NAME COOLDOWN, and
  // the backoff they slept. Counted separately from the propagation pair for
  // the same reason that pair is separate from `serverErrorRetries` -- the
  // seconds figure exists to be compared against THIS class's 64s budget, and
  // folding in another class's waits makes that comparison meaningless.
  // Reporting only; neither figure feeds a control decision.
  let nameCooldownRetries = 0;
  let nameCooldownSleptMs = 0;
  // Issue #2026: retries this sequence spent on a transient SERVER error
  // (HTTP 500/502/503/504). Counted separately from the propagation figures so
  // the give-up line can REPORT the class this issue made retryable -- without
  // it, a sequence retried purely on 5xx burns its whole budget and rethrows
  // the raw AWS error with nothing printed, which is exactly the silence issue
  // #2018 existed to remove for the propagation class. Reporting only.
  let serverErrorRetries = 0;
  // go-to-k/cdkd#7141: retries spent replaying an ambiguous socket error on an
  // idempotent create, so a give-up after them says cdkd retried. Reporting only.
  let socketReplayRetries = 0;
  // go-to-k/cdkd#8106: opaque handler failures retried because the write
  // references a principal this deploy wrote seconds ago, and their backoff.
  let freshPrincipalRetries = 0;
  let freshPrincipalSleptMs = 0;
  const now = opts.now ?? Date.now;
  // Issue #3972: latches once an attempt failed with an AUXILIARY-marked error
  // (`markAuxiliaryFailure`) and never clears. That attempt's main create had
  // SUCCEEDED, and a provider that does not retire what it materialized leaves
  // the resource in place, so the REPLAY's main create can collide with it --
  // an "already exists" raised before the replay's own flag is set, unmarked,
  // which the name-collision classifier would credit to the resource and a
  // caller would answer by DELETING a live one (`--replace`'s old resource, the
  // rollback reverse-replacement's new one). So every error this call throws
  // once the latch is armed -- the arming attempt's own error too, when it is
  // the one thrown -- carries the auxiliary mark forward. The latch changes only
  // what the thrown error is anchored to, never whether an attempt is retried.
  // That includes the outer loops below, which retry "already exists" and so
  // still spend their ~64s budget on a replayed collision: kept, because a
  // provider that retires its resource in the catch can hit a late release of
  // its OWN async delete there, which that retry rides out.
  //
  // It also covers the NESTED loops (the delete-then-re-create sites wrap a
  // default-schedule `withRetry` inside one retrying "already exists"): the
  // inner loop's throw carries the mark, so the outer loop latches on it, and
  // its later attempts -- each a fresh inner loop that never saw the auxiliary
  // failure -- are marked by the outer one.
  //
  // Issue #3978: an attempt that ended AMBIGUOUS (`isAmbiguousOutcomeError`: a
  // non-throttle 5xx, a Cloud Control handler failing mid-create, or a socket
  // reset / timeout after the send -- that last arm is replayed only for a
  // caller passing `replayAmbiguousSocketError`, an idempotent create) arms the
  // same latch. Its main create may have SUCCEEDED server-side, so the replay
  // can collide with the resource that very request made -- the #3972 outcome
  // with no auxiliary call involved. An SDK-level throttle does not arm it:
  // the service declared it did nothing, so a later collision is with a
  // resource that already held the name, and stays credited. Nor does a 4xx,
  // including an IAM-propagation rejection. (A Cloud Control HANDLER's
  // `Throttling` / `GeneralServiceException` does arm it: the handler may have
  // made the resource first.)
  //
  // Armed for EVERY caller, not only create, because this loop cannot tell
  // which it wraps. The auxiliary mark is read by the two logical-id-anchored
  // classifiers: `isNameCollisionErrorFrom` (the intended one, read only on
  // CREATE errors) and `isUpdateUnsupportedError` (read on the UPDATE path's
  // error). On the latter the latch can withhold the Cloud Control
  // `UnsupportedActionException` auto-replacement when an earlier attempt of
  // the same update ended ambiguous: the update fails instead of replacing,
  // and a re-run replaces. Accepted, since it trades a re-run for a deletion.
  //
  // The AWS SDK's OWN retry of a 5xx inside one `send` is not visible here --
  // its collision surfaces from this loop's first attempt (#3978 layer (b)).
  //
  // Two stamps, because the auxiliary one cannot land on every chain: it
  // writes the first link without its own `logicalId`, and a Cloud Control
  // `CloudControlOperationFailedError` carries the owner's id and no `cause`.
  // `markReplayMayCollide` is read by the collision classifier alone, so it
  // closes that gap without widening the update-path cost above. The mark's
  // owner is `RETRY_AUXILIARY_OWNER`, never the label: the anchor needs only the
  // `/auxiliary` suffix, never the id before it.
  //
  // The #2902 orphan advice on an ordinary CREATE reads the stamp the other
  // way (#3984): a replayed collision gets its own line saying this create's
  // earlier attempt most likely made the resource, seeing through THIS mark
  // (and only this one) to the collision under it.
  let replayMayCollide = false;
  // go-to-k/cdkd#1710: the previous attempt's error. An attempt whose create
  // call returned before it failed carries `markCreatedBeforeFailure`; a later
  // attempt's error (typically the replay colliding with that resource) has
  // the mark carried onto it, so the error finally thrown still names the
  // resource the deploy engine must journal.
  let previousError: unknown;
  const settle = (error: unknown): unknown =>
    replayMayCollide
      ? markReplayMayCollide(markAuxiliaryFailure(error, RETRY_AUXILIARY_OWNER))
      : error;

  for (let attempt = 0; attempt <= attemptCeiling; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      // go-to-k/cdkd#4945: this attempt's create made a resource OTHER than the
      // one an earlier attempt left behind (marks sharing no member), so every
      // further replay mints one more: a create that takes no name to collide
      // on, which its provider did not declare terminal. A provider that knowingly
      // replaced its leftover (KMS) stamps the error so it is not read as one.
      // Read before `previousError` moves on. The journal keeps one id per
      // failed CREATE: this error's own mark, as before.
      const replayMadeAnother = replayMadeAnotherResource(previousError, error);
      // Kept as the mark's source when this error could not take it (a
      // frozen or primitive throw), so a later attempt's error still can.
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
      // `.detail` IS that ternary minus the throw. `withRetry` wraps
      // `provider.delete`, so this catch is on the destroy path one hop in --
      // the FOURTH out-throw found there, after three passes each called the
      // path complete (go-to-k/cdkd#3348). Byte-identical, so every
      // message-based classifier below reads exactly what it read before.
      const message = describeAwsFailure(error).detail;
      // What the MESSAGE-based classifiers below read, and deliberately not
      // `message` (issue #2302). A wrapper on a thrown path may now WITHHOLD
      // AWS's wording -- it lands in the persisted `deployments/{runId}.jsonl`
      // store and S3's `AccessDenied` names the caller's account, role and
      // session -- so the retry signal has to be read off the `cause` chain the
      // wrapper still carries. Measured: without this, redacting
      // `S3BucketProvider.create`'s wrap turned `not authorized to perform`
      // (retryable, DENSE cadence) and `conflicting conditional operation`
      // (retryable) into non-retryable. `message` stays the LOG text below --
      // this string is the union of what the redaction exists to withhold and
      // must never be printed or thrown.
      const classifyText = retryClassificationText(error);

      // Issue #1778: a cdkd-authored refusal is terminal by DECLARATION, and
      // that has to be decided HERE rather than inside the default classifier.
      // `isRetryableTransientError` consults the marker, but a caller passing
      // its own `isRetryable` REPLACES that function entirely — and the four
      // custom classifiers in the tree (`isRecreateRetryableError` /
      // `isNameCooldownError`, wired by the deploy engine's --replace
      // delete-first fallback and the rollback executor's reverse-replacement)
      // are MESSAGE-only, so they cannot see the marker even in principle.
      // Hoisting the check above the branch fences every caller at once,
      // without widening a single classifier signature.
      if (isMarkedNonRetryable(error)) {
        throw settle(error);
      }
      // Terminal for every classifier, like the marker above: a replay that
      // cannot resume is never retried again. Names no id: a physical id can be
      // secret-derived, and this logger has no mask; the provider's own line
      // names what it left.
      if (replayMadeAnother) {
        try {
          opts.logger?.warn?.(
            safeMsg`${shownId}: not retrying - a retried create made another resource instead of resuming the one an earlier attempt left behind, and only the latest is recorded for ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')}. Find the earlier one and delete it by hand`
          );
        } catch {
          // ignore -- the error below is what matters
        }
        throw settle(error);
      }

      const wordingRetryable =
        (opts.isRetryable
          ? opts.isRetryable(classifyText, error)
          : isRetryableTransientError(error, classifyText)) ||
        (opts.replayAmbiguousSocketError === true && isAmbiguousSocketError(error));
      // go-to-k/cdkd#8803 (recurrence of #8059 and #8534): decided on
      // PROVENANCE, not wording -- the write references a principal this deploy
      // CREATED seconds ago. Reverses #8106's "an informative refusal fails at
      // once" for that case (fresh-principal-provenance.ts: the decision and
      // its trade-off). Never a refusal time does not lift, a collision, or
      // one whose replay could leave a second resource behind.
      const freshPrincipalRefused =
        !wordingRetryable &&
        opts.freshPrincipalCreatedAtMs !== undefined &&
        now() - opts.freshPrincipalCreatedAtMs < FRESH_PRINCIPAL_OPAQUE_WINDOW_MS &&
        !isNeverClearingRoleRefusal(classifyText) &&
        !isNameCollisionError(classifyText) &&
        !hasCreatedBeforeFailure(error) &&
        !isAuxiliaryFailure(error) &&
        !hasReplayMayCollide(error) &&
        // An opaque failure keeps #8106's own, longer schedule below.
        !isOpaqueHandlerFailure(error) &&
        isFreshPrincipalRefusal(error);
      const retryable = wordingRetryable || freshPrincipalRefused;
      const propagation =
        defaultSchedule &&
        (freshPrincipalRefused ||
          isIamPropagationError(classifyText) ||
          isFreshRoleRefusalError(classifyText));
      if (propagation) {
        sawPropagation = true;
      }
      // Issue #2116. Same gate as the propagation class -- a caller that
      // supplied ANY schedule knob picked its cadence deliberately and gets it
      // verbatim, which is what keeps the delete-then-re-create sites' own
      // ~64s budget authoritative at those sites. `propagation` wins the
      // ternary below on the (currently impossible) overlap: the two pattern
      // lists share no substring, and if one is ever added the denser grid is
      // the safer of the two to apply.
      const nameCooldown = defaultSchedule && !propagation && isNameCooldownError(classifyText);
      // go-to-k/cdkd#8106: decided on PROVENANCE, never on the text alone --
      // the opaque sentence is shared by every failure of the handler. Only
      // what no other classifier retries, and no retry starts once the
      // principal is past the window, so a genuinely broken create against a
      // fresh role fails within it.
      const freshPrincipalOpaque =
        !wordingRetryable &&
        opts.freshPrincipalWrittenAtMs !== undefined &&
        freshPrincipalRetries < FRESH_PRINCIPAL_OPAQUE_MAX_RETRIES &&
        now() - opts.freshPrincipalWrittenAtMs < FRESH_PRINCIPAL_OPAQUE_WINDOW_MS &&
        isOpaqueHandlerFailure(error);
      // The opaque cap (6) sits inside the default 8, so the loop's own limit
      // stays the one every other class reads.
      const attemptLimit = sawPropagation ? IAM_PROPAGATION_MAX_RETRIES : maxRetries;
      if ((!retryable && !freshPrincipalOpaque) || attempt >= attemptLimit) {
        // Issue #2018: a propagation sequence that gives up must SAY so, at
        // the default log level. Until this line the exhaustion was entirely
        // silent -- the user saw only the raw AWS sentence ("The role defined
        // for the function cannot be assumed by Lambda."), identical to what a
        // build with no retry at all would print. That is what made the
        // reported failure undiagnosable from the outside: establishing that
        // cdkd had retried at all took reading the source and diffing two
        // releases, and the three candidate explanations (budget too short /
        // budget exhausted / the retry never engaged) are indistinguishable
        // without these two numbers.
        //
        // `warn`, not `debug`: the whole point is that it survives a run with
        // no `--verbose`. The per-attempt lines below stay at debug -- 27 of
        // them is a log flood, while this summary is one line.
        //
        // Gated on having actually retried, so the overwhelmingly common case
        // (a non-propagation error failing fast on attempt 0) prints nothing.
        if (
          propagationRetries > 0 ||
          serverErrorRetries > 0 ||
          nameCooldownRetries > 0 ||
          socketReplayRetries > 0 ||
          freshPrincipalRetries > 0
        ) {
          // Whether the BUDGET ran out is a property of the loop's own exit
          // condition, NOT of the retry count. Keying it on
          // `propagationRetries >= IAM_PROPAGATION_MAX_RETRIES` was wrong in
          // exactly the case the `sawPropagation` latch above exists for: one
          // interleaved throttle classifies non-propagation, so the counter
          // reaches 25 while the sequence still exhausts all 26 attempts, and
          // the summary would report a genuine exhaustion as "something else
          // ended it" -- inverting the branch the reader uses to decide
          // whether the budget needs widening. For THIS latch a false positive
          // was never possible, because `sawPropagation` never clears once set
          // and `attempt >= attemptLimit` is the loop's own exit condition.
          //
          // That reasoning is specific to the latch's shape and does NOT carry
          // to a per-class counter, which issue #2116 proved by breaking it:
          // the name-cooldown suffix below first shipped keyed on
          // `attempt >= attemptLimit` alone, and a sequence that spent ONE
          // cooldown retry inside an otherwise-mixed 8-retry run duly reported
          // "1 name-cooldown retry over 10.00s ... (the full name-cooldown
          // budget)" -- the exact inversion this guard exists to prevent,
          // arriving through the OTHER direction. A per-class claim needs a
          // per-class conjunct; see `nameCooldownBudgetExhausted` below.
          const budgetExhausted = sawPropagation && attempt >= attemptLimit;
          // The name-cooldown twin, and it needs BOTH conjuncts where the
          // propagation one needs a latch:
          //
          //  - `nameCooldownRetries >= maxRetries` says the class actually
          //    spent all of ITS retries, i.e. the whole 64s grid. Without it,
          //    any cooldown retry at all inside a sequence that later exhausts
          //    on some other class claims the full budget.
          //  - `attempt >= attemptLimit` says the LOOP exhausted rather than
          //    ending early on a non-retryable error, same as above.
          //
          // Deliberately conservative in one corner: 8 cooldown retries
          // followed by a terminal error while an IAM-propagation latch has
          // raised `attemptLimit` to 26 spends the entire 64s grid and still
          // prints no suffix. A false NEGATIVE there costs a reader one
          // inference; the false POSITIVE it avoids would send them widening a
          // budget that was never exhausted.
          const nameCooldownBudgetExhausted =
            nameCooldownRetries >= maxRetries && attempt >= attemptLimit;
          // The seconds figure counts PROPAGATION backoff only, so a mixed
          // sequence's throttle waits are deliberately excluded -- the number
          // exists to be compared against the 47.75s propagation budget, and
          // folding in an 8s throttle step would make that comparison
          // meaningless. Saying "of propagation backoff" rather than a bare
          // "over Ns" is what keeps it from reading as total elapsed time.
          //
          // Issue #2026: the two fields the classifier actually decides on.
          // The message alone is not always enough to say WHY a sequence
          // ended, because the message is the field that can degenerate: the
          // failure this came from ended on `UnknownError`, the placeholder
          // the AWS SDK substitutes for a response carrying no message text,
          // and at that point the `name` and `$metadata.httpStatusCode` were
          // the only evidence left -- neither of which reached any log. This
          // suffix is reporting only; nothing reads it back.
          //
          // A THUNK, not a string: `formatRetryClassificationSignals` reads
          // `$metadata.requestId`, and nothing on this path has read that field
          // before, so a hostile or exotic getter throws HERE -- outside the
          // try/catch below, replacing the very error the summary exists to
          // explain. Deferring the whole computation into the guarded call is
          // what makes the guard cover it.
          // Built from parts so a sequence that spent BOTH kinds of retry
          // reports both. With only propagation retries the rendering is
          // byte-identical to what issue #2018 shipped.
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
            // Issue #2116: without this the class is exactly the silence issue
            // #2018 removed for propagation -- an exhausted 64s wait rethrows
            // the raw AWS sentence, indistinguishable from having no retry for
            // it at all, which is the one question a reader of this failure
            // needs answered (is the budget too short, or did it never
            // engage?).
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
          const summary = (): string =>
            `${shownId}: gave up after ${spent.join(' and ')} - ${message}` +
            formatRetryClassificationSignals(error);
          // Best-effort: this is a diagnostic about an error we are ABOUT to
          // rethrow, so a throwing logger must not replace it. Losing the
          // summary degrades to the pre-fix behavior; losing the error loses
          // the diagnosis entirely. Mirrors the try/catch `deploy-engine.ts`
          // puts around its own best-effort side effects.
          try {
            opts.logger?.warn?.(summary());
          } catch {
            // ignore -- the original error below is what matters
          }
        }
        throw settle(error);
      }

      // go-to-k/cdkd#8836: the per-resource deadline (`--resource-timeout`)
      // has already reported this operation as timed out and moved on, so a
      // NEW attempt would mutate AWS behind a run that decided its outcome --
      // and keep the command alive for the rest of this budget. The attempt in
      // flight when it fired is the accepted residual (`resource-deadline.ts`);
      // starting another is not. No-op outside a deadline.
      const pastDeadline = (): boolean =>
        opts.stopAtResourceDeadline === true && enclosingDeadlineExpired();
      if (pastDeadline()) {
        opts.logger?.debug(safeMsg`  ${shownId}: not retrying - its --resource-timeout has passed`);
        throw settle(error);
      }

      const delay = propagation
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
      // Issue #2018: the cumulative figure is what makes a single line
      // answerable on its own ("how far into the 47.75s budget was this?").
      // Reading it off the attempt number instead requires the reader to know
      // and re-sum the schedule, which is the inference this issue asked to
      // replace with a measurement.
      //
      // The line is printed BEFORE the wait it announces, so any figure on it
      // is either behind by one delay or includes the pending one. It includes
      // it -- "through this attempt" says so -- because a reader comparing
      // against the 47.75s cap wants the total this attempt reaches, and a
      // trailing "slept so far" would have claimed 0.25s slept while nothing
      // had been slept yet.
      const backoffThroughThisAttemptMs = propagation
        ? propagationSleptMs + delay
        : propagationSleptMs;
      // go-to-k/cdkd#5242: inert unless CDKD_PHASE_TIMINGS=1. The error's class
      // only, never its message (it can quote a value).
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

      // Interruptible sleep: check for SIGINT every second during delay.
      for (let waited = 0; waited < delay; waited += 1000) {
        if (opts.isInterrupted?.()) {
          // go-to-k/cdkd#4757: the interrupt replaces this attempt's error, so
          // it carries that error's created-before-failure mark, or the deploy
          // engine journals the resource the attempt made with no id.
          throw carryCreatedBeforeFailure(
            previousError,
            opts.onInterrupted ? opts.onInterrupted() : new Error('Interrupted')
          );
        }
        // go-to-k/cdkd#8836: the deadline can pass during the backoff too.
        if (pastDeadline()) throw settle(error);
        await sleep(Math.min(1000, delay - waited));
      }
      if (pastDeadline()) throw settle(error);

      // Advanced only after the wait COMPLETED, so an interrupt mid-sleep
      // cannot inflate the summary with a wait that never happened.
      if (propagation) {
        propagationRetries++;
        propagationSleptMs = backoffThroughThisAttemptMs;
      } else if (nameCooldown) {
        nameCooldownRetries++;
        nameCooldownSleptMs += delay;
      } else if (freshPrincipalOpaque) {
        freshPrincipalRetries++;
        freshPrincipalSleptMs += delay;
      } else if (opts.isRetryable === undefined && isTransientServerError(error)) {
        // `opts.isRetryable === undefined` is load-bearing, not symmetry with
        // `defaultSchedule`. A caller with its OWN classifier is not using the
        // arm this issue added, and counting there had two consequences:
        //
        //  - It printed a give-up summary where nothing was printed before.
        //    `RETRYABLE_HTTP_STATUS_CODES` already contains 503, so the seven
        //    throttle-only sites retry a 503 today; those are graceful-
        //    degradation paths that swallow the failure and fall back
        //    (`create-only-properties.ts`, `write-only-properties.ts`,
        //    `export.ts`), so a new default-level `warn` there is pure noise --
        //    and it would have mislabelled an 8-retry cooldown sequence that
        //    saw one 503 as "gave up after 1 transient server-error retry".
        //  - It read `$metadata` on a path where nothing had read it yet. The
        //    message-only classifiers (`isNameCooldownError` /
        //    `isRecreateRetryableError`) never touch the field, so a throwing
        //    getter escaped here mid-loop and replaced the original error --
        //    exactly the hazard the thunk below exists to prevent.
        //
        // The DELETE-shaped callers still count: they pass `maxRetries` /
        // `initialDelayMs` but no classifier, so the default one ran and this
        // arm is the class it just classified.
        serverErrorRetries++;
      } else if (opts.replayAmbiguousSocketError === true && isAmbiguousSocketError(error)) {
        socketReplayRetries++;
      }
    }
  }

  throw lastError;
}

/**
 * The class a retried error is reported under (go-to-k/cdkd#5242): its `name`,
 * and a Cloud Control handler's error code beside it, each only when it is a
 * plain identifier.
 */
function retryErrorClass(error: unknown): string {
  const ident = (value: unknown): string | undefined =>
    typeof value === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(value) ? value : undefined;
  const name = ident((error as { name?: unknown } | null)?.name) ?? 'Error';
  const code = ident((error as { ccErrorCode?: unknown } | null)?.ccErrorCode);
  // A provider wraps the AWS error as `cause`; the innermost named link is
  // the class that was retried. Bounded, and a cycle stops it.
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
 * Retry a resource-policy write a provider makes AFTER its main create call
 * (issue #7428) while AWS refuses a principal IAM has not propagated yet.
 *
 * Only that refusal ({@link isResourcePolicyPrincipalError}) is retried, on the
 * dense IAM-propagation grid, so an access denial still fails on the first
 * attempt. When the grid runs out the refusal is reported with a `warn` and
 * rethrown marked non-retryable: the engine's own retry matches the same
 * wording, and replaying the whole create() would collide with the resource
 * this attempt made, hiding the refusal behind an "already exists".
 */
export async function withResourcePolicyPrincipalRetry<T>(
  op: () => Promise<T>,
  logicalId: string,
  opts: Pick<WithRetryOptions, 'logger' | 'isInterrupted' | 'onInterrupted' | 'sleep'>
): Promise<T> {
  try {
    return await withRetry(op, logicalId, {
      ...opts,
      // go-to-k/cdkd#8837: a provider's own retry; no new write past its deadline.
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
