import { enclosingDeadlineRemainingMs } from '../../deployment/resource-deadline.js';
import { safeMsg } from '../../utils/display-safe.js';
import { CloudControlOperationFailedError } from './shared.js';
import { waitUnlessInterrupted } from './handler-settle.js';
import { underReportedKeys } from '../readback-key-aliases.js';
import { unsettledWithoutNeverApplied } from '../write-only-kept-immutable.js';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';

/**
 * go-to-k/cdkd#8748: a deploy's Cloud Control UPDATE whose handler applied
 * part of the patch and then failed `ResourceConflict` because the resource
 * was busy with that very change is sent again once it settles.
 *
 * Measured on a SQL Server `AWS::RDS::DBInstance` (us-east-1): a patch
 * removing `AdditionalStorageVolumes` failed `ResourceConflict` ("Database
 * instance is not in available state.") with the volume already deleted and
 * the instance `backing-up`; the same patch sent again after the instance
 * returned to `available` succeeded. CloudFormation completed the same removal.
 * `ResourceConflict` is the handler contract's "the resource is temporarily
 * unavailable to be acted upon", so the re-send is for every type. The re-run
 * sends the same patch (record against template), and Cloud Control applies
 * it onto the model it reads: what the first send applied reads back as the
 * desired value, so applying it again is a no-op (measured on the volume
 * removal). The identifier is the one the update was called with: a first
 * send that also moved it (#8695) and then conflicted is re-sent to the old
 * one, and that send's NotFound is surfaced. The rollback's revert re-sends the same way
 * (`rollback-executor/replay-retry.ts`), so this runs only for the deploy's
 * in-place update (the one that sets `markUnsettled`), never nested in it.
 */
export const CONFLICT_RESEND_DELAYS_MS: readonly number[] = [30_000, 60_000, 60_000, 60_000];

/** No re-send is scheduled once this long has passed since the first failure. */
export const CONFLICT_RESEND_WINDOW_MS = 15 * 60_000;

/** Whether `error` is a Cloud Control UPDATE its handler failed `ResourceConflict`. */
export function isUpdateResourceConflict(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (current instanceof CloudControlOperationFailedError) {
      return current.ccOperation === 'UPDATE' && current.ccErrorCode === 'ResourceConflict';
    }
    current = current.cause;
  }
  return false;
}

export interface ConflictResendOptions {
  readonly logicalId: string;
  readonly sleep: (ms: number) => Promise<void>;
  readonly info: (message: string) => void;
}

/** Run `attempt`, re-running it after a wait while it fails {@link isUpdateResourceConflict}. */
export async function resendUpdateOnConflict<T>(
  attempt: () => Promise<T>,
  options: ConflictResendOptions
): Promise<T> {
  let since: number | undefined;
  for (let resend = 0; ; resend++) {
    try {
      return await attempt();
    } catch (error) {
      since ??= Date.now();
      const delay = CONFLICT_RESEND_DELAYS_MS[resend];
      if (
        delay === undefined ||
        !isUpdateResourceConflict(error) ||
        Date.now() - since >= CONFLICT_RESEND_WINDOW_MS ||
        enclosingDeadlineRemainingMs() <= delay
      ) {
        throw error;
      }
      options.info(
        safeMsg`  ${options.logicalId} has not settled from this update (Cloud Control ResourceConflict); ` +
          `re-sending it after a wait`
      );
      const waited = await waitUnlessInterrupted(
        options.sleep,
        delay,
        `waiting to re-send the update of ${options.logicalId}`
      );
      if (!waited) throw error;
    }
  }
}

/**
 * `CloudControlProvider.update`: `update()` (`update.ts`), re-run on a
 * `ResourceConflict` on the deploy's in-place update only, the one that sets
 * `markUnsettled`. An old record's unsettled mark on a create input no update
 * applies is dropped first (go-to-k/cdkd#8749, `write-only-kept-immutable.ts`).
 */
export function updateWithConflictResend(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  requested: Record<string, unknown>,
  recorded: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  // go-to-k/cdkd#8848: a revert's two bags come from the read, which names a key
  // as the record declares it; the read model and its patches use AWS's name.
  const reverting = context?.desiredFromAwsReadback === true;
  const properties = reverting ? underReportedKeys(resourceType, requested) : requested;
  const previousProperties = reverting ? underReportedKeys(resourceType, recorded) : recorded;
  const unsettled = context?.unsettledProperties;
  const kept = unsettledWithoutNeverApplied(
    resourceType,
    unsettled,
    properties,
    previousProperties,
    context?.unsettledRecordedValues
  );
  const ctx =
    kept === unsettled
      ? context
      : { ...context, unsettledProperties: kept?.size ? kept : undefined };
  // go-to-k/cdkd#8750: a dropped mark's previous side came from the live read,
  // which lacks a write-only key, so the #809 strip would re-add it as changed.
  // It is unchanged against the record: the previous side says so.
  const dropped = [...(unsettled ?? [])].filter((key) => kept?.has(key) !== true);
  const previous =
    dropped.length === 0
      ? previousProperties
      : { ...previousProperties, ...Object.fromEntries(dropped.map((k) => [k, properties[k]])) };
  const args = [logicalId, physicalId, resourceType, properties, previous, ctx] as const;
  // Through `updateOnce`: gen-update-wrap-coverage follows `this.x()` into update.ts.
  if (context?.markUnsettled === undefined) return this.updateOnce(...args);
  const info = (message: string) => this.logger.info(message);
  const once = () => this.updateOnce(...args);
  return resendUpdateOnConflict(once, { logicalId, sleep: (ms) => this.sleep(ms), info });
}
