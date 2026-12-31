import { safeMsg } from '../../../utils/display-safe.js';
import type { Logger } from '../../../types/config.js';
import {
  deadlineRetrySleep,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { waitReads } from '../../status-read-again.js';

export const PROTECTION_FLIP_RETRY_WAIT_MS = 10 * 60_000;

export const FINAL_SNAPSHOT_SETTLE_WAIT_MS = 15 * 60_000;

export const FINAL_SNAPSHOT_COMPENSATION_MARGIN_MS = 60_000;

export const FLIP_TRANSITION_GRACE_MS = 30_000;

export interface FlipSettleReading {
  readonly deletionProtection: boolean | undefined;
  readonly status: string | undefined;
}

export interface FlipSettleOptions {
  readonly noun: 'cluster' | 'instance';
  readonly label: string;
  readonly logicalId: string;
  readonly read: () => Promise<FlipSettleReading | undefined>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly logger: Logger;
  readonly remainingMs: number;
  readonly maxWaitMs?: number;
}

/**
 * The resource deadline does not cancel this wait; outliving it would leave deletion protection
 * off.
 */
function finalSnapshotWaitBudgetMs(opts: FlipSettleOptions): number {
  const budgetMs = Math.min(
    opts.maxWaitMs ?? FINAL_SNAPSHOT_SETTLE_WAIT_MS,
    opts.remainingMs - FINAL_SNAPSHOT_COMPENSATION_MARGIN_MS
  );
  if (budgetMs <= 0) {
    throw new Error(
      `--remove-protection turned DeletionProtection off, but the resource timeout leaves no time to wait for the ${opts.noun} to return to 'available', which the final snapshot its DeletionPolicy asks for needs. The delete was not sent and the guard is put back; re-run the destroy with a longer --resource-timeout`
    );
  }
  return budgetMs;
}

/** Deny list on purpose: a status AWS adds later is waited out rather than failed. */
const TERMINAL_DB_STATUSES: ReadonlySet<string> = new Set([
  'deleting',
  'failed',
  'stopped',
  'storage-full',
  'insufficient-capacity',
  'restore-error',
]);

/** Usable for operations though not `available`, and can last hours. */
const PROCEED_DB_STATUSES: ReadonlySet<string> = new Set([
  'storage-optimization',
  'storage-initialization',
]);

export function isProceedDbStatus(status: string | undefined): boolean {
  return status === 'available' || (status !== undefined && PROCEED_DB_STATUSES.has(status));
}

export function isTerminalDbStatus(status: string | undefined): boolean {
  if (status === undefined) return false;
  return (
    TERMINAL_DB_STATUSES.has(status) ||
    status.startsWith('inaccessible-') ||
    status.startsWith('incompatible-') ||
    status.endsWith('-failed')
  );
}

/**
 * Recovers once the KMS key is usable again, so deploy waits keep polling; delete paths treat it
 * as terminal.
 */
export function isTerminalDbWaitStatus(status: string | undefined): boolean {
  return status !== 'inaccessible-encryption-credentials-recoverable' && isTerminalDbStatus(status);
}

/** Right after the flip AWS can read `available` before `modifying` surfaces. */
export async function waitForFlipToSettleBeforeFinalSnapshot(
  opts: FlipSettleOptions
): Promise<void> {
  const budgetMs = finalSnapshotWaitBudgetMs(opts);
  await settleBeforeFinalSnapshot(opts, Date.now(), budgetMs);
}

async function settleBeforeFinalSnapshot(
  opts: FlipSettleOptions,
  startTime: number,
  budgetMs: number
): Promise<void> {
  const { noun, label, logicalId } = opts;
  let delay = 5_000;
  let graceSleptMs = 0;
  let sawOff = false;
  let sawTransitional = false;
  const reads = waitReads(opts.logger, `${label} ${logicalId}`, 'ends-on-interrupt');
  for (;;) {
    const read = await reads.answer(opts.read);
    if (read && read.value === undefined) return;
    const current = read?.value ?? { deletionProtection: undefined, status: undefined };
    const terminal = isTerminalDbStatus(current.status);
    const operational = current.status !== 'available' && isProceedDbStatus(current.status);
    if (read && !isProceedDbStatus(current.status) && !terminal) sawTransitional = true;
    if (current.deletionProtection === false) sawOff = true;
    if (current.deletionProtection === false && (terminal || operational)) return;
    if (current.deletionProtection === true && terminal) {
      throw new Error(
        `--remove-protection turned DeletionProtection off, but the ${noun} still reads it ON in status '${current.status ?? 'unknown'}', which does not change on its own, and the final snapshot its DeletionPolicy asks for needs it 'available'. The delete was not sent and the guard is put back; re-run the destroy once the ${noun} is 'available'`
      );
    }
    const settled = current.deletionProtection === false && current.status === 'available';
    const inGrace = !sawTransitional && graceSleptMs < FLIP_TRANSITION_GRACE_MS;
    if (settled && !inGrace) return;
    const step = inGrace ? Math.min(delay, FLIP_TRANSITION_GRACE_MS - graceSleptMs) : delay;
    if (Date.now() - startTime + step >= budgetMs) {
      if (settled) return;
      if (
        current.deletionProtection === false &&
        current.status !== undefined &&
        current.status !== 'modifying'
      ) {
        return;
      }
      break;
    }
    opts.logger.debug(
      safeMsg`${label} ${logicalId}: waiting for the DeletionProtection change to settle before the final snapshot (status ${current.status ?? 'unknown'})`
    );
    await opts.sleep(step);
    if (sawOff) graceSleptMs += step;
    delay = Math.min(delay * 2, 10_000);
  }
  throw new Error(
    `--remove-protection turned DeletionProtection off, but the ${noun} did not return to 'available' within ${Math.max(1, Math.round(budgetMs / 60_000))} minutes${reads.note()}, and the final snapshot its DeletionPolicy asks for needs it. The delete was not sent and the guard is put back; re-run the destroy once the ${noun} is 'available'`
  );
}

/**
 * Match the message too: the same fault class carries the member refusal, which must stay
 * terminal.
 */
export function isFinalSnapshotNotAvailableRefusal(error: unknown, stateFault: string): boolean {
  if (!(error instanceof Error) || error.name !== stateFault) return false;
  return /(?:isn't|is not|isn’t) (?:currently )?in (?:the )?available state/i.test(error.message);
}

export async function deleteAfterProtectionFlipWithFinalSnapshot(
  opts: FlipSettleOptions & {
    readonly stateFault: string;
    readonly send: () => Promise<unknown>;
  }
): Promise<void> {
  const budgetMs = finalSnapshotWaitBudgetMs(opts);
  const startTime = Date.now();
  await settleBeforeFinalSnapshot(opts, startTime, budgetMs);
  let delay = 5_000;
  let refusals = 0;
  let lastRefusal: unknown;
  const reads = waitReads(opts.logger, `${opts.label} ${opts.logicalId}`, 'ends-on-interrupt');
  for (;;) {
    // No resend once the deadline fired during the read.
    throwIfDeadlineExpired(lastRefusal);
    try {
      await opts.send();
      return;
    } catch (error) {
      if (!isFinalSnapshotNotAvailableRefusal(error, opts.stateFault)) throw error;
      lastRefusal = error;
      refusals += 1;
      opts.logger.debug(
        safeMsg`${opts.label} ${opts.logicalId}: final-snapshot delete refused as not 'available' (refusal ${String(refusals)}); waiting for it to return to 'available' before retrying`
      );
      for (;;) {
        if (Date.now() - startTime + delay >= budgetMs) throw error;
        await deadlineRetrySleep(delay, error, (ms) => opts.sleep(ms));
        delay = Math.min(delay * 2, 10_000);
        const read = await reads.answer(opts.read);
        if (read === undefined) continue;
        const current = read.value;
        if (current === undefined) break;
        if (current.deletionProtection === false && isProceedDbStatus(current.status)) break;
        if (current.deletionProtection === true || isTerminalDbStatus(current.status)) throw error;
      }
    }
  }
}
