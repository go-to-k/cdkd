/**
 * The index-busy `DeleteTable` rule that `AWS::DynamoDB::Table` and
 * `AWS::DynamoDB::GlobalTable` both need, in ONE spelling.
 *
 * AWS refuses a `DeleteTable` while any of the table's global secondary
 * indexes is mid-transition:
 *
 *   Attempt to change a resource which is still in use: Cannot delete table
 *   while indexes are being created, updated, or deleted.
 *
 * The condition is TRANSIENT and self-resolving — a real
 * `dynamodb-globaltable` destroy (us-east-1, 2026-08-13) lost one table to it
 * and the very next `cdkd destroy` succeeded with no other change — and
 * application auto-scaling can start an index capacity change at any moment,
 * so any table with an autoscaled GSI can hit it. Surfacing it as a hard
 * `PartialFailureError` with state preserved makes the user re-run a destroy
 * for something that clears itself in seconds.
 *
 * **Provenance, stated precisely.** The rule shipped for
 * `AWS::DynamoDB::GlobalTable` first (issue #1830, PR #1930), provider-locally
 * — deliberately, since `src/deployment/retryable-errors.ts` was owned by
 * another lane at the time. Issue #1931 is the sibling `AWS::DynamoDB::Table`
 * gap that PR left: its `delete()` had no retry at all. Rather than write the
 * classifier, the budget and the warning a second time, they were LIFTED here
 * and both providers now read them.
 *
 * What did NOT change for `GlobalTable` is its AWS-FACING behaviour: the call
 * order, the budgets, the #1521 pre-delete gate and the replica teardown are
 * identical. Two LOG LINES did change, deliberately, and the claim is scoped
 * rather than blanket because a blanket one is falsifiable by the diff: the
 * unclassified-error arm now names the error CLASS at warn and keeps AWS's raw
 * text at debug (it leaked an account id and an assumed-role ARN at default
 * verbosity), and {@link indexBusyRetryWarning} was reworded so its own
 * arithmetic reads consistently. That provider's suite was updated to match.
 *
 * Living here rather than in either provider is the point: the classifier is a
 * single regex whose PRECISION is the whole safety argument (see
 * {@link INDEX_BUSY_DELETE_MESSAGE}), and the retry budget only makes sense
 * read together with the re-arm poll it multiplies. Two files spelling either
 * independently is two chances for a later "fix" to move one of them while the
 * sibling type silently keeps the old answer. Same class as
 * `dynamodb-warm-throughput.ts`, and the same reason.
 *
 * Deliberately NOT here: what only one provider has. `GlobalTable` keeps its
 * pre-delete #1521 gate (a 15-minute settle wait ahead of the retry loop, sized
 * for a wait that runs once) and its replica / auto-scaling teardown; the
 * `Table` provider has neither. What IS shared is everything a second
 * implementation would otherwise re-derive: the predicate, the classifier, the
 * two budgets, the proceed note, the warning text and the retry loop itself.
 *
 * The settle wait reads vector indexes as well as GSIs (go-to-k/cdkd#5574;
 * see {@link hasTransitionalTableIndex}); the classifier is unchanged.
 *
 * Issues: #1830 / #1521 (GlobalTable, PR #1930), #1931 (Table), #5574.
 */

import {
  type DescribeTableCommandOutput,
  ResourceNotFoundException,
} from '@aws-sdk/client-dynamodb';
import { withRetry } from '../deployment/retry.js';
import {
  describeAwsFailure,
  verbosePointerSentence,
  verbosePointerTail,
} from '../utils/aws-failure-text.js';
import { sendAfterTableTags } from './dynamodb-tag-conflict.js';
import { startInterruptWatch } from './interrupt-watch.js';
import { RecordedIdentityError } from './recorded-identity.js';
import type { ProtectionFlipRecord } from './providers/dynamodb-delete-budget.js';
import {
  deadlineRetrySleep,
  deadlineSleep,
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../deployment/resource-deadline.js';
import { markNonRetryable, isThrottlingError } from '../deployment/retryable-errors.js';
import type { Logger } from '../types/config.js';
import { safeMsg } from '../utils/display-safe.js';

/**
 * `logger` with every message routed through `maskSecrets` (go-to-k/cdkd#2319).
 *
 * The delete path hands the loops below a full {@link Logger}, and
 * `withRetry`'s per-attempt debug line quotes AWS's raw message, which echoes
 * the table name: a RESOLVED template value, so a secret when the name is
 * secret-derived. `name` is masked as a VALUE first, so one below the masker's
 * substring floor is caught too, then the whole line; a string argument is
 * masked the same way. Identity when `maskSecrets` is absent.
 */
export function maskedLogger(
  logger: Logger,
  maskSecrets: ((text: string) => string) | undefined,
  name?: string
): Logger {
  if (maskSecrets === undefined) return logger;
  const maskedName = name === undefined || name === '' ? name : maskSecrets(name);
  const mask = (text: string): string =>
    maskSecrets(
      name === undefined || name === '' || maskedName === name
        ? text
        : text.split(name).join(maskedName)
    );
  const args = (rest: unknown[]): unknown[] =>
    rest.map((arg) => (typeof arg === 'string' ? mask(arg) : arg));
  return {
    debug: (message, ...rest) => logger.debug(mask(message), ...args(rest)),
    info: (message, ...rest) => logger.info(mask(message), ...args(rest)),
    warn: (message, ...rest) => logger.warn(mask(message), ...args(rest)),
    error: (message, ...rest) => logger.error(mask(message), ...args(rest)),
  };
}

/**
 * The GSI states during which AWS refuses another `UpdateTable` or a
 * `DeleteTable` on the table (issue #1521) — a table is ACTIVE while one of
 * its indexes is still transitioning, which is what made the serialized
 * update sequence race and what left a table ORPHANED when the follow-up
 * destroy hit the same rule.
 *
 * `DELETING` is included because a dropped index keeps reporting until it is
 * actually gone. The test is on the TRANSITIONAL values rather than on
 * `!== 'ACTIVE'`: an absent or unrecognized status must not park the caller
 * for its whole cap on a table that is fine.
 */
export const INDEX_TRANSITIONAL_STATUSES = new Set(['CREATING', 'UPDATING', 'DELETING']);

export function hasTransitionalIndex(
  indexes: ReadonlyArray<{ readonly IndexStatus?: string | undefined }> | undefined
): boolean {
  return (indexes ?? []).some((gsi) => INDEX_TRANSITIONAL_STATUSES.has(gsi.IndexStatus ?? ''));
}

/**
 * Whether ANY index on a `DescribeTable` snapshot is mid-transition: a GSI, or
 * a vector index (go-to-k/cdkd#5574). AWS's refusal says "indexes", not "global
 * secondary indexes", and `VectorIndexes[].IndexStatus` reports `CREATING` /
 * `DELETING` the way a GSI does, so a settle wait that read only
 * `GlobalSecondaryIndexes` returned at once on a table whose vector index was
 * still building, and every retry then spent only its backoff.
 *
 * Whether AWS refuses `DeleteTable` during a vector-index transition at all is
 * UNMEASURED; the SDK model's `DeleteTable` text names neither index kind
 * (the GSI refusal itself is known only from a live run, #1830). Reading both
 * lists is safe either way: the wait runs only AFTER a refusal the classifier
 * matched, so when AWS does not refuse, nothing here changes.
 */
export function hasTransitionalTableIndex(
  table:
    | {
        readonly GlobalSecondaryIndexes?:
          | ReadonlyArray<{ readonly IndexStatus?: string | undefined }>
          | undefined;
        readonly VectorIndexes?:
          | ReadonlyArray<{ readonly IndexStatus?: string | undefined }>
          | undefined;
      }
    | undefined
): boolean {
  return (
    hasTransitionalIndex(table?.GlobalSecondaryIndexes) ||
    hasTransitionalIndex(table?.VectorIndexes)
  );
}

/**
 * How cdkd's own index-busy lines name the busy index. Either DynamoDB type can
 * hold vector indexes (go-to-k/cdkd#2762). `AWS::DynamoDB::Table` passes the
 * longer noun; `AWS::DynamoDB::GlobalTable` passes it only for a table that has
 * one, so the default keeps every other table's text as it was.
 */
export const GSI_INDEX_NOUN = 'a global secondary index';
export const TABLE_INDEX_NOUN = 'a global secondary index or vector index';

/**
 * AWS's refusal when `DeleteTable` lands while one of the table's GSIs is
 * mid-transition (issue #1830). Observed verbatim on a real destroy:
 *
 *   Attempt to change a resource which is still in use: Cannot delete table
 *   while indexes are being created, updated, or deleted.
 *
 * Matched on the leading clause rather than on the whole sentence: the
 * trailing status list is AWS wording that can gain a state without changing
 * what the message MEANS, and the leading clause is already specific enough
 * that nothing else in the DynamoDB surface produces it. Case-insensitive
 * because the text arrives inside a wrapper prefix whose casing is not ours.
 *
 * Deliberately NOT keyed on the exception NAME: AWS reports this as a plain
 * `ResourceInUseException`, which is the same name it uses for genuinely
 * terminal conflicts (deleting a table that is `CREATING`, creating one that
 * already exists). Retrying on the name would spend the WHOLE budget on them —
 * a full settle poll plus a backoff step per attempt, i.e. minutes — before
 * failing identically.
 */
export const INDEX_BUSY_DELETE_MESSAGE = /cannot delete table while indexes are being/i;

export function isIndexBusyDeleteError(message: string): boolean {
  return INDEX_BUSY_DELETE_MESSAGE.test(message);
}

/**
 * What a DynamoDB delete wrap that withheld AWS's text (go-to-k/cdkd#2319)
 * restates of it: that an index was still busy (`indexNoun` names which kinds
 * the caller's type can have, {@link GSI_INDEX_NOUN} by default). Once the
 * index-busy retry gives up, AWS's refusal is the one thing that tells the
 * operator what to do, and a wrap reduced to `ResourceInUseException` (a class
 * shared with terminal conflicts) would drop it. Worded in cdkd's own words on
 * purpose: the `dynamodb-gsi-update` integ greps the destroy log for AWS's
 * sentence to prove AWS really refused, and a copy here would satisfy it.
 * Returns a leading space plus the sentence, or `''`. Both DynamoDB
 * providers' wraps read it, beside the classifier it reuses.
 */
export function relayedIndexBusyDelete(
  withheldText: string,
  indexNoun: string = GSI_INDEX_NOUN
): string {
  return isIndexBusyDeleteError(withheldText)
    ? ` AWS reports that ${indexNoun} is still being created, updated or ` +
        'deleted; re-running the destroy succeeds once the index is ACTIVE.'
    : '';
}

/**
 * Retry budget for the index-busy `DeleteTable` refusal, PER CALLING TYPE
 * (issues #1830 / #1950). {@link GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES} is
 * the sibling; both are documented HERE so the derivation is read once.
 *
 * **What is being sized.** The count MULTIPLIES the per-attempt re-arm poll, so
 * the arithmetic belongs to the LOOP rather than to either constant, and every
 * term is a constant elsewhere in the tree:
 *
 * ```
 *   re-arm     DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS (60) polls x ~1.2s = ~72s.
 *              ~1.2s is INDEX_SETTLE_POLL_INTERVAL_MS of sleep plus a
 *              DescribeTable round trip, MEASURED: the live log's per-attempt
 *              gaps were 73 / 74 / 77 / 80 / 80 / 80s, which is this plus the
 *              backoff below.
 *   backoff    withRetry's 1, 2, 4, 8, 8 ... capped at 8s (retry.ts) =
 *              8N - 17 seconds for N retries.
 *   loop(N)    N x 72 + (8N - 17) = 80N - 17 seconds.
 *   deadline   DEFAULT_RESOURCE_TIMEOUT_MS = 30 min, applied by
 *              `destroy-runner.ts` AROUND the whole delete — so what has to fit
 *              is the loop PLUS whatever that provider's delete() does first.
 * ```
 *
 * The deadline is per RESOURCE, not per stack, and `destroy-runner.ts` deletes
 * a level's resources concurrently, so a second table does not shorten the
 * first one's budget.
 *
 * **Why the two types get different answers.** What precedes the loop inside
 * the same deadline is not the same:
 *
 * ```
 *   Table        <= TABLE_ACTIVE_WAIT_ATTEMPTS (60) polls waiting for ACTIVE
 *                after the `--remove-protection` UpdateTable = ~72s. Nothing
 *                else — this provider has no pre-delete gate.
 *   GlobalTable  the #1521 pre-delete settle gate, 900 polls = ~18 min, plus
 *                `waitForReplicaGone` at REPLICA_GONE_WAIT_ATTEMPTS (600)
 *                polls (~12 min) per NON-LOCAL replica.
 * ```
 *
 * So the SAME loop leaves ~28.8 min of the deadline free on one type and ~12
 * min on the other, and one budget cannot be right for both.
 *
 * `GlobalTable` also has a term AFTER the loop — `waitForTableGone` at
 * TABLE_GONE_WAIT_ATTEMPTS (600) polls, ~12 min — which the exhaustion case
 * does NOT pay, because the loop THROWS when the budget runs out and the wait
 * never runs. It lands on the late-SUCCESS case instead; see
 * {@link GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES}.
 * Since go-to-k/cdkd#5514 `Table` has one too (the shared
 * `delete-gone-wait.ts`, ~12 min), clamped to what the delete budget has left
 * and warning rather than throwing, so it cannot push the path past it.
 *
 * **Table: 14, raised from `withRetry`'s default of 8 by issue #1950.** A live
 * `dynamodb-gsi-update` destroy (us-east-1, 2026-08-18) measured a FIVE-item
 * table's GSI create consuming 7 of the 8 retries. Five items is about as small
 * as a backfill gets, so those ~8 minutes are AWS's roughly FIXED index-create
 * latency rather than a data-proportional cost: the old budget cleared the
 * FLOOR of the condition it absorbs with one retry to spare. loop(8) is 623s
 * (~10.4 min) — the "~8.8 min" this file used to quote was the same product at
 * an IDEALIZED 1.0s per poll, which the live run disproved. loop(14) is 1103s
 * (~18.4 min), or 1175s (~19.6 min) including the ACTIVE wait: two thirds of
 * the deadline, leaving ~10.4 min. 16, the "just double it" answer, does NOT
 * survive the same arithmetic — 1335s measured, and 1641s (~27.4 min) if a poll
 * costs 1.5s rather than the measured ~1.2s — and 15 is already past the
 * two-thirds fence. So 14 is the LARGEST value the deadline permits with real
 * margin, and what it buys is ~2.3x the measured floor, NOT coverage of an
 * arbitrary backfill, which is data-proportional and cannot be bounded by any
 * fixed budget. Past the budget the outcome is unchanged and still actionable:
 * AWS's own sentence, and a re-run that succeeds once the index is ACTIVE.
 *
 * Margin rather than "just under the deadline" because `withResourceDeadline`
 * (`src/deployment/resource-deadline.ts`) does NOT cancel: when it fires it
 * rejects while this loop keeps issuing `DeleteTable` in the background, so an
 * overshoot is not merely a worse error message.
 *
 * Raising the RE-ARM bound instead was the other lever, and was rejected: that
 * poll returns on the first `DescribeTable` reporting the indexes settled, so a
 * longer one buys the same wall clock without a single fresh `DeleteTable`
 * probe — and the probe is the part that tests AWS's ACTUAL refusal predicate
 * rather than cdkd's GSI-status proxy for it.
 */
export const TABLE_DELETE_INDEX_BUSY_MAX_RETRIES = 14;

/**
 * The same budget for `AWS::DynamoDB::GlobalTable` — deliberately LEFT at
 * `withRetry`'s default of 8, i.e. exactly what that type has shipped since
 * issue #1830. See {@link TABLE_DELETE_INDEX_BUSY_MAX_RETRIES} for the shared
 * derivation; this note is only about why the #1950 raise stops here.
 *
 * **The single-region shape is what refuses it.** A `TableV2` with no non-local
 * replica whose index is transitioning pays the #1521 gate and then the loop.
 * When the budget RUNS OUT — the case a budget is sized for — that is the whole
 * of it, because the loop throws and `waitForTableGone` below never runs:
 *
 * ```
 *   at 8    900 polls x ~1.2s (~18 min) + loop(8)  623s  = ~28.4 min  fits
 *   at 14   900 polls x ~1.2s (~18 min) + loop(14) 1103s = ~36.4 min  OVER
 * ```
 *
 * That is a crossing the raise would CREATE, not one it inherits, and on a
 * common shape: the user-visible result is a generic `ResourceTimeoutError`
 * that never mentions indexes — precisely the outcome the bounded re-arm exists
 * to prevent. Even 9 (~29.7 min) leaves under a minute, which the terms this
 * model omits (the `DeleteTable` calls themselves) can eat on their own.
 *
 * **What that table does NOT cover, stated rather than implied**: the case
 * where the loop SUCCEEDS on a late attempt. Then `waitForTableGone`'s 600
 * polls (~12 min) DO run, and the same single-region shape reaches ~40.4 min in
 * RAW cap terms — over the deadline, so it was never something 8 could fix. It
 * is the same overshoot the replicated shape has, and it WAS issue #1955's. The
 * two cases are exclusive: an exhausted budget ends in a throw, a late success
 * ends in the gone-wait, and no run pays both. The budget below is sized
 * against the first, which is the only one it controls.
 *
 * Since #1955 the second case is bounded by a mechanism OUTSIDE this constant:
 * every wait on the delete path draws polls from ONE shared elapsed budget
 * (`providers/dynamodb-delete-budget.ts`), so the raw caps still sum past the
 * deadline while the PATH cannot spend them. That is what makes the derivation
 * here about how the allowance is SPENT rather than about staying inside the
 * deadline; the unit suite fences both statements.
 *
 * It also honors what issue #1950 asked for: moving a shipped type's
 * wall-clock destroy behaviour is its own change with its own review and its
 * own real-AWS run, not something a sibling type's calibration carries along.
 *
 * The REPLICATED shape stays where it already was in RAW cap terms — gate + 600
 * polls (~12 min) per non-local replica + loop(8), plus the gone-wait on a late
 * success, is ~40 min or more. That pre-existing overshoot was issue #1955, and
 * the shared delete budget is what now stops the path spending it.
 */
export const GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES = 8;

/**
 * `DescribeTable` polls (~1s apart) the index-busy `DeleteTable` retry spends
 * re-arming BEFORE each retry (issue #1830) — it returns on the first one that
 * reports every index settled.
 *
 * Bounded well under the 15-minute default `GlobalTable`'s pre-delete #1521
 * gate uses, because THAT default is sized for a wait that runs once while
 * this one runs per retry: the caller's wall clock is
 * `its retry budget x this x ~1.2s per poll + withRetry's backoff`, and `destroy-runner.ts` runs the delete under a per-resource
 * deadline (30 min by default; since issue #1955 both DynamoDB providers
 * self-report that same 30 min through `getMinResourceTimeoutMs`, so a lowered
 * `--resource-timeout` cannot shrink it below what the shared delete budget in
 * `providers/dynamodb-delete-budget.ts` assumes). At 900 polls the product would be
 * ~4.2h, so a genuinely stuck index would produce a 30-minute wait ending in a
 * generic `ResourceTimeoutError` that never mentions indexes. At 60 the LOOP's
 * worst case is ~18.4 min on `AWS::DynamoDB::Table` and ~10.4 min on
 * `AWS::DynamoDB::GlobalTable` — see {@link TABLE_DELETE_INDEX_BUSY_MAX_RETRIES}
 * for every term of that product and for why the two budgets differ — and the
 * user gets AWS's own actionable sentence instead.
 *
 * **What that deadline actually wraps**, since the arithmetic depends on it:
 * NOT one `delete()` but `destroy-runner.ts`'s whole outer retry loop, which
 * calls `delete()` up to 4 times (`maxAttempts = 3`) inside the one deadline.
 * Four times ~18.4 min would blow straight through 30 min. It does not, and the
 * reason is load-bearing rather than incidental: that outer loop only retries
 * when `isRetryableTransientError` says so, and this refusal matches no entry
 * in `RETRYABLE_ERROR_MESSAGE_PATTERNS` (verified against the real classifier —
 * both AWS's raw sentence and the `Failed to delete DynamoDB table ...` wrap
 * return false), so the outer loop runs `delete()` exactly ONCE for it and the
 * budget below is not re-multiplied. Adding this message to those patterns
 * would silently make the worst case ~74 min on `AWS::DynamoDB::Table` — well
 * over the deadline.
 *
 * The FIRST attempt is unaffected — it does not re-arm at all.
 */
export const DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS = 60;

/**
 * The re-arm's bound while the busy index is a VECTOR index
 * (go-to-k/cdkd#5574), for the callers that pass `shortCapUnlessVectorBusy`.
 *
 * MEASURED (`dynamodb-gsi-update` Phase V3b, us-east-1, 2026-10-30): AWS refused
 * `DeleteTable` with the same `Cannot delete table while indexes are being
 * created, updated, or deleted.` sentence while a 3-dimension vector index on
 * a near-empty table was `CREATING`, and the build took ~8.5 min (first refusal
 * 14:45:56, accepted 14:54:19). At the 60-poll re-arm that was five timed-out
 * waits, each followed by a blind `DeleteTable`, with the retry budget rather
 * than the wait carrying it.
 *
 * 900 polls (~18 min at ~1.2s a poll) covers that build about twice over in ONE
 * wait. It is a cap, not the bound: the delete path's shared allowance
 * (`providers/dynamodb-delete-budget.ts`, 26 min) grants only what still fits,
 * re-checked every poll, so the per-resource deadline's margin holds whatever
 * this says.
 */
export const VECTOR_INDEX_BUSY_REARM_MAX_ATTEMPTS = 900;

/**
 * Sleep between two `DescribeTable` polls of {@link waitForIndexesSettled}.
 *
 * Named rather than inlined because it is the unit every poll budget on the
 * DynamoDB DELETE path is denominated in — a poll count only becomes a wall
 * clock through this, and the deadline arguments at
 * {@link TABLE_DELETE_INDEX_BUSY_MAX_RETRIES} multiply it. Each of those counts
 * READS it, which is what makes the claim checkable rather than a convention:
 * this module's 60-poll re-arm; `GlobalTable`'s 900-poll #1521 pre-delete gate
 * (and the same 900-poll default its auto-scaling caller takes, since both go
 * through `waitForIndexesActive` -> {@link waitForIndexesSettled});
 * `GlobalTable`'s `waitForReplicaGone` and `waitForTableGone` at 600 polls
 * each; and the `Table` provider's 60-poll `waitForTableActiveAfterUpdate`.
 *
 * Deliberately NOT claimed for the whole file: `waitForReplicaActive` keeps its
 * own `1000`, and is left alone because it runs on the CREATE / UPDATE path,
 * which no arithmetic here prices.
 *
 * It is a FLOOR on the per-poll cost, never the whole of it — each poll also
 * pays a `DescribeTable` round trip, which is why the live run's 60-poll
 * re-arm took ~72s and not 60s, and why the arithmetic above prices a poll at
 * ~1.2s.
 */
export const INDEX_SETTLE_POLL_INTERVAL_MS = 1_000;

/**
 * What proceeding costs when a DELETE-path index-settle wait ends WITHOUT
 * confirming — passed as {@link waitForIndexesSettled}'s `proceedNote` by every
 * delete-path caller (`GlobalTable`'s #1521 pre-delete gate, and the #1830 /
 * #1931 retry re-arm on both providers).
 *
 * The note is caller-supplied because the consequence genuinely differs: the
 * delete path has a backstop — `DeleteTable` follows immediately and AWS
 * refuses it again if the index is still transitioning — while
 * `GlobalTable`'s auto-scaling caller has none (`reconcileAutoScalingTargets`
 * skips an index that is not ready and nothing downstream notices). One
 * sentence per caller, so neither claims the other's safety net.
 */
export const DELETE_INDEX_WAIT_PROCEED_NOTE = `the DeleteTable goes ahead anyway and AWS's own refusal stays the backstop.`;

/**
 * Poll `DescribeTable` until no GSI or vector index is transitioning, bounded by
 * `maxAttempts` (~1s apart).
 *
 * **Best-effort by design**: on timeout it warns and returns rather than
 * throwing. Index backfill on a large table can take a long time, and a throw
 * here would fail a caller whose actual resources are all correct — on the
 * delete path it would STRAND the resource, which is the failure this whole
 * module exists to remove.
 *
 * `maxAttempts` and `proceedNote` are required rather than defaulted: the two
 * callers differ on both (a wait that runs ONCE versus one that runs per retry
 * and multiplies; a caller with a backstop versus one without), and a default
 * would silently give one caller the other's answer.
 */
export async function waitForIndexesSettled(opts: {
  tableName: string;
  logicalId: string;
  logger: Logger;
  describeTable: () => Promise<DescribeTableCommandOutput>;
  maxAttempts: number;
  proceedNote: string;
  /**
   * The caller's shared delete allowance, as a poll-granting object (issue
   * #1955). Absent means this wait is bounded by `maxAttempts` alone, which is
   * what every CREATE / UPDATE caller wants.
   *
   * Structural rather than an import of the provider-side `DeleteWait`: that
   * type lives in `providers/dynamodb-delete-budget.ts`, which reads
   * {@link INDEX_SETTLE_POLL_INTERVAL_MS} from HERE, and importing it back
   * would close a module cycle for no gain.
   *
   * It does two things `maxAttempts` cannot. It re-checks the allowance on
   * every iteration, so a poll that costs more than the ~1.2s the grant assumed
   * cannot run this wait past the allowance — the grant is a PREDICTION and
   * only the in-loop check is a bound. And it owns the give-up wording, so an
   * exit caused by cdkd's clock cannot read as AWS failing to settle: at the
   * one-poll floor the bare message says `did not all reach ACTIVE within 1
   * DescribeTable poll` after cdkd had been deleting for twenty-six minutes.
   */
  budgetWait?: {
    nextPoll(): boolean;
    readonly pollsRun: number;
    note(shownCap?: number): string;
  };
  /**
   * go-to-k/cdkd#5574: when set, `maxAttempts` / `budgetWait` are the LONG
   * bound ({@link VECTOR_INDEX_BUSY_REARM_MAX_ATTEMPTS}), which only a building
   * VECTOR index may use: past this many polls the wait stops unless the last
   * `DescribeTable` showed a vector index transitioning and no GSI. A GSI keeps
   * the short re-arm, and with it the fresh `DeleteTable` probe per retry that
   * {@link TABLE_DELETE_INDEX_BUSY_MAX_RETRIES} argues for.
   */
  shortCapUnlessVectorBusy?: number;
}): Promise<void> {
  const { tableName, logicalId, logger, describeTable, maxAttempts, proceedNote } = opts;
  const budgetWait = opts.budgetWait;
  const shortCap = opts.shortCapUnlessVectorBusy;
  let vectorOnlyBusy = false;
  let stoppedAtShortCap = false;
  let announced = false;
  // The cap THIS wait is actually under, for the lines that quote one: the
  // short cap unless a vector index alone is building (go-to-k/cdkd#5574).
  const effectiveCap = (): number =>
    shortCap !== undefined && !vectorOnlyBusy ? Math.min(shortCap, maxAttempts) : maxAttempts;
  // Interruptible (issue #1952). This one wait serves BOTH delete-path callers
  // — `GlobalTable`'s #1521 pre-delete gate and the #1830 / #1931 retry re-arm
  // on both DynamoDB types — so threading it here is what makes them all
  // consult the signal without a call-site change; the auto-scaling caller gets
  // it too. It STOPS WAITING rather than throwing, which is the contract every
  // other give-up arm below already keeps ("give up the WAIT, never the
  // operation"): the delete path's backstop is AWS refusing the `DeleteTable`
  // again, and the retry loop's own `withRetry` then aborts in its backoff.
  const watch = startInterruptWatch(`index settle wait on ${tableName}`);
  let attempt = 0;
  try {
    for (;;) {
      // Checked BEFORE `nextPoll()`, which counts the poll it grants.
      if (shortCap !== undefined && attempt >= shortCap && !vectorOnlyBusy) {
        stoppedAtShortCap = true;
        break;
      }
      if (!(budgetWait ? budgetWait.nextPoll() : attempt < maxAttempts)) break;
      attempt += 1;
      if (watch.isInterrupted()) {
        logger.debug(
          `Interrupted while waiting for indexes on ${tableName} (${logicalId}) after ` +
            `${attempt - 1} DescribeTable polls; ${proceedNote}`
        );
        return;
      }
      try {
        const response = await describeTable();
        // Block on the TRANSITIONAL statuses, not on "!== ACTIVE": an absent
        // or unrecognized `IndexStatus` must not park the caller for the full
        // cap on a table that is fine. AWS always sets the field, so the two
        // readings only differ for a partial response — where proceeding and
        // letting AWS answer is the better failure mode. GSIs AND vector
        // indexes (go-to-k/cdkd#5574): AWS reports none of the latter on a
        // table that has none, so a `GlobalTable` caller reads the same.
        if (!hasTransitionalTableIndex(response.Table)) {
          // How long the indexes took, once they did: what the integ arm reads
          // to prove a vector build really outlasted the short cap.
          if (attempt > 1) {
            logger.debug(
              safeMsg`Indexes on ${tableName} (${logicalId}) settled after ${attempt} DescribeTable polls`
            );
          }
          return;
        }
        const gsiBusy = hasTransitionalIndex(response.Table?.GlobalSecondaryIndexes);
        const vectorBusy = hasTransitionalIndex(response.Table?.VectorIndexes);
        vectorOnlyBusy = vectorBusy && !gsiBusy;
        if (!announced) {
          announced = true;
          const busyKinds = gsiBusy
            ? vectorBusy
              ? 'a global secondary index and a vector index'
              : 'a global secondary index'
            : 'a vector index';
          logger.debug(
            safeMsg`Index settle wait on ${tableName} (${logicalId}): ${busyKinds} still transitioning (poll ${attempt})`
          );
        }
      } catch (err) {
        const message = describeAwsFailure(err).detail;
        // A THROTTLED describe says nothing about the indexes, so reading it
        // as "settled" degrades the wait to no wait at all — which for the
        // #1830 re-arm means every retry burns inside `withRetry`'s backoff
        // grid — tens of seconds — against a condition that needs minutes,
        // spending the whole budget without ever waiting. Keep waiting
        // instead; the loop is bounded either way.
        if (isThrottlingError(err)) {
          logger.debug(
            `DescribeTable throttled while waiting for indexes on ${tableName} ` +
              `(attempt ${attempt}/${effectiveCap()}); still waiting: ${message}`
          );
          await deadlineRetrySleep(INDEX_SETTLE_POLL_INTERVAL_MS, err);
          continue;
        }
        // The table is GONE — there is nothing left to wait for, and this is a
        // routine shape on the delete path (a concurrent / re-run destroy), so
        // it must not warn.
        if (err instanceof ResourceNotFoundException) {
          logger.debug(
            `Table ${tableName} (${logicalId}) no longer exists while waiting for indexes`
          );
          return;
        }
        // Anything else: give up the WAIT, never the operation. A delete path
        // must tolerate a stale read rather than fail fast (a throw here would
        // strand the resource), so the caller proceeds. Warn rather than debug
        // — this is the arm that silently turned a wait into a no-op, and a run
        // at default verbosity has to be able to see it. What proceeding COSTS
        // is the caller's to say (`proceedNote`).
        //
        // The warning names the error CLASS only; AWS's raw message goes to
        // debug. That message is not neutral text: an `AccessDeniedException`
        // here reads `User: arn:aws:sts::<account>:assumed-role/<role>/<session>
        // is not authorized to perform: dynamodb:DescribeTable ...`, so the
        // default-verbosity line would print the account id, the role name and
        // the session name into every terminal and CI log that captured the
        // run. (A warn line is console-only: `ConsoleLogger` writes to the
        // console alone, and the deployment-events store records thrown
        // errors, never log lines.) Debug is opt-in and
        // already the level the throttle arm above uses for the same reason.
        // The control flow is unchanged: both spellings still proceed.
        const errorName = err instanceof Error ? err.name : typeof err;
        logger.debug(
          `DescribeTable failed while waiting for indexes on ${tableName} (${logicalId}): ${message}`
        );
        logger.warn(
          `DescribeTable failed (${errorName}) while waiting for indexes on ${tableName} ` +
            `(${logicalId}), so cdkd stopped waiting; ${proceedNote}${verbosePointerTail()}`
        );
        return;
      }
      await deadlineSleep(INDEX_SETTLE_POLL_INTERVAL_MS);
    }
  } finally {
    watch.dispose();
  }
  // Both figures come from {@link INDEX_SETTLE_POLL_INTERVAL_MS}: the interval
  // used to be the literal `~1s` in this string while the total next to it was
  // derived, so moving the constant made one sentence disagree with itself.
  const pollSeconds = INDEX_SETTLE_POLL_INTERVAL_MS / 1000;
  // Polls actually RUN, not granted: with a budget the loop can also stop
  // mid-way. `note()` is empty unless the allowance is what ended it.
  const pollsRun = budgetWait ? budgetWait.pollsRun : attempt;
  logger.warn(
    `Indexes on ${tableName} (${logicalId}) did not all reach ACTIVE within ` +
      `${pollsRun} DescribeTable polls (~${pollSeconds}s apart, so a little over ` +
      `${pollsRun * pollSeconds}s of wall clock).${stoppedAtShortCap ? '' : (budgetWait?.note(shortCap !== undefined && !vectorOnlyBusy ? shortCap : undefined) ?? '')} ${proceedNote}`
  );
}

/**
 * The ONE line the retry prints at default verbosity, for both providers.
 *
 * `withRetry` announces its retries through `opts.logger?.debug`, so without
 * this a delete spending minutes re-polling printed nothing naming the cause —
 * and the bounded budget above can end in a timeout that has to be diagnosable
 * from an ordinary run's output.
 *
 * `attemptNumber` is the attempt now STARTING (2 for the first retry), and
 * `maxRetries` is the CALLER's budget — the two types no longer share one (see
 * {@link TABLE_DELETE_INDEX_BUSY_MAX_RETRIES}), so a module-level constant here
 * would print the other type's promise. The remaining-attempt count is DERIVED
 * from the pair and never spelled out: `withRetry` runs `1 + maxRetries`
 * attempts in total, and writing the number by hand is how this line came to
 * promise 8 further attempts when 7 were left. Both figures are CLAMPED — the
 * attempt count at zero, the minutes at one, since the announced attempt
 * re-arms too: the function is exported, and an `attemptNumber` past the budget
 * otherwise printed "up to 0 more attempts" and then went negative.
 *
 * The per-attempt settle budget is attached to "this attempt plus the N more"
 * rather than to the N alone, because the re-arm runs before the attempt this
 * very line announces too — 14 re-arms for 13 remaining attempts on the `Table`
 * budget. Saying "N more attempts, each preceded by ..." made one sentence
 * quote two different counts.
 *
 * It also states how long the loop will keep GOING, as a floor (issue #1950).
 * At the `Table` budget the loop can run for the better part of twenty minutes,
 * and a user watching a destroy sit on one table for that long needs to tell
 * SETTLING from STUCK — an attempt count alone does not say how long it will
 * take.
 *
 * The wording is "will not give up for at least ~N more minutes", NOT "can keep
 * retrying for at least ~N". The re-arm returns on the first `DescribeTable`
 * that reports the indexes settled, so a table clearing in 90s prints this line
 * and then finishes immediately: read as a floor on the WAIT it would push the
 * user toward Ctrl-C, which is the opposite of what the line is for. It is a
 * floor on cdkd's PATIENCE, which is what the reader needs to decide whether to
 * keep waiting.
 *
 * A floor rather than an estimate because {@link INDEX_SETTLE_POLL_INTERVAL_MS}
 * is only the sleep: each poll also pays a `DescribeTable` round trip and
 * `withRetry` sleeps its backoff between attempts, so the true patience is
 * longer than the figure printed.
 *
 * The floor is conditioned on those waits RUNNING, which the sentence says out
 * loud rather than assuming. {@link waitForIndexesSettled} returns early on any
 * non-throttle `DescribeTable` failure (a describe-denied principal that can
 * still delete, say) and returns at once whenever the GSI-status proxy
 * disagrees with AWS's real refusal predicate — the gap named above. In those
 * runs every remaining retry pays only backoff, and cdkd gives up in ~1.6 min
 * having announced ~14. Unconditional, the figure would be plainly false
 * there.
 *
 * It must NOT carry AWS's own sentence: the `dynamodb-globaltable` integ greps
 * the destroy log for `Cannot delete table while indexes are being` to prove
 * AWS really refused, and a cdkd-authored copy would satisfy that grep without
 * the refusal having happened.
 */
export function indexBusyRetryWarning(opts: {
  typeLabel: string;
  logicalId: string;
  physicalId: string;
  attemptNumber: number;
  /** The CALLER's budget — the two DynamoDB types do not share one. */
  maxRetries: number;
  /** Which index kinds the caller's type can have; {@link GSI_INDEX_NOUN} by default. */
  indexNoun?: string;
}): string {
  // Clamped: exported, so nothing stops a caller passing an attempt past the
  // budget, and the unclamped form printed "up to 0 more attempts" at 15 and
  // negative counts beyond it.
  const remainingAttempts = Math.max(0, 1 + opts.maxRetries - opts.attemptNumber);
  // Attempts still to run INCLUDING the one this line announces — each of them
  // re-arms, so this is also the number of settle polls ahead, and it is never
  // zero. Derived from the constants for the same reason `remainingAttempts`
  // is: a hand-written figure is how this line once came to promise one more
  // attempt than the loop makes.
  const settleFloorMinutes = Math.max(
    1,
    Math.round(
      ((remainingAttempts + 1) *
        DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS *
        INDEX_SETTLE_POLL_INTERVAL_MS) /
        60_000
    )
  );
  // Derived, like the minutes: this used to read a literal `~1s apart` in the
  // same sentence, so moving the interval left the line self-contradicting.
  const pollSeconds = INDEX_SETTLE_POLL_INTERVAL_MS / 1000;
  return (
    `DynamoDB ${opts.typeLabel} ${opts.logicalId}: AWS refused DeleteTable on ${opts.physicalId} ` +
    `because ${opts.indexNoun ?? GSI_INDEX_NOUN} is still being created, updated or ` +
    `deleted — application auto-scaling can start an index capacity change at ` +
    `any moment, including during this destroy. Waiting for the index to settle ` +
    `and retrying (this attempt plus up to ${remainingAttempts} more attempts; ` +
    `each one first waits up to ${DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS} ` +
    `DescribeTable polls ~${pollSeconds}s apart before its DeleteTable, so cdkd ` +
    `will not give up for at least ~${settleFloorMinutes} more minutes while those ` +
    `settle waits run). Nothing is ` +
    `wrong with the table; a large index backfill can outlast this budget, in ` +
    `which case the destroy fails on AWS's refusal${verbosePointerSentence() ? " (re-run with --verbose for AWS's own message)" : ''} ` +
    `and re-running it succeeds once the index is ACTIVE.`
  );
}

/**
 * Issue the caller's `DeleteTable`, waiting out both tag and index contention.
 * Only an index refusal re-arms the index poll.
 *
 * Retried here rather than by widening the shared
 * `RETRYABLE_ERROR_MESSAGE_PATTERNS`: the same `ResourceInUseException` text
 * also surfaces on CREATE / UPDATE paths where it is NOT self-clearing, and a
 * `DeleteTable` is the one call site that can legitimately wait it out. Same
 * scoping rationale as `isNameCooldownError` / `isRecreateRetryableError`.
 *
 * `reArm` runs BEFORE every index retry and never before the first attempt. It is the
 * caller's because the poll needs the caller's client, but every caller is
 * expected to bound it with {@link DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS}: an
 * index backfill outlasts any fixed backoff grid, while a settle poll returns
 * on its first `DescribeTable` once the index is ACTIVE.
 *
 * `maxRetries` is the CALLER's, not this module's: the two DynamoDB types have
 * different amounts of the per-resource deadline left by the time they reach
 * this loop, so they carry different budgets (see
 * {@link TABLE_DELETE_INDEX_BUSY_MAX_RETRIES} for both derivations). Passing it
 * rather than reading a module constant is also what keeps the two providers'
 * budgets visible at their call sites.
 *
 * `sleepSeam` is read per SLEEP rather than once when the options bag is built,
 * so a test that installs the no-op from INSIDE the first refusal — i.e. after
 * `delete()` has already built the bag — still gets it. A value captured at
 * construction time would be `undefined` there and would silently pay
 * `withRetry`'s real backoff schedule (95s of sleep at the `Table` budget, 47s
 * at the `GlobalTable` one, on top of a full settle poll per attempt). Passing `sleep` unconditionally is safe:
 * `withRetry`'s dense-schedule detection keys on `maxRetries` /
 * `initialDelayMs` / `maxDelayMs` / `isRetryable`, all of which this caller
 * already sets.
 */
export async function deleteTableWithIndexBusyRetry(opts: {
  logicalId: string;
  physicalId: string;
  /** How the resource type reads in the warning: `GlobalTable` / `table`. */
  typeLabel: string;
  logger: Logger;
  deleteTable: () => Promise<void>;
  reArm: () => Promise<void>;
  sleepSeam: { sleep?: (ms: number) => Promise<void> };
  /** The caller's retry budget — see the two per-type constants above. */
  maxRetries: number;
  /**
   * A second, WALL-CLOCK stop condition, consulted on each refusal (issue
   * #1955). Absent (or `true`) leaves the loop exactly as it was: bounded by
   * `maxRetries` alone.
   *
   * The attempt count is not by itself a bound on wall clock. Each retry
   * re-arms with a poll whose own cap is the caller's, and the caller shares a
   * per-resource deadline with everything else its `delete()` does — so a
   * budget that is right at the loop can still be wrong for the PATH. When the
   * caller says stop, the refusal is treated as terminal and AWS's refusal —
   * `Cannot delete table while indexes are being ...`, the one thing here that
   * tells the user what to do — is what propagates: as the `cause` of the
   * provider's wrap, whose own message names the class and restates the
   * condition (go-to-k/cdkd#2319, `relayedIndexBusyDelete`). That is the
   * whole point of stopping ourselves rather than letting the deadline fire:
   * `withResourceDeadline` does NOT cancel, so its generic
   * `ResourceTimeoutError` would both replace this message and leave the loop
   * running behind the failed run.
   */
  shouldKeepRetrying?: () => boolean;
  /** Also bounds the tag wait without issuing index-specific warnings. */
  tagWaitRemainingMs?: () => number;
  confirmTagRetry?: () => Promise<void>;
  protectionFlip?: ProtectionFlipRecord;
  /** Passed to {@link indexBusyRetryWarning}; {@link GSI_INDEX_NOUN} by default. */
  indexNoun?: string;
  /**
   * The first-retry line, when the caller is NOT a destroy: the default line
   * tells the operator the destroy fails and is re-run, which is false for
   * `create()`'s rollback of a partially-created table (go-to-k/cdkd#5574).
   */
  retryWarning?: () => string;
}): Promise<void> {
  let deleteAttempts = 0;
  // An index refusal can follow a tag refusal. Keep the identity check armed
  // across the outer loop, including a final exit that could restore protection.
  let tagRefusal: Error | undefined;
  let indexRefusal: Error | undefined;
  // Interruptible (issue #1952). This loop can keep re-issuing `DeleteTable`
  // for the better part of twenty minutes at the `Table` budget, and
  // `destroy-runner.ts`'s `withResourceTimeout` does NOT cancel — it abandons
  // the promise while the work carries on detached — so an un-threaded backoff
  // meant a Ctrl-C left cdkd deleting behind a run the user had already been
  // told was over.
  const watch = startInterruptWatch(`DynamoDB ${opts.typeLabel} ${opts.logicalId} delete`);
  try {
    await withRetry(
      async () => {
        // Attempt 2+ can only be reached through the index-busy refusal, so
        // re-arm on the CONDITION rather than on the clock.
        if (deleteAttempts++ > 0) {
          if (deleteAttempts === 2) {
            // ONE line, on the FIRST retry only: this announces the CONDITION,
            // not each attempt (which is what `withRetry`'s debug line does).
            opts.logger.warn(
              opts.retryWarning?.() ??
                indexBusyRetryWarning({
                  typeLabel: opts.typeLabel,
                  logicalId: opts.logicalId,
                  physicalId: opts.physicalId,
                  attemptNumber: deleteAttempts,
                  maxRetries: opts.maxRetries,
                  ...(opts.indexNoun !== undefined && { indexNoun: opts.indexNoun }),
                })
            );
          }
          await opts.reArm();
          if (tagRefusal) {
            await opts.confirmTagRetry?.();
            if (watch.isInterrupted()) throw watch.onInterrupted();
            if (
              Math.min(opts.tagWaitRemainingMs?.() ?? Infinity, enclosingDeadlineRemainingMs()) <= 0
            )
              throw markNonRetryable(indexRefusal ?? tagRefusal);
          }
        }
        // go-to-k/cdkd#8837: the re-arm and confirm reads may have crossed
        // the deadline; the refusal being retried is what it reports.
        throwIfDeadlineExpired(indexRefusal ?? tagRefusal);
        await sendAfterTableTags(
          opts.deleteTable,
          (message) => opts.logger.warn(message),
          opts.tagWaitRemainingMs,
          opts.confirmTagRetry,
          (error) => {
            tagRefusal = error;
          }
        );
      },
      opts.logicalId,
      {
        stopAtResourceDeadline: true,
        maxRetries: opts.maxRetries,
        // `isRetryable` is invoked as `(message, error)`; this classifier is
        // message-only on purpose — AWS wraps the condition in a generic
        // `ResourceInUseException`, whose NAME is shared with genuinely
        // terminal conflicts, so the message is the only discriminator.
        // The wall-clock stop is ANDed with the classifier rather than replacing
        // it: a non-index-busy error must stay terminal no matter how much budget
        // is left, and an index-busy one must stop being retried once there is
        // none. Order matters only for cost — classify first so a terminal error
        // never consults the caller's clock.
        isRetryable: (message, error) => {
          if (!isIndexBusyDeleteError(message)) return false;
          if (error instanceof Error) indexRefusal = error;
          return opts.shouldKeepRetrying?.() ?? true;
        },
        logger: opts.logger,
        isInterrupted: watch.isInterrupted,
        onInterrupted: watch.onInterrupted,
        sleep: (ms: number) =>
          opts.sleepSeam.sleep ? opts.sleepSeam.sleep(ms) : deadlineSleep(ms),
      }
    );
  } catch (error) {
    const flip = opts.protectionFlip;
    if (
      tagRefusal &&
      flip?.flippedOffByThisRun &&
      !flip.deleteAccepted &&
      !(error instanceof ResourceNotFoundException) &&
      !(error instanceof RecordedIdentityError) &&
      opts.confirmTagRetry
    ) {
      // An interrupt or timeout can precede the first recheck. A by-name
      // recovery write needs the same proof as a retry, even on that exit.
      try {
        await opts.confirmTagRetry();
      } catch {
        flip.flippedOffByThisRun = false;
        opts.logger.warn(
          'Could not confirm the table after waiting for tags. Check deletion protection on the table you keep.'
        );
      }
    }
    throw error;
  } finally {
    watch.dispose();
  }
}
