import {
  AccessPointNotFound,
  DescribeAccessPointsCommand,
  DescribeBackupPolicyCommand,
  type EFSClient,
} from '@aws-sdk/client-efs';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  enclosingDeadlineRemainingMs,
  sleepWithinDeadline,
} from '../../../deployment/resource-deadline.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { failedReadNote, isTransientReadFailure } from '../../status-read-again.js';

export interface EfsSettleWaitOptions {
  readonly pollMs?: number;
  readonly maxPolls?: number;
}

export const EFS_SETTLE_POLL_MS = 1000;
export const EFS_SETTLE_POLLS = 300;
export const EFS_STALE_READ_GRACE_POLLS = 5;

// Failures the wait itself decides (terminal status, poll cap, deadline) are non-retryable: a
// retry would send the write again.
async function pollUntilSettled<T>(
  what: string,
  log: MaskedLogSinks,
  opts: EfsSettleWaitOptions,
  read: (poll: number) => Promise<T>,
  judge: (value: T, poll: number) => 'settled' | 'pending' | Error,
  describeLast: (value: T | undefined) => string
): Promise<void> {
  const pollMs = opts.pollMs ?? EFS_SETTLE_POLL_MS;
  const maxPolls = opts.maxPolls ?? EFS_SETTLE_POLLS;
  if (process.env['CDKD_NO_WAIT'] === 'true') {
    log.debug(`Skipping the wait for ${what} (CDKD_NO_WAIT=true)`);
    return;
  }
  const watch = startInterruptWatch(log.mask(what));
  let last: T | undefined;
  let unanswered: unknown;
  try {
    for (let poll = 1; poll <= maxPolls; poll++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      if (enclosingDeadlineRemainingMs() <= 0) {
        throw markNonRetryable(
          new Error(
            log.mask(
              `The resource timeout expired while waiting for ${what} (last status: ` +
                `${describeLast(last)})${failedReadNote(unanswered)}; the change is not confirmed`
            )
          )
        );
      }
      let verdict: 'settled' | 'pending' | Error = 'pending';
      try {
        last = await read(poll);
        unanswered = undefined;
        verdict = judge(last, poll);
      } catch (error) {
        if (!isTransientReadFailure(error)) throw error;
        unanswered = error;
        log.debug(
          `A read while waiting for ${what} was throttled or failed server-side; reading again`
        );
      }
      if (verdict === 'settled') return;
      if (verdict instanceof Error) throw markNonRetryable(verdict);
      if (poll === maxPolls) break;
      await sleepWithinDeadline(Math.max(0, Math.min(pollMs, enclosingDeadlineRemainingMs())));
    }
  } finally {
    watch.dispose();
  }
  throw markNonRetryable(
    new Error(
      log.mask(
        `Timed out waiting for ${what}: still ${describeLast(last)} after ` +
          `${(maxPolls * pollMs) / 1000} seconds${failedReadNote(unanswered)}; the change is not confirmed`
      )
    )
  );
}

export async function waitForAccessPointAvailable(
  client: EFSClient,
  logicalId: string,
  accessPointId: string,
  log: MaskedLogSinks,
  opts: EfsSettleWaitOptions = {}
): Promise<void> {
  await pollUntilSettled(
    `EFS AccessPoint ${logicalId} to read available`,
    log,
    opts,
    async (poll) => {
      try {
        const out = await client.send(
          new DescribeAccessPointsCommand({ AccessPointId: accessPointId })
        );
        return out.AccessPoints?.[0]?.LifeCycleState ?? 'absent';
      } catch (error) {
        const notFound =
          error instanceof AccessPointNotFound ||
          (error as { name?: string } | undefined)?.name === 'AccessPointNotFound';
        if (notFound && poll <= EFS_STALE_READ_GRACE_POLLS) return 'not yet visible';
        throw error;
      }
    },
    (state, poll) => {
      if (state === 'available') return 'settled';
      if (state === 'creating' || state === 'updating' || state === 'not yet visible') {
        return 'pending';
      }
      if (state === 'absent' && poll <= EFS_STALE_READ_GRACE_POLLS) return 'pending';
      return new Error(
        log.mask(
          `EFS AccessPoint ${logicalId} (${accessPointId}) settled as ${state}, expected available`
        )
      );
    },
    (state) => state ?? 'none read'
  );
}

export async function waitForBackupPolicySettled(
  client: EFSClient,
  fileSystemId: string,
  requested: string,
  answeredStatus: string | undefined,
  log: MaskedLogSinks,
  opts: EfsSettleWaitOptions = {}
): Promise<void> {
  const transitional = (s: string | undefined): boolean => s === 'ENABLING' || s === 'DISABLING';
  let seenSettling = !transitional(answeredStatus);
  await pollUntilSettled(
    `the BackupPolicy on EFS FileSystem ${fileSystemId} to read ${requested}`,
    log,
    opts,
    async () =>
      (await client.send(new DescribeBackupPolicyCommand({ FileSystemId: fileSystemId })))
        .BackupPolicy?.Status,
    (status, poll) => {
      if (transitional(status)) {
        seenSettling = true;
        return 'pending';
      }
      if (status === requested && (seenSettling || poll > EFS_STALE_READ_GRACE_POLLS)) {
        return 'settled';
      }
      if (poll <= EFS_STALE_READ_GRACE_POLLS) return 'pending';
      return new Error(
        log.mask(
          `The BackupPolicy on EFS FileSystem ${fileSystemId} settled as ` +
            `${status ?? 'absent'}, expected ${requested}`
        )
      );
    },
    (status) => status ?? 'none read'
  );
}
