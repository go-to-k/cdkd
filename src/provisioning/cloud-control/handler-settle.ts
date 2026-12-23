import { CloudControlOperationFailedError } from './shared.js';
import { isWaitAbandonedError } from '../wait-abandoned.js';
import { ccPollCapMs } from '../slow-cc-operation-timeouts.js';
import { startInterruptWatch, type InterruptWatch } from '../interrupt-watch.js';

/**
 * Every HandlerErrorCode must be in exactly one of SETTLING_HANDLER_ERROR_CODES and
 * FINAL_HANDLER_ERROR_CODES.
 */

/**
 * InvalidRequest is here by measurement: VPC Lattice returns it while a target group is still
 * CREATE_IN_PROGRESS.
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

export const FINAL_HANDLER_ERROR_CODES: ReadonlySet<string> = new Set([
  'AccessDenied',
  'InvalidCredentials',
  'UnauthorizedTaggingOperation',
  'ServiceLimitExceeded',
  'AlreadyExists',
  'NotFound',
  'NotUpdatable',
]);

export function handlerVerdict(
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

export function isSettlingDeleteRefusal(error: unknown): boolean {
  const verdict = handlerVerdict(error, 'DELETE');
  if (verdict === undefined) return false;
  const code = verdict.ccErrorCode;
  return code === undefined || !FINAL_HANDLER_ERROR_CODES.has(code);
}

/** NotStabilized on delete: the service keeps deleting, and re-sending the same delete succeeds. */
export function isUnsettledDeleteFailure(error: unknown): boolean {
  return handlerVerdict(error, 'DELETE')?.ccErrorCode === 'NotStabilized';
}

export const UNSETTLED_DELETE_RESENDS = 3;
export const UNSETTLED_DELETE_DELAY_MS = 10_000;
export const UNSETTLED_DELETE_WINDOW_MS = 15 * 60_000;

/**
 * Budget is per resource, not per delete() call, so outer retries never nest the window. Keyed by
 * region, not account.
 */
const unsettledBudgets = new Map<string, { resends: number; since: number; last: number }>();

export function takeUnsettledDeleteResend(
  resourceType: string,
  physicalId: string,
  region: string
): boolean {
  const key = `${resourceType}\0${physicalId}\0${region}`;
  const now = Date.now();
  let budget = unsettledBudgets.get(key);
  // A re-sent delete may itself poll for the whole cap before it fails again.
  const staleMs =
    UNSETTLED_DELETE_WINDOW_MS + ccPollCapMs(resourceType, 'DELETE', UNSETTLED_DELETE_WINDOW_MS);
  if (budget === undefined || now - budget.last >= staleMs) {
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

export function forgetUnsettledDeleteBudget(resourceType: string, physicalId: string): void {
  if (unsettledBudgets.size === 0) return;
  const prefix = `${resourceType}\0${physicalId}\0`;
  for (const key of [...unsettledBudgets.keys()]) {
    if (key.startsWith(prefix)) unsettledBudgets.delete(key);
  }
}

export function resetUnsettledDeleteBudgetsForTests(): void {
  unsettledBudgets.clear();
}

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

/** Never throws: a caller inside `catch` must not replace the error it holds. */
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
