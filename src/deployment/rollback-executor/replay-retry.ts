import { UPDATABLE_IDENTIFIER_FIELDS } from '../../provisioning/cloud-control/moved-identifier.js';
import type { ResourceState } from '../../types/state.js';
import { convertReplayedScalars } from '../scalar-coerce.js';
import type {
  ResourceCreateResult,
  ResourceProvider,
  ResourceUpdateResult,
} from '../../types/resource.js';
import { withCurrentResourceSecrets } from '../resource-secrets-scope.js';
import {
  prepareRemovalForUpdate,
  removalWarning,
  withoutInjectedRemovals,
} from '../../provisioning/update-removal.js';
// Issues #2038 / #4037: every `withRetry` site's `RetryLogger` runs over one
// op's masker (`createOpMasker`) — the providers' shared module, not a second
// copy of that security contract.
import { createMaskedRetryLogger, type MaskerFn } from '../../provisioning/masked-retry-logger.js';
import {
  type RecordedSecretValues,
  isSameGenerationBag,
  markLeafCertifiedBag,
  markSameGenerationBag,
} from '../secret-redaction.js';
import { withRetry } from '../retry.js';
import { isRetryableDeleteFailure } from '../retryable-errors.js';
import { runDeleteAttempt } from '../../provisioning/providers/deletion-protection-compensation.js';
import { replaysAmbiguousCreate } from '../idempotent-create.js';
import { MAX_CAUSE_CHAIN_DEPTH } from '../retryable-errors/marks.js';
import { safeMsg } from '../../utils/display-safe.js';
import { CloudControlProvider } from '../../provisioning/cloud-control-provider.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  declaresCcProperty,
} from '../../provisioning/cc-top-level-removals.js';
import { readOnlyRemovalRefusalOn } from '../../provisioning/cc-read-only-removal-proof.js';
import {
  withLeftUnsettled,
  withoutUnsettledProperties,
  withUnsettledProperties,
} from '../../state/unsettled-properties.js';
import {
  addedByFailedUpdateWarning,
  settleUnsettledPrevious,
  splitUnhandledRemovals,
} from '../unsettled-convergence.js';
import { type RollbackExecutorContext } from './types.js';
import { keepRecordedIdentity } from '../recorded-identity-attributes.js';
import { safe } from './messages.js';
import { withoutVersionAttestation } from '../reference-provenance-record.js';
import { markReplacedByRevert } from '../../provisioning/undeclared-unset-recapture.js';

/**
 * Retry schedule for a re-create that must wait out a name-release delay:
 * an async delete's late name release ("already exists") or the SQS 60s
 * same-name cooldown (issue #1206). 2s/4s/8s then capped at 10s over 8
 * retries ≈ 64s of total sleep — enough to cover the full cooldown window.
 */
const RECREATE_RETRY_SCHEDULE = {
  maxRetries: 8,
  initialDelayMs: 2_000,
  maxDelayMs: 10_000,
} as const;

/**
 * go-to-k/cdkd#8811: an unsettled name the convergence put back from AWS,
 * which the revert removes, holding a read-only member: Cloud Control refuses
 * that removal, so the revert is refused before the update, on every arm.
 * The arms' keeps run first ({@link keepLiveCcRemovals},
 * {@link keepRecordedCcRemovals}); this is what none of them could see (a
 * name in neither record, or a value only the convergence's read answered).
 * Names schema names only.
 */
function refuseConvergedReadOnlyRemovals(
  provider: ResourceProvider,
  logicalId: string,
  resourceType: string,
  previous: Record<string, unknown>,
  sent: Record<string, unknown>,
  unsettled: ReadonlySet<string> | undefined
): void {
  if (unsettled === undefined) return;
  const rows = CC_TOP_LEVEL_REMOVALS.get(resourceType) ?? {};
  for (const name of unsettled) {
    // A null is stripped by Cloud Control, so it is sent as a removal too.
    if (declaresCcProperty(sent[name]) || Object.hasOwn(rows, name)) continue;
    const refusal = readOnlyRemovalRefusalOn(resourceType, name, previous[name], previous);
    // The route is asked last: only a refused removal needs it.
    if (refusal === undefined || !(provider instanceof CloudControlProvider)) continue;
    throw new Error(
      `Rollback refused for ${safe(logicalId)} (${safe(resourceType)}): AWS holds ${safe(name)}, ` +
        `which the record names unsettled and the revert removes. ${refusal.cause}. Next: ${refusal.nextStep}, ` +
        `and deploy again.`
    );
  }
}

export async function updateWithRollbackRetry(
  provider: ResourceProvider,
  args: Parameters<ResourceProvider['update']>,
  logicalId: string,
  logger: RollbackExecutorContext['logger'],
  isInterrupted: (() => boolean) | undefined,
  secrets: RecordedSecretValues,
  /** The op's masker (`createOpMasker`) for the retry lines. */
  mask: MaskerFn,
  /**
   * The failed deploy's log-only needles (`ctx.logOnlyNeedlesFor`), which the
   * op's masker reads beside `secrets`: a key either served is sent unconverted,
   * so no value takes a spelling the masker does not know (go-to-k/cdkd#7896).
   */
  logOnlyNeedles?: RecordedSecretValues
): Promise<ResourceUpdateResult | undefined> {
  // Issue #1160, for BOTH revert arms: each hands over two state records, so
  // the removal is template-vs-template on either. Once per op, outside the
  // retry loop, exactly as the deploy's in-place update does it.
  const [, , resourceType, recordedDesired, recordedPrevious, context] = args;
  // go-to-k/cdkd#7896: the replayed record (#8016: the previous one below too)
  // in its schema's scalar types, as the deploy sends a bag. A record an older
  // cdkd (or `cdkd import`) wrote as the template spelled it (`"5"`) is refused by
  // Cloud Control and the JSON-protocol SDKs. Never refused here: the replay
  // re-applies what AWS held.
  const desired = await convertReplayedScalars(resourceType, recordedDesired, [
    secrets,
    logOnlyNeedles,
  ]);
  // go-to-k/cdkd#5487: the deploy's convergence step, before the removal step:
  // an unsettled name's previous value becomes what AWS holds (a moving one
  // refuses this revert, so the record keeps the name).
  const previous = await settleUnsettledPrevious({
    provider,
    logicalId: args[0],
    physicalId: args[1],
    resourceType,
    recordedProperties: recordedPrevious,
    names: context?.unsettledProperties ?? new Set(),
    previous: recordedPrevious,
    desired,
    ...(context?.unsettledItems !== undefined && { attemptedItems: context.unsettledItems }),
  });
  const removal = prepareRemovalForUpdate(provider, resourceType, desired, previous);
  refuseConvergedReadOnlyRemovals(provider, args[0], resourceType, previous, removal.properties, context?.unsettledProperties); // prettier-ignore
  const revertArgs: Parameters<ResourceProvider['update']> = [
    args[0],
    args[1],
    resourceType,
    removal.properties,
    await convertReplayedScalars(resourceType, previous, [secrets, logOnlyNeedles]),
    { ...context, ...removal.context },
  ];
  // An injected reset is sent, never recorded: the record keeps the template.
  // The warning follows a SUCCESSFUL revert only, as on the deploy side.
  // A provider resolving `undefined` (an untyped double, a provider that answers
  // nothing) passes through: the revert landed, and `recordAfterRollbackUpdate`
  // keeps the restored record for it rather than failing a recovery path.
  const recorded = (result: ResourceUpdateResult | undefined): ResourceUpdateResult | undefined => {
    const unhandledByCause = splitUnhandledRemovals(
      removal.unhandled,
      recordedPrevious,
      context?.unsettledProperties ?? new Set()
    );
    if (unhandledByCause.removedFromTemplate.length > 0) {
      logger.warn(
        mask(
          removalWarning(logicalId, resourceType, unhandledByCause.removedFromTemplate, 'rollback')
        )
      );
    }
    if (unhandledByCause.addedByFailedUpdate.length > 0) {
      logger.warn(
        mask(
          addedByFailedUpdateWarning(logicalId, resourceType, unhandledByCause.addedByFailedUpdate)
        )
      );
    }
    return result === undefined ? undefined : withoutInjectedRemovals(result, removal.injected);
  };
  if (provider.disableOuterRetry) {
    // Single-shot — the provider handles transient errors internally, and an
    // outer retry would invalidate its per-call invariant state.
    return recorded(
      await withCurrentResourceSecrets(secrets, () => provider.update(...revertArgs))
    );
  }
  const maskedLogger = createMaskedRetryLogger(logger, mask);
  // A LABEL to `withRetry` -- it names the operation in the retry / give-up
  // lines and is used for nothing else -- so it takes the replay's rendering (`safe`)
  // (issue #3092): `retry.ts` sanitizes its label too, but a label is not
  // always an identifier there, so the boundary quoting and the cap are
  // decided here, where the value is known to be a journal field.
  // `createWithRollbackRetry` does the same for its two loops.
  const shownId = safe(logicalId);
  const interrupt = (message: string) =>
    isInterrupted && { isInterrupted, onInterrupted: () => new Error(message) };
  // go-to-k/cdkd#6843: the OUTER loop waits out a resource still settling from
  // the forward update this revert undoes ({@link isUnsettledUpdateFailure});
  // the INNER one passes no knobs, keeping the default transient schedule (a
  // caller-supplied classifier replaces it, see `createWithRollbackRetry`).
  let unsettledFailures = 0;
  const resendDeadline = Date.now() + UNSETTLED_REVERT_RESEND_WINDOW_MS;
  const result = await withRetry(
    () =>
      withRetry(
        // INSIDE the retry arrow, so the store is bound per ATTEMPT, exactly as the
        // deploy engine binds its own provider calls.
        () => withCurrentResourceSecrets(secrets, () => provider.update(...revertArgs)),
        shownId,
        {
          logger: maskedLogger,
          ...interrupt('Rollback interrupted while retrying a resource update'),
        }
      ),
    shownId,
    {
      ...UNSETTLED_REVERT_RETRY_SCHEDULE,
      logger: maskedLogger,
      ...interrupt('Rollback interrupted while waiting for a resource to settle'),
      isRetryable: (_text, error) => {
        const code = unsettledUpdateErrorCode(error);
        if (code === undefined) return false;
        // A type whose own Cloud Control wait runs long (up to 60 min) cannot
        // multiply it: no re-send is scheduled past the window.
        if (Date.now() >= resendDeadline) return false;
        // Said at the default level: each wait can run minutes. Counted so the
        // failure `withRetry` then gives up on announces no wait.
        if (++unsettledFailures <= UNSETTLED_REVERT_RETRY_SCHEDULE.maxRetries) {
          logger.info(
            safeMsg`  Rollback: ${shownId} has not settled from the update being reverted ` +
              safeMsg`(Cloud Control ${code}); re-sending the revert after a wait`
          );
        }
        return true;
      },
    }
  );
  return recorded(result);
}

/**
 * The Cloud Control handler `ErrorCode`s an UPDATE fails with when the
 * resource is still busy with an earlier operation (go-to-k/cdkd#6843): the
 * handler waited for it to settle and gave up (`NotStabilized`, "Exceeded
 * attempts to wait") or the service refused a concurrent change
 * (`ResourceConflict`, "There is an operation running on the namespace").
 * Measured on `AWS::RedshiftServerless::Namespace`, whose password change
 * keeps it `MODIFYING` for minutes: the revert sent right after the forward
 * update sent no `UpdateNamespace` (CloudTrail).
 *
 * CloudFormation parity gives way here, on the rollback path only: CFn's own
 * rollback of the same update fails the same way (`UPDATE_ROLLBACK_FAILED`,
 * `NotStabilized`, measured) and needs a manual `continue-update-rollback`,
 * which then succeeds. Re-sending costs a deploy nothing and turns that manual
 * step into the automatic rollback the user asked for.
 */
const UNSETTLED_UPDATE_CC_ERROR_CODES: ReadonlySet<string> = new Set([
  'NotStabilized',
  'ResourceConflict',
]);

/**
 * The outer revert loop's schedule: 30 s, then 60 s, between up to
 * {@link UNSETTLED_REVERT_RETRY_SCHEDULE.maxRetries} re-sends. A
 * `NotStabilized` attempt itself spends the handler's own wait (about 5 min,
 * measured), so the budget covers a resource that stays busy for well over
 * the measured settle time and then surfaces the last error unchanged.
 */
const UNSETTLED_REVERT_RETRY_SCHEDULE = {
  maxRetries: 4,
  initialDelayMs: 30_000,
  maxDelayMs: 60_000,
} as const;

/**
 * No re-send is scheduled once this long has passed since the revert's first
 * attempt. `NotStabilized` also reports a revert that itself never settles,
 * and a slow type's Cloud Control wait is up to 60 min
 * (`slow-cc-operation-timeouts.ts`), so the count alone would let four
 * re-sends stretch one revert to hours; the window caps the added time at
 * itself plus one wait (at most 60 s) and one attempt.
 */
const UNSETTLED_REVERT_RESEND_WINDOW_MS = 15 * 60_000;

/**
 * Whether a rollback revert failed only because the resource had not settled
 * from an earlier operation: a Cloud Control UPDATE whose handler reported one
 * of {@link UNSETTLED_UPDATE_CC_ERROR_CODES}. Re-sending is safe — an UPDATE
 * replay applies the same patch (`.claude/rules/cloud-control-wait.md`) — and
 * only this loop retries it, so the deploy path's classification is unchanged.
 * A cdkd refusal (`markNonRetryable`) is never retried (`withRetry` reads the
 * mark before any classifier); an abandoned wait
 * (`CloudControlWaitAbandonedError`) carries no handler code and is not either.
 */
export function isUnsettledUpdateFailure(error: unknown): boolean {
  return unsettledUpdateErrorCode(error) !== undefined;
}

/** The matched handler code of {@link isUnsettledUpdateFailure}, or `undefined`. */
function unsettledUpdateErrorCode(error: unknown): string | undefined {
  try {
    let current: unknown = error;
    for (
      let depth = 0;
      depth < MAX_CAUSE_CHAIN_DEPTH && typeof current === 'object' && current !== null;
      depth++
    ) {
      const link = current as { ccErrorCode?: unknown; ccOperation?: unknown; cause?: unknown };
      if (
        link.ccOperation === 'UPDATE' &&
        typeof link.ccErrorCode === 'string' &&
        UNSETTLED_UPDATE_CC_ERROR_CODES.has(link.ccErrorCode)
      ) {
        return link.ccErrorCode;
      }
      current = link.cause;
    }
  } catch {
    // Unreadable chain: not a known unsettled failure.
  }
  return undefined;
}

/**
 * Both retry loops around a reverse-replacement replay-CREATE (issue
 * [#2032](https://github.com/go-to-k/cdkd/issues/2032)) — the create-side twin
 * of {@link updateWithRollbackRetry}, and the single place the two replay arms
 * get their `disableOuterRetry` guard.
 *
 * ## The nesting, and why it is required
 *
 * A caller-supplied `isRetryable` REPLACES `isRetryableTransientError`
 * outright, and ANY explicit schedule knob sets `defaultSchedule = false` in
 * `retry.ts`, which is the gate on the dense IAM-propagation path. Both
 * replay-CREATE arms pass BOTH ({@link RECREATE_RETRY_SCHEDULE} plus
 * `isNameCooldownError` / `isRecreateRetryableError`), so a propagation error
 * raised by the re-create — the old execution role was re-created moments
 * earlier in this same rollback, so `CreateFunction` answers `The role defined
 * for the function cannot be assumed by Lambda.` — was non-retryable on
 * attempt 0 and rethrown raw, leaving the resource absent from BOTH AWS and
 * state. The INNER call passes NO knobs and NO classifier, so it gets the
 * dense 26-retry / 47.75s propagation schedule while the OUTER one keeps
 * owning the name-release cadence.
 *
 * ## What the deploy engine's precedents actually are
 *
 * They are two DIFFERENT shapes, and the two rollback arms need one each —
 * this helper is deliberately the sum of both rather than a copy of either:
 *
 *  - Arm 2 (post-delete-new-first) matches the delete-then-re-create sites,
 *    `deploy-engine/replacement.ts`'s `--replace` delete-first fallback and
 *    `deploy-engine/update-replace/recreate.ts`'s named replacement, which nest `this.withRetry(...)` INSIDE an outer
 *    `isRecreateRetryableError` retry. Same two loops as here.
 *  - Arm 1 (create-first) has NO such twin. Its deploy-engine analogue is the
 *    property-driven create-first in `updateByReplacement` (`deploy-engine/update-replace/create-first.ts`), which calls
 *    `this.withRetry(...)` on its OWN — one default-schedule loop, no outer
 *    custom-classifier loop at all — and whose catch then reads
 *    `isNameCollisionErrorFrom` to reach the delete-first fallback. Arm 1 is that
 *    shape PLUS the outer SQS-cooldown loop issue #1206 added, so it is the
 *    SUM of both precedents.
 *
 * ## Why the guard lives here and not in `retry.ts`
 *
 * `withRetry` never receives the provider, so it cannot honour
 * `disableOuterRetry` — re-running `CustomResourceProvider.create()` /
 * `NestedStackProvider.create()` mints a fresh pre-signed S3 URL + RequestId
 * and strands the previous attempt at a key nobody polls, and re-running
 * `NestedStackProvider.create()` re-creates child stacks and child state
 * files. That check therefore has to live next to the provider, exactly as
 * `DeployEngine.withRetry` does it.
 *
 * The guard covers BOTH loops, not just the inner one. Guarding only the inner
 * loop left the outer schedule free to re-enter, which measured at 9
 * `create()` calls for a cooldown and 10 for a collision against an opt-out
 * provider — i.e. the exact hazard the flag exists for, arriving through the
 * outer loop instead. A single-shot call still lets a name collision reach the
 * CALLER's catch on attempt 0 (that catch sits outside this helper), so the
 * delete-new-first fallback is unaffected by the opt-out.
 *
 * ## The collision arm is deliberately untouched
 *
 * `isNameCollisionError`'s signature (`already exist(s)` / `AlreadyExists`) is
 * NOT in `RETRYABLE_ERROR_MESSAGE_PATTERNS`, so the inner classifier rejects it
 * on attempt 0 and it reaches the caller's catch on the FIRST outer attempt,
 * exactly as before. The SQS cooldown IS matched by the inner classifier (the
 * generic table carries `wait 60 seconds`), which is the same division of
 * labour the deploy engine's named-replacement site documents. Since issue
 * #2116 the inner retry rides the name-cooldown grid (≈64s) rather than the
 * generic ~47s one, so it covers the whole 60s window on its own instead of
 * absorbing most of it and leaving a tail for the outer loop; the outer loop
 * now earns its place by ALSO covering the late name release that the inner
 * default classifier rejects. The two compound — measured at 640s of total
 * sleep on a cooldown, inside the 30-minute per-resource deadline.
 *
 * ## The secrets scope, on both call sites (issue #2086)
 *
 * Each caller's `create` thunk binds {@link withCurrentResourceSecrets} around
 * `createProvider.create(...)`, as {@link updateWithRollbackRetry} does around
 * `update(...)`, but for a reason of its own that is live on this path: a
 * reverse-replacement replay of an `AWS::CloudFormation::Stack` row re-CREATES
 * the child through `NestedStackProvider.create`, which has no journal-replay
 * arm and reaches `runChildDeploy` in a deploy-mode context, and an unbound
 * store makes the child engine persist the parent's plaintext. It sits INSIDE
 * the thunk, so it is re-established on every attempt of both loops rather
 * than once around them.
 */
export async function createWithRollbackRetry(
  provider: ResourceProvider,
  create: () => Promise<ResourceCreateResult>,
  logicalId: string,
  logger: RollbackExecutorContext['logger'],
  isInterrupted: (() => boolean) | undefined,
  /** The op's masker (`createOpMasker`) for the retry lines. */
  mask: MaskerFn,
  outer: {
    /**
     * See `RetryOptions.isRetryable` in `./retry.ts`: the argument is the
     * CLASSIFICATION text, which for an error stamped `markRedactedCause` is
     * the joined `.cause` chain rather than `error.message` (issue #2302).
     * Classify on it; never log or throw it. Forward `error` too:
     * `isRecreateRetryableError` reads its redaction stamp (issue #5088).
     */
    isRetryable: (classificationText: string, error: unknown) => boolean;
    interruptedMessage: string;
    /**
     * go-to-k/cdkd#7141: the type `create` makes. A type in the provider's
     * `idempotentCreateTypes` lets the INNER loop replay an ambiguous socket
     * error; the outer classifier is the caller's.
     */
    resourceType: string;
  }
): Promise<ResourceCreateResult> {
  if (provider.disableOuterRetry) {
    // Single-shot — BOTH loops skipped. The provider handles transient errors
    // internally, and any retry would invalidate its per-call invariant state
    // (a Custom Resource's pre-signed response URL + RequestId).
    return await create();
  }
  // Issue #2038: the bag handed to `create()` is PLAINTEXT, and every retry
  // sink below — the per-attempt debug line AND the give-up summary the inner
  // loop can now emit at `warn` — interpolates the AWS message verbatim.
  const maskedLogger = createMaskedRetryLogger(logger, mask);
  // The `withRetry` LABEL, display-only in `retry.ts`, rendered ONCE here for
  // both loops -- as `updateWithRollbackRetry` does -- so a caller passes the
  // raw id and the provider call it wraps keeps it (issue #3092).
  const shownId = safe(logicalId);
  return await withRetry(
    () =>
      withRetry(create, shownId, {
        logger: maskedLogger,
        ...(replaysAmbiguousCreate(provider, outer.resourceType) && {
          replayAmbiguousSocketError: true,
        }),
        ...(isInterrupted && {
          isInterrupted,
          onInterrupted: () =>
            new Error('Rollback interrupted while retrying the replay re-create'),
        }),
      }),
    shownId,
    {
      ...RECREATE_RETRY_SCHEDULE,
      logger: maskedLogger,
      ...(isInterrupted && {
        isInterrupted,
        onInterrupted: () => new Error(outer.interruptedMessage),
      }),
      isRetryable: outer.isRetryable,
    }
  );
}

/**
 * The deploy delete's retry budget (`deploy-engine/delete.ts`: 3 retries from
 * 5 s, capped at `withRetry`'s default 8 s), for every replay delete
 * (go-to-k/cdkd#7532).
 */
const ROLLBACK_DELETE_RETRY_SCHEDULE = { maxRetries: 3, initialDelayMs: 5_000 } as const;

/**
 * The classes `cdkd destroy`'s delete loop re-enters (`destroy-runner/delete-resource.ts`):
 * the shared transient table (in-use / `DependencyViolation`, throttles,
 * transient 5xx), plus the `Too Many Requests` text a wrap keeps when the 429
 * status is lost. A cdkd refusal (`markNonRetryable`) never reaches this:
 * `withRetry` reads the mark first. Destroy's set rather than the deploy's
 * default classifier because a protection flip's compensation
 * (`isTerminalDeleteFailure`) predicts re-entry with exactly this predicate,
 * and the two must agree on which failures come back.
 */
function isRetryableRollbackDeleteError(classificationText: string, error: unknown): boolean {
  return isRetryableDeleteFailure(error, classificationText);
}

/**
 * Every rollback replay DELETE, retried as the deploy's delete and `cdkd
 * destroy` retry theirs (go-to-k/cdkd#7532). A producer whose consumer the
 * replay deleted just before refuses while that consumer is still DELETING
 * (`ResourceInUse` / `DependencyViolation`), a refusal that clears on its own;
 * single-shot, the rollback reported it failed and left the producer behind.
 *
 * `attempt` is the whole provider call, its printing scope included
 * (`withReplayDeletePrinting`), so each attempt binds it afresh. Everything
 * before the call — a final snapshot's preparation, the holder checks — stays
 * outside, run once. A resolved outcome (a `skipped` one included) is
 * returned as-is: only a thrown failure is retried.
 *
 * - `disableOuterRetry`: one call, as in `DeployEngine.withRetry`.
 * - `removeProtection` (`cdkd rollback --remove-protection`): each attempt runs
 *   in `runDeleteAttempt`, its last one marked final, so a protection flip's
 *   compensation puts the guard back exactly when no re-entry follows — the
 *   shape of destroy's loop. Its waits are not interruptible, as destroy's are
 *   not: an interrupt between two attempts would end the delete after a
 *   non-final failure, which the compensation read as "a re-entry is coming".
 */
export async function deleteWithRollbackRetry<T>(
  provider: Pick<ResourceProvider, 'disableOuterRetry'>,
  attempt: () => Promise<T>,
  logicalId: string,
  scope: {
    logger: RollbackExecutorContext['logger'];
    isInterrupted: (() => boolean) | undefined;
    /** The op's masker (`createOpMasker`) for the retry lines. */
    mask: MaskerFn;
    /** The delete runs with `DeleteContext.removeProtection`. */
    removeProtection?: boolean;
  }
): Promise<T> {
  const removeProtection = scope.removeProtection === true;
  if (provider.disableOuterRetry) {
    return removeProtection ? await runDeleteAttempt(true, attempt) : await attempt();
  }
  let attempts = 0;
  const run = removeProtection
    ? () => runDeleteAttempt(attempts++ >= ROLLBACK_DELETE_RETRY_SCHEDULE.maxRetries, attempt)
    : attempt;
  const { isInterrupted } = scope;
  return await withRetry(run, safe(logicalId), {
    ...ROLLBACK_DELETE_RETRY_SCHEDULE,
    logger: createMaskedRetryLogger(scope.logger, scope.mask),
    isRetryable: isRetryableRollbackDeleteError,
    ...(!removeProtection &&
      isInterrupted && {
        isInterrupted,
        onInterrupted: () => new Error('Rollback interrupted while retrying a resource delete'),
      }),
  });
}

/**
 * The state record to store after a rollback UPDATE arm (issue #1644).
 *
 * The bag handed to `update()` on both arms IS `restored.properties`, so a
 * returned `effectiveProperties` is its complete replacement — no per-key
 * delta is needed here (unlike `drift --revert`, which sends a merged bag).
 *
 * `attributes` take the provider's returned ones (go-to-k/cdkd#4434): an
 * `update()` that re-creates under the same physical id mints new ones — an
 * `AWS::EC2::SecurityGroupIngress` revokes and re-authorizes, so AWS hands
 * back a new `sgr-` rule id — and keeping the restored record's would leave a
 * revoked id for `cdkd export` and a later `Fn::GetAtt` to read. How they
 * combine with the restored record's follows the update's own answer:
 *
 * - none returned: the restored record's attributes stand, as before —
 *   unless the update replaced under a CHANGED physical id, where they describe
 *   the resource it removed and are dropped (the deploy engine's update path
 *   likewise carries old attributes only for a resource that was not
 *   replaced). A `wasReplaced` answer under the SAME id keeps them;
 * - `wasReplaced: true`: the returned set REPLACES them, as on the deploy
 *   engine's update path — they describe a resource the update removed, so a
 *   key the new set lacks must not survive from it;
 * - in place: merged key-wise, the returned value winning. Nothing was removed,
 *   and the restored record is the very generation this update put back, so a
 *   key the provider did not report is still that resource's.
 *
 * The physical id follows the same answer: a `wasReplaced` result carrying a
 * non-empty `physicalId` is recorded under THAT id, as the deploy engine
 * records an update's — a provider that replaced on the way back (a custom
 * resource whose Update handler returned a new `PhysicalResourceId`, an
 * update-time re-create minting a new ARN) left the restored id naming a
 * resource it removed. An in-place answer keeps the restored id.
 *
 * Everything else on the record — dependencies, policies — is the restored
 * resource's and must survive untouched. A `NoEcho` declaration on the result
 * is the CALLER's to register (`recordNoEchoAttributeValues`) before the
 * record is redacted: this function only builds it.
 *
 * Except `unsettledProperties` (go-to-k/cdkd#5380), which every caller's
 * successful `update()` settles: AWS now holds the bag the record describes,
 * so the record carries none -- except the names the result itself reports
 * sent but not seen applied (`leftUnsettled`, go-to-k/cdkd#8098), which the
 * next deploy sends again; and `noEchoValueMacs` (go-to-k/cdkd#6146),
 * dropped by {@link withoutNoEchoValueMacs}. A replacing update also drops
 * `undeclaredWrittenKeys` (go-to-k/cdkd#8255) and marks the record so the
 * re-read names nothing for the new resource.
 */
export function recordAfterRollbackUpdate(
  restored: ResourceState,
  result: ResourceUpdateResult | undefined,
  /** go-to-k/cdkd#6655: told when the update answered another identity id than the recorded one (kept). */
  onDiffering?: (attribute: string) => void
): ResourceState {
  // go-to-k/cdkd#6824: a restore whose pin is unreadable sends the current
  // secret version, and a journal an older binary wrote may carry the send
  // attestation: the restored record never vouches for a sent version.
  const record = withoutVersionAttestation(
    withoutNoEchoValueMacs(
      withUnsettledProperties(
        withoutUnsettledProperties(
          recordAfterRollbackUpdateUnsettled(restored, result, onDiffering)
        ),
        withLeftUnsettled([], result)
      )
    )
  );
  if (result?.wasReplaced !== true) return record;
  // go-to-k/cdkd#8255: a replacement is a new resource; the restored record's
  // names of another writer's keys describe the old one.
  const { undeclaredWrittenKeys: _oldResourceNames, ...replaced } = record;
  return markReplacedByRevert(replaced as ResourceState);
}

/**
 * go-to-k/cdkd#6146: a revert sends AWS's value at a `NoEcho` position (or
 * the record's), never the value the restored record's `noEchoValueMacs`
 * describe, so they are dropped: the next deploy finds no MAC and re-sends
 * once rather than trusting a MAC of a value AWS may no longer hold.
 */
function withoutNoEchoValueMacs(record: ResourceState): ResourceState {
  if (record.noEchoValueMacs === undefined) return record;
  const { noEchoValueMacs: _dropped, ...rest } = record;
  return rest as ResourceState;
}

function recordAfterRollbackUpdateUnsettled(
  restored: ResourceState,
  result: ResourceUpdateResult | undefined,
  onDiffering?: (attribute: string) => void
): ResourceState {
  // The optional `result` mirrors the same tolerance `drift.ts`'s capture
  // applies — a provider that resolves `undefined` must not crash a recovery
  // path.
  if (result === undefined) return restored;
  const returned = result.attributes;
  const replacedId =
    result.wasReplaced && typeof result.physicalId === 'string' && result.physicalId !== ''
      ? result.physicalId
      : undefined;
  // go-to-k/cdkd#8701: an in-place revert that moved a Cloud Control identifier answers the moved one.
  const movedId =
    !result.wasReplaced &&
    // Only a Cloud Control record: an SDK one reverted through Cloud Control (#6976) keeps its SDK id.
    restored.provisionedBy === 'cc-api' &&
    UPDATABLE_IDENTIFIER_FIELDS.has(restored.resourceType) &&
    typeof result.physicalId === 'string' &&
    result.physicalId !== '' &&
    result.physicalId !== restored.physicalId
      ? result.physicalId
      : undefined;
  if (
    !result.effectiveProperties &&
    returned === undefined &&
    replacedId === undefined &&
    movedId === undefined
  ) {
    return restored;
  }
  // Copied, not aliased: the record outlives the call and a provider is free to
  // keep mutating the object it handed back. ONE level deep, as the
  // `effectiveProperties` copy is: nested values stay shared with the
  // provider's object.
  const idChanged = replacedId !== undefined && replacedId !== restored.physicalId;
  // Absent rather than `{}`, the deploy engine's shape for a replaced resource
  // that reported no attributes.
  const { attributes: _removedResourceAttributes, ...withoutAttributes } = restored;
  return {
    ...(returned === undefined && idChanged ? withoutAttributes : restored),
    ...(replacedId !== undefined && { physicalId: replacedId }),
    ...(movedId !== undefined && { physicalId: movedId }),
    ...(result.effectiveProperties && {
      properties: copyClaimingProviderBag(result.effectiveProperties),
    }),
    ...(returned !== undefined && {
      // go-to-k/cdkd#6655: an in-place revert keeps the recorded identity id.
      attributes: result.wasReplaced
        ? { ...returned }
        : keepRecordedIdentity(
            restored.resourceType,
            restored.attributes,
            {
              ...restored.attributes,
              ...returned,
            },
            onDiffering
          ),
    }),
  };
}

/**
 * The `properties` override to merge into the state record rebuilt after the
 * reverse-replacement replay-CREATE (issue #1682) — the create-side twin of
 * {@link recordAfterRollbackUpdate}.
 *
 * The bag handed to `create()` on both arms of that path IS `prev.properties`,
 * so — exactly as on the UPDATE side — a returned `effectiveProperties` is its
 * complete replacement and no per-key delta is needed. Without this the arm
 * rebuilt the record from `prev.properties` unconditionally, so a provider that
 * deliberately SUBSTITUTED a malformed block on a replay (the `replayWarn`
 * downgrade of issue #1544) announced the substitution into a void and the
 * phantom drift it exists to close survived the rollback.
 *
 * Falls back to the restored record's own `properties` when the provider
 * reported nothing — the pre-#1682 behavior — rather than blanking the record.
 * An empty object is a legitimate COMPLETE answer (a provider that sent
 * nothing), so the gate is an explicit PRESENCE test rather than truthiness —
 * matching the `??` the contract in `.claude/rules/providers.md` prescribes,
 * and saying so at the one place a future reader would otherwise have to
 * re-derive that `{}` must not fall back.
 *
 * Applied on the name-idempotent ADOPT path too (`adoptedLiveNewResource`).
 * That arm's warning says state records "the pre-replacement properties", and
 * it still does: a substitution repairs an unusable field of that same
 * pre-replacement bag, it does not swap in the new generation's values.
 */
export function recordedPropertiesAfterReplayCreate(
  restored: Omit<ResourceState, 'observedProperties'>,
  result: ResourceCreateResult
): ResourceState['properties'] {
  // The PROVIDER's bag is copied at the TOP LEVEL, so the record does not
  // alias the object a provider is free to keep mutating after handing it
  // back. Nested values stay shared — the same shallow-copy bound
  // `recordAfterRollbackUpdate` has; deep-cloning here would diverge from it
  // for a hazard neither has ever hit. The fallback deliberately passes
  // `restored.properties` through BY REFERENCE — that is cdkd's own state
  // object and is exactly what the pre-#1682 spread of `prevRecord` already
  // put on the record, so copying it would be a behavior change smuggled in
  // under a no-op.
  return result.effectiveProperties === undefined
    ? restored.properties
    : copyClaimingProviderBag(result.effectiveProperties);
}

/**
 * The top-level copy both record builders take of a provider's
 * `effectiveProperties`, carrying the provider's same-generation mark onto it
 * (go-to-k/cdkd#5056) and marking it leaf-certified (go-to-k/cdkd#5063): any
 * provider bag a replay is handed back was built from the journal this replay
 * re-resolved, as `propertiesToRecord` marks the deploy's.
 * `redactRollbackRecord` states the redaction claim from either mark. A plain
 * spread would drop them.
 */
function copyClaimingProviderBag(properties: Record<string, unknown>): Record<string, unknown> {
  const copy = markLeafCertifiedBag({ ...properties });
  return isSameGenerationBag(properties) ? markSameGenerationBag(copy) : copy;
}

/**
 * go-to-k/cdkd#7632: {@link createWithRollbackRetry}'s INNER loop alone, around
 * a replay re-create's read-side pre-flight (`refuseCreateAfterReads`), before
 * the new resource is deleted: a throttle or a 5xx on one of its reads retries
 * as the create's would. The outer collision loop waits for a name the delete
 * released, which nothing has deleted yet. Single-shot for a provider that
 * opts out of the outer retry, as the create is.
 */
export async function preflightWithRollbackRetry(
  provider: ResourceProvider,
  preflight: () => Promise<void>,
  logicalId: string,
  logger: RollbackExecutorContext['logger'],
  isInterrupted: (() => boolean) | undefined,
  /** The op's masker (`createOpMasker`) for the retry lines. */
  mask: MaskerFn
): Promise<void> {
  if (provider.disableOuterRetry) return await preflight();
  await withRetry(preflight, safe(logicalId), {
    logger: createMaskedRetryLogger(logger, mask),
    ...(isInterrupted && {
      isInterrupted,
      onInterrupted: () =>
        new Error("Rollback interrupted while retrying the replay re-create's pre-flight"),
    }),
  });
}

/**
 * go-to-k/cdkd#7726: the record a force-revert writes. The revert updated
 * `current.physicalId` in place, so that is the id it records, never the
 * journaled `previousState`'s when the two differ: once a rollback re-created
 * the copy that op deleted, `prev.physicalId` names a resource AWS no longer
 * holds, and recording it leaves the live copy named by nothing.
 */
export function restoredOnUpdatedId(prev: ResourceState, current: ResourceState): ResourceState {
  // The attributes too: the old copy's (an ARN on its deleted id) describe
  // nothing AWS holds; the updated copy's are what the revert left.
  return prev.physicalId === current.physicalId
    ? prev
    : { ...prev, physicalId: current.physicalId, attributes: current.attributes ?? {} };
}
