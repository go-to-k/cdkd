import {
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../../deployment/resource-deadline.js';
import { safeMsg } from '../../utils/display-safe.js';
import { isRecreateRetryableError } from '../../deployment/retryable-errors/name-collision.js';
import {
  isRetryableTransientError,
  retryClassificationText,
} from '../../deployment/retryable-errors/transient.js';
import { createRestoresDeleted, deployStopCause } from '../deferred-readiness.js';
import { handlerVerdict, waitUnlessInterrupted } from './handler-settle.js';
import { mayHaveMadeResource } from './shared.js';
import { markAppliedOnFailure } from './failed-update-marks.js';
import { sendPastRunningOperation } from './running-operation.js';
import { underReportedKeys } from '../readback-key-aliases.js';
import { unsettledWithoutNeverApplied } from '../write-only-kept-immutable.js';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';

/**
 * Re-sending the same patch is safe: applied parts are no-ops. A rollback revert has its own
 * re-send.
 */
export const CONFLICT_RESEND_DELAYS_MS: readonly number[] = [30_000, 60_000, 60_000, 60_000];

/**
 * The waits measured in CloudFormation, which then fails the create too (#9927).
 * cfn-verdict: create-conflict-resend
 */
export const CREATE_CONFLICT_RESEND_DELAYS_MS: readonly number[] = [
  4_000, 8_000, 17_000, 35_000, 69_000,
];

/** Kept before the resource deadline, so a create is not sent too late to record its request. */
const CREATE_SEND_ROOM_MS = 15_000;

export const CONFLICT_RESEND_WINDOW_MS = 15 * 60_000;

export function isUpdateResourceConflict(error: unknown): boolean {
  return handlerVerdict(error, 'UPDATE')?.ccErrorCode === 'ResourceConflict';
}

/**
 * A create refused while another operation runs, such as an AppConfig deployment in a busy
 * environment. One that names a resource may have made it, and one the engine retries has its own
 * budget: neither is sent again here.
 */
export function isCreateRefusedByConflict(error: unknown): boolean {
  const verdict = handlerVerdict(error, 'CREATE');
  if (verdict?.ccErrorCode !== 'ResourceConflict' || mayHaveMadeResource(verdict)) return false;
  const text = retryClassificationText(error);
  return !isRetryableTransientError(error, text) && !isRecreateRetryableError(text, error);
}

export interface ConflictResendOptions {
  readonly logicalId: string;
  readonly sleep: (ms: number) => Promise<void>;
  readonly info: (message: string) => void;
  /** Without it, the call is an update. */
  readonly create?: { readonly resourceType: string };
}

export async function resendOnConflict<T>(
  attempt: () => Promise<T>,
  options: ConflictResendOptions
): Promise<T> {
  const { logicalId, create } = options;
  const delays = create ? CREATE_CONFLICT_RESEND_DELAYS_MS : CONFLICT_RESEND_DELAYS_MS;
  const isConflict = create ? isCreateRefusedByConflict : isUpdateResourceConflict;
  const room = create ? CREATE_SEND_ROOM_MS : 0;
  // Once the deploy has failed, only a rollback's re-create still goes.
  const stopped = (): boolean =>
    create !== undefined &&
    deployStopCause(logicalId, create.resourceType) !== undefined &&
    !createRestoresDeleted(logicalId, create.resourceType);
  let since: number | undefined;
  let lastRefusal: unknown;
  for (let resend = 0; ; resend++) {
    throwIfDeadlineExpired(lastRefusal);
    try {
      return await attempt();
    } catch (error) {
      lastRefusal = error;
      since ??= Date.now();
      const delay = delays[resend];
      if (
        delay === undefined ||
        !isConflict(error) ||
        Date.now() - since >= CONFLICT_RESEND_WINDOW_MS ||
        enclosingDeadlineRemainingMs() <= delay + room
      ) {
        throw error;
      }
      options.info(
        create
          ? safeMsg`  ${logicalId} was not created: another operation is in progress (Cloud Control ResourceConflict); ` +
              `re-sending the create after a wait`
          : safeMsg`  ${logicalId} has not settled from this update (Cloud Control ResourceConflict); ` +
              `re-sending it after a wait`
      );
      const waited = await waitUnlessInterrupted(
        async (ms) => {
          if (stopped()) throw error;
          await options.sleep(ms);
        },
        delay,
        `waiting to re-send the ${create ? 'create' : 'update'} of ${logicalId}`
      );
      if (!waited || stopped() || enclosingDeadlineRemainingMs() <= room) throw error;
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
      () =>
        ctx === undefined
          ? this.updateOnce(...args)
          : markAppliedOnFailure(this.updateOnce(...args), ctx),
      { logicalId, resourceType, operation: 'UPDATE' },
      waits
    );
  if (context?.markUnsettled === undefined) return once();
  const info = (message: string) => this.logger.info(message);
  return resendOnConflict(once, { logicalId, sleep: (ms) => this.sleep(ms), info });
}
