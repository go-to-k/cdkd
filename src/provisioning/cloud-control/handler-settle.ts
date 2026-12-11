import { CloudControlOperationFailedError } from './shared.js';
import { isWaitAbandonedError } from '../wait-abandoned.js';
import { startInterruptWatch, type InterruptWatch } from '../interrupt-watch.js';

/**
 * Cloud Control handler verdicts on a resource that has not SETTLED yet, and
 * the waits cdkd puts between re-sends of a request a handler refused that
 * way (go-to-k/cdkd#8063).
 *
 * Every member of `@aws-sdk/client-cloudcontrol`'s `HandlerErrorCode` is in
 * exactly one of the two sets below (`handler-settle-8063.test.ts` walks the
 * enum, so a member AWS adds fails there until it is classified).
 */

/**
 * Codes a handler can report while the resource is still in an earlier
 * operation of its own: re-sending the request later can succeed.
 *
 * `InvalidRequest` is here on MEASUREMENT, not by its name: VPC Lattice's
 * refusal of a target group delete while it is still `CREATE_IN_PROGRESS`
 * ("Invalid resource status for this operation") carries it. A permanent
 * `InvalidRequest` (a resource still in use) only costs the bounded re-sends.
 */
export const SETTLING_HANDLER_ERROR_CODES: ReadonlySet<string> = new Set([
  'InvalidRequest',
  'ResourceConflict',
  'NotStabilized',
  'GeneralServiceException',
  'ServiceInternalError',
  'InternalFailure',
  'ServiceTimeout',
  'NetworkFailure',
  'Throttling',
]);

/**
 * Codes no wait clears: the caller's credentials or permissions, a quota, an
 * existing or missing resource, an immutable property. Re-sending them only
 * delays the same verdict.
 */
export const FINAL_HANDLER_ERROR_CODES: ReadonlySet<string> = new Set([
  'AccessDenied',
  'InvalidCredentials',
  'UnauthorizedTaggingOperation',
  'ServiceLimitExceeded',
  'AlreadyExists',
  'NotFound',
  'NotUpdatable',
]);

/** The Cloud Control handler verdict `error` carries for `operation`, or undefined. */
function handlerVerdict(
  error: unknown,
  operation: string
): CloudControlOperationFailedError | undefined {
  if (isWaitAbandonedError(error)) return undefined;
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (current instanceof CloudControlOperationFailedError) {
      return current.ccOperation === operation ? current : undefined;
    }
    current = current.cause;
  }
  return undefined;
}

/**
 * The handler refused a DELETE with a code that can mean "not settled yet"
 * (a code it did not set counts: the handler said nothing final). A throw
 * before AWS was asked, an abandoned wait and a final code are not.
 */
export function isSettlingDeleteRefusal(error: unknown): boolean {
  const verdict = handlerVerdict(error, 'DELETE');
  if (verdict === undefined) return false;
  const code = verdict.ccErrorCode;
  return code === undefined || !FINAL_HANDLER_ERROR_CODES.has(code);
}

/**
 * go-to-k/cdkd#8063: the handler ACCEPTED the delete and gave up waiting for
 * it (`NotStabilized`, "Exceeded attempts to wait"): the service goes on
 * deleting. Measured on `AWS::VpcLattice::TargetGroup` (us-east-1,
 * 2026-12-11): 2 of 5 Cloud Control deletes failed this way after 4-10 s,
 * the target group read `DELETE_IN_PROGRESS`, and the same delete sent again
 * succeeded. A CloudFormation stack delete of the same template ended
 * `DELETE_FAILED` on this verdict too (measured), and a second `delete-stack`
 * then succeeded; re-sending turns that manual step into the destroy the user
 * asked for.
 */
export function isUnsettledDeleteFailure(error: unknown): boolean {
  return handlerVerdict(error, 'DELETE')?.ccErrorCode === 'NotStabilized';
}

/** Re-sends of a `NotStabilized` delete, and the wait before each. */
export const UNSETTLED_DELETE_RESENDS = 3;
export const UNSETTLED_DELETE_DELAY_MS = 10_000;
/**
 * No re-send is scheduled once this long has passed since the first
 * `NotStabilized` of a resource: each verdict comes after the handler's own
 * wait W (about 5 min on a slow type, `replay-retry.ts`), so the count alone
 * could stretch one delete far past it; the rollback's revert re-send has the
 * same window.
 */
export const UNSETTLED_DELETE_WINDOW_MS = 15 * 60_000;

/**
 * The re-send budget is per RESOURCE, not per `delete()` call: a caller that
 * retries `delete()` itself (the remnant cleanup in `create.ts`, the engine,
 * `cdkd destroy` and rollback delete retries on another transient error in
 * between) shares it, so the window is never nested. The bound is that one
 * budget ({@link UNSETTLED_DELETE_RESENDS} re-sends, each after W) plus one
 * send per outer call of `delete()`, whose count the caller sets. One call
 * takes at most min(4W + 30 s, 2W + 15 min + 10 s): about 20 min at the
 * measured W = 5 min, inside the default 30 min resource timeout, but past
 * it once W exceeds about 7.5 min. A slow type gets a wider timeout of its
 * own (`slowCcOperationTimeoutMs`, read by `resource-budget.ts` and the
 * destroy runner); where it does not, the timeout ends the delete first, as
 * it always has. The key carries the region (one stack name can live in two
 * regions of one run) but not the account: one process deleting a
 * name-identified type in several accounts shares a budget, which only
 * leaves fewer re-sends, never fewer than before go-to-k/cdkd#8063 (none).
 * A resource seen gone forgets its budget
 * ({@link forgetUnsettledDeleteBudget}), so a later copy under the same name
 * starts afresh; a budget left unused for twice the window does too. One
 * `delete()` also stops at {@link UNSETTLED_DELETE_RESENDS} on its own, so a
 * reset can never extend a call.
 */
const unsettledBudgets = new Map<string, { resends: number; since: number; last: number }>();

/**
 * Take one `NotStabilized` re-send of `resourceType` `physicalId` from its
 * shared budget; false once the count or the window is spent.
 */
export function takeUnsettledDeleteResend(
  resourceType: string,
  physicalId: string,
  region: string
): boolean {
  const key = `${resourceType}\0${physicalId}\0${region}`;
  const now = Date.now();
  let budget = unsettledBudgets.get(key);
  if (budget === undefined || now - budget.last >= 2 * UNSETTLED_DELETE_WINDOW_MS) {
    budget = { resends: 0, since: now, last: now };
    unsettledBudgets.set(key, budget);
  }
  budget.last = now;
  if (
    budget.resends >= UNSETTLED_DELETE_RESENDS ||
    now - budget.since >= UNSETTLED_DELETE_WINDOW_MS
  ) {
    return false;
  }
  budget.resends++;
  return true;
}

/** Forget the budgets of `resourceType` `physicalId` in every region: it is gone. */
export function forgetUnsettledDeleteBudget(resourceType: string, physicalId: string): void {
  if (unsettledBudgets.size === 0) return;
  const prefix = `${resourceType}\0${physicalId}\0`;
  for (const key of [...unsettledBudgets.keys()]) {
    if (key.startsWith(prefix)) unsettledBudgets.delete(key);
  }
}

/** Forget every budget (tests: one resource id across cases). */
export function resetUnsettledDeleteBudgetsForTests(): void {
  unsettledBudgets.clear();
}

/**
 * Sleep `ms` in one-second slices, stopping early on a Ctrl-C (the shared
 * interrupt watch, `interrupt-watch.ts`). True when the whole wait ran.
 */
export async function sleepUnlessInterrupted(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  watch: InterruptWatch
): Promise<boolean> {
  for (let slept = 0; slept < ms; slept += 1_000) {
    if (watch.isInterrupted()) return false;
    await sleep(Math.min(1_000, ms - slept));
  }
  return !watch.isInterrupted();
}

/**
 * {@link sleepUnlessInterrupted} under a watch of its own, for a caller with
 * none in scope (the latch is sticky, so a Ctrl-C seen earlier still counts).
 */
export async function waitUnlessInterrupted(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  what: string
): Promise<boolean> {
  const watch = startInterruptWatch(what);
  try {
    return await sleepUnlessInterrupted(sleep, ms, watch);
  } finally {
    watch.dispose();
  }
}

/**
 * The Cloud Control client's region, or undefined when it cannot be read: a
 * caller deciding on a re-send inside a `catch` must never replace the error
 * it holds with this one (go-to-k/cdkd#8063).
 */
export async function regionOrUndefined(client: {
  config: { region: () => Promise<string> };
}): Promise<string | undefined> {
  try {
    const region = await client.config.region();
    return typeof region === 'string' && region !== '' ? region : undefined;
  } catch {
    return undefined;
  }
}
