import {
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../../deployment/resource-deadline.js';
import { safeMsg } from '../../utils/display-safe.js';
import { CloudControlOperationFailedError } from './shared.js';
import { waitUnlessInterrupted } from './handler-settle.js';
import { sendPastRunningOperation } from './running-operation.js';
import { underReportedKeys } from '../readback-key-aliases.js';
import { unsettledWithoutNeverApplied } from '../write-only-kept-immutable.js';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';

/**
 * Re-sending the same patch is safe: applied parts are no-ops. Deploy updates only; rollback
 * revert has its own re-send.
 */
export const CONFLICT_RESEND_DELAYS_MS: readonly number[] = [30_000, 60_000, 60_000, 60_000];

export const CONFLICT_RESEND_WINDOW_MS = 15 * 60_000;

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

export async function resendUpdateOnConflict<T>(
  attempt: () => Promise<T>,
  options: ConflictResendOptions
): Promise<T> {
  let since: number | undefined;
  let lastRefusal: unknown;
  for (let resend = 0; ; resend++) {
    throwIfDeadlineExpired(lastRefusal);
    try {
      return await attempt();
    } catch (error) {
      lastRefusal = error;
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

export function updateWithConflictResend(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  requested: Record<string, unknown>,
  recorded: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  // A revert's bags come from the read, which spells a key as the record declares it.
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
  // A dropped mark's live-read previous side lacks write-only keys; mark them unchanged or they
  // are re-added as changed.
  const dropped = [...(unsettled ?? [])].filter((key) => kept?.has(key) !== true);
  const previous =
    dropped.length === 0
      ? previousProperties
      : { ...previousProperties, ...Object.fromEntries(dropped.map((k) => [k, properties[k]])) };
  const args = [logicalId, physicalId, resourceType, properties, previous, ctx] as const;
  const waits = context?.runningOperationWaits ?? { count: 0 };
  const once = () =>
    sendPastRunningOperation(
      this,
      () => this.updateOnce(...args),
      { logicalId, resourceType, operation: 'UPDATE' },
      waits
    );
  if (context?.markUnsettled === undefined) return once();
  const info = (message: string) => this.logger.info(message);
  return resendUpdateOnConflict(once, { logicalId, sleep: (ms) => this.sleep(ms), info });
}
