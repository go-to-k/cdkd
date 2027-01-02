import type { Logger } from '../../types/config.js';
import { safeMsg } from '../../utils/display-safe.js';
import {
  isFinalSnapshotNotAvailableRefusal,
  isProceedDbStatus,
  isTerminalDbWaitStatus,
} from './deletion-protection-compensation.js';
import { deadlineRetrySleep, throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import { endWaitIfInterrupted } from '../interrupt-watch.js';
import { type OnInterrupt, waitReads } from '../status-read-again.js';

export const INSTANCE_MODIFY_RETRY_WAIT_MS = 30 * 60_000;

const DEADLINE_MARGIN_MS = 30_000;

/** The status can read `available` while RDS still refuses this. */
const PASSWORD_BEING_MODIFIED = /master user password is being modified/i;

function isPasswordBeingModifiedRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'InvalidDBInstanceStateFault' || error.name === 'InvalidDBClusterStateFault') &&
    PASSWORD_BEING_MODIFIED.test(error.message)
  );
}

/** Match the raw SDK error's wording: the same fault class carries refusals that no wait ends. */
export function isModifyNotAvailableRefusal(error: unknown): boolean {
  return (
    isPasswordBeingModifiedRefusal(error) ||
    isFinalSnapshotNotAvailableRefusal(error, 'InvalidDBInstanceStateFault') ||
    isFinalSnapshotNotAvailableRefusal(error, 'InvalidDBClusterStateFault') ||
    (error instanceof Error &&
      error.name === 'InvalidDBClusterStateFault' &&
      /(?:isn't|is not|isn’t) available for modification with status/i.test(error.message))
  );
}

export interface InstanceModifyRetryOptions {
  readonly send: () => Promise<unknown>;
  readonly readStatus: () => Promise<string | undefined>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly logger: Logger;
  readonly label: string;
  readonly subject?: 'instance' | 'cluster';
  readonly action?: string;
  readonly nounText?: string;
  readonly isRefusal?: (error: unknown) => boolean;
  /** For a call AWS takes in other states than `available`; undefined keeps the default. */
  readonly onStatus?: (status: string) => 'send' | 'wait' | undefined;
  readonly logicalId: string;
  readonly onInterrupt: OnInterrupt;
  readonly remainingMs: number;
  readonly maxWaitMs?: number;
  readonly command?: 'deploy' | 'destroy';
}

/**
 * A cluster update moves members to `modifying` after it returns. Sleep before each resend: the
 * status readback can lag.
 */
export async function modifyDbInstanceWhenAvailable(
  opts: InstanceModifyRetryOptions
): Promise<void> {
  const noun = opts.nounText ?? opts.subject ?? 'instance';
  const action = opts.action ?? 'update';
  const command = opts.command ?? 'deploy';
  const capMs = opts.maxWaitMs ?? INSTANCE_MODIFY_RETRY_WAIT_MS;
  const deadlineBound = opts.remainingMs - DEADLINE_MARGIN_MS < capMs;
  const budgetMs = deadlineBound ? opts.remainingMs - DEADLINE_MARGIN_MS : capMs;
  const startTime = Date.now();
  let delay = 5_000;
  const what = `${opts.label} ${opts.logicalId}`;
  const reads = waitReads(opts.logger, what, opts.onInterrupt);
  let refusals = 0;
  let lastStatus: string | undefined;
  let lastRefusal: unknown;
  for (;;) {
    // No resend once the deadline fired during the status read.
    throwIfDeadlineExpired(lastRefusal);
    try {
      await opts.send();
      return;
    } catch (error) {
      if (!(opts.isRefusal ?? isModifyNotAvailableRefusal)(error)) throw error;
      lastRefusal = error;
      const subject =
        opts.nounText !== undefined
          ? `the ${opts.nounText} is`
          : noun === 'cluster'
            ? 'the cluster is'
            : (error as Error).name === 'InvalidDBClusterStateFault'
              ? 'the instance or its cluster is'
              : 'the instance is';
      refusals += 1;
      opts.logger.debug(
        safeMsg`${opts.label} ${opts.logicalId}: ${action} refused as not 'available' (refusal ${String(refusals)}); waiting for it to return to 'available' before retrying`
      );
      for (;;) {
        if (Date.now() - startTime + delay >= budgetMs) {
          if (opts.isRefusal !== undefined) {
            throw new Error(
              `AWS kept refusing the ${action} as the ${noun} being busy, and cdkd stopped retrying after ${String(refusals)} ${refusals === 1 ? 'refusal' : 'refusals'}; it last read status '${lastStatus ?? 'unknown'}'${reads.note()}. Re-run the ${command} once the ${noun} has settled${deadlineBound ? ', or with a longer --resource-timeout' : ''}`,
              { cause: error }
            );
          }
          if (isPasswordBeingModifiedRefusal(error)) {
            throw new Error(
              `AWS refused the ${action} because it is still applying an earlier change of the master user password${reads.note()}; re-run the ${command} once the ${noun} has settled${deadlineBound ? ', or with a longer --resource-timeout' : ''}`,
              { cause: error }
            );
          }
          throw new Error(
            deadlineBound
              ? `AWS refused the ${action} because ${subject} not in the 'available' state, and the resource timeout leaves no more time to wait for it${reads.note()}; re-run the ${command} once the ${noun} is 'available', or with a longer --resource-timeout`
              : `AWS refused the ${action} because ${subject} not in the 'available' state, and it did not return to 'available' within ${String(Math.max(1, Math.round(capMs / 60_000)))} minutes${reads.note()}; re-run the ${command} once the ${noun} is 'available'`,
            { cause: error }
          );
        }
        await deadlineRetrySleep(delay, error, (ms) => opts.sleep(ms));
        delay = Math.min(delay * 2, 10_000);
        const read = await reads.answer(() => opts.readStatus());
        if (read === undefined) continue;
        if (opts.onInterrupt === 'ends-on-interrupt') endWaitIfInterrupted(what);
        const status = read.value;
        lastStatus = status;
        if (status === undefined || isProceedDbStatus(status)) break;
        const verdict = opts.onStatus?.(status);
        if (verdict === 'send') break;
        if (verdict === 'wait') continue;
        if (isTerminalDbWaitStatus(status)) {
          throw new Error(
            `AWS refused the ${action} because ${subject} not in the 'available' state, and it reads status '${status}', which does not end on its own; re-run the ${command} once the ${noun} is 'available'`,
            { cause: error }
          );
        }
      }
    }
  }
}
