import {
  DescribeContributorInsightsCommand,
  DescribeKinesisStreamingDestinationCommand,
  type DynamoDBClient,
  type KinesisDataStreamDestination,
} from '@aws-sdk/client-dynamodb';
import { describeAwsStatusReason } from '../../utils/aws-failure-text.js';
import { startInterruptWatch } from '../interrupt-watch.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import {
  enclosingDeadlineRemainingMs,
  sleepWithinDeadline,
} from '../../deployment/resource-deadline.js';
import type { SecretMasker } from '../../types/resource.js';
import { failedReadNote, isTransientReadFailure } from '../status-read-again.js';

/**
 * CloudFormation waits for these toggles to land (`--no-wait` skips). Decided failures are
 * non-retryable: a retry re-sends the toggle.
 */

export interface DynamoDBSettleWaitOptions {
  readonly maskSecrets: SecretMasker;
  readonly debug: (message: string) => void;
  readonly pollMs?: number;
  readonly maxPolls?: number;
}

export interface ContributorInsightsSettleOptions extends DynamoDBSettleWaitOptions {
  /**
   * While answered ENABLING/DISABLING, an expected status read before any settling one may predate
   * the call, so it counts only after the grace polls.
   */
  readonly answeredStatus?: string;
}

export const CONTRIBUTOR_INSIGHTS_SETTLE_POLL_MS = 1000;
export const CONTRIBUTOR_INSIGHTS_SETTLE_POLLS = 300;
export const KINESIS_ENABLE_SETTLE_POLL_MS = 2000;
export const KINESIS_ENABLE_SETTLE_POLLS = 300;
export const SETTLE_STALE_READ_GRACE_POLLS = 5;

async function pollUntilSettled<T>(
  what: string,
  opts: DynamoDBSettleWaitOptions,
  defaults: {
    pollMs: number;
    maxPolls: number;
    runsUnderNoWait?: boolean;
    /**
     * Set for a wait before the send: its errors say NOT sent, and its cap stays retryable since a
     * retry sends nothing twice.
     */
    beforeSend?: boolean;
  },
  read: () => Promise<T>,
  judge: (value: T, poll: number) => 'settled' | 'pending' | Error,
  describeLast: (value: T | undefined) => string
): Promise<void> {
  const { maskSecrets } = opts;
  const pollMs = opts.pollMs ?? defaults.pollMs;
  const maxPolls = opts.maxPolls ?? defaults.maxPolls;
  if (process.env['CDKD_NO_WAIT'] === 'true' && defaults.runsUnderNoWait !== true) {
    opts.debug(maskSecrets(`Skipping the wait for ${what} (CDKD_NO_WAIT=true)`));
    return;
  }
  const outcome =
    defaults.beforeSend === true ? 'the change was NOT sent' : 'the change is not confirmed';
  const watch = startInterruptWatch(maskSecrets(what));
  let last: T | undefined;
  let unanswered: unknown;
  try {
    for (let poll = 1; poll <= maxPolls; poll++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      // The engine's deadline does not cancel this call chain, so the wait must stop itself.
      if (enclosingDeadlineRemainingMs() <= 0) {
        throw markNonRetryable(
          new Error(
            maskSecrets(
              `The resource timeout expired while waiting for ${what} (last status: ` +
                `${describeLast(last)})${failedReadNote(unanswered)}; ${outcome}`
            )
          )
        );
      }
      let verdict: 'settled' | 'pending' | Error = 'pending';
      try {
        last = await read();
        unanswered = undefined;
        verdict = judge(last, poll);
      } catch (error) {
        if (!isTransientReadFailure(error)) throw error;
        unanswered = error;
        opts.debug(
          maskSecrets(
            `A read while waiting for ${what} was throttled or failed server-side; reading again`
          )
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
  const timedOut = new Error(
    maskSecrets(
      `Timed out waiting for ${what}: still ${describeLast(last)} after ` +
        `${(maxPolls * pollMs) / 1000} seconds${failedReadNote(unanswered)}; ${outcome}`
    )
  );
  throw defaults.beforeSend === true ? timedOut : markNonRetryable(timedOut);
}

function settledFailure(
  head: string,
  reason: { code?: string | undefined; message?: string | undefined },
  opts: DynamoDBSettleWaitOptions
): Error {
  const text = describeAwsStatusReason(reason, '');
  if (text.redacted) opts.debug(opts.maskSecrets(`${head}: ${text.detail}`));
  return new Error(opts.maskSecrets(text.summary === '' ? head : `${head}. ${text.summary}`));
}

/**
 * FAILED (from an earlier attempt) or the opposite status may be a stale read until the grace
 * polls pass.
 */
export async function waitForContributorInsightsSettled(
  client: DynamoDBClient,
  tableName: string,
  indexName: string | undefined,
  action: string,
  target: string,
  opts: ContributorInsightsSettleOptions
): Promise<void> {
  const expected = action === 'DISABLE' ? 'DISABLED' : 'ENABLED';
  const transitional = (s: string | undefined): boolean => s === 'ENABLING' || s === 'DISABLING';
  let seenSettling = !transitional(opts.answeredStatus);
  await pollUntilSettled(
    `Contributor Insights on ${target} to read ${expected}`,
    opts,
    { pollMs: CONTRIBUTOR_INSIGHTS_SETTLE_POLL_MS, maxPolls: CONTRIBUTOR_INSIGHTS_SETTLE_POLLS },
    () =>
      client.send(
        new DescribeContributorInsightsCommand({
          TableName: tableName,
          ...(indexName !== undefined ? { IndexName: indexName } : {}),
        })
      ),
    (out, poll) => {
      const status = out.ContributorInsightsStatus;
      if (transitional(status)) {
        seenSettling = true;
        return 'pending';
      }
      if (status === expected && (seenSettling || poll > SETTLE_STALE_READ_GRACE_POLLS)) {
        return 'settled';
      }
      if (poll <= SETTLE_STALE_READ_GRACE_POLLS) return 'pending';
      if (status === 'FAILED') {
        return settledFailure(
          `Contributor Insights on ${target} failed (status FAILED, expected ${expected})`,
          {
            code: out.FailureException?.ExceptionName,
            message: out.FailureException?.ExceptionDescription,
          },
          opts
        );
      }
      return new Error(
        opts.maskSecrets(
          `Contributor Insights on ${target} settled as ${status ?? 'unknown'}, expected ${expected}`
        )
      );
    },
    (out) => out?.ContributorInsightsStatus ?? 'none read'
  );
}

function currentDestination(
  destinations: readonly KinesisDataStreamDestination[],
  streamArn: string
): KinesisDataStreamDestination | undefined {
  const matching = destinations.filter((d) => d.StreamArn === streamArn);
  return (
    matching.find((d) => ['ACTIVE', 'ENABLING', 'UPDATING'].includes(d.DestinationStatus ?? '')) ??
    matching.find((d) => d.DestinationStatus === 'ENABLE_FAILED') ??
    matching[0]
  );
}

/**
 * A history entry can linger beside a re-enabled destination, so failed, DISABLED or absent reads
 * get grace polls.
 */
export async function waitForKinesisEnableActive(
  client: DynamoDBClient,
  tableName: string,
  streamArn: string,
  target: string,
  opts: DynamoDBSettleWaitOptions
): Promise<void> {
  await pollUntilSettled(
    `Kinesis streaming destination ${streamArn} on ${target} to read ACTIVE`,
    opts,
    { pollMs: KINESIS_ENABLE_SETTLE_POLL_MS, maxPolls: KINESIS_ENABLE_SETTLE_POLLS },
    async () =>
      currentDestination(
        (
          await client.send(
            new DescribeKinesisStreamingDestinationCommand({ TableName: tableName })
          )
        ).KinesisDataStreamDestinations ?? [],
        streamArn
      ),
    (dest, poll) => {
      const status = dest?.DestinationStatus;
      if (status === 'ACTIVE') return 'settled';
      if (status === 'ENABLING' || status === 'UPDATING') return 'pending';
      if (poll <= SETTLE_STALE_READ_GRACE_POLLS) return 'pending';
      return settledFailure(
        `Kinesis streaming destination ${streamArn} on ${target} settled as ` +
          `${status ?? 'absent'}, expected ACTIVE`,
        { message: dest?.DestinationStatusDescription },
        opts
      );
    },
    (dest) => dest?.DestinationStatus ?? 'absent'
  );
}

/** An ACTIVE read at another precision may predate the call, so it gets grace polls. */
export async function waitForKinesisPrecisionSettled(
  client: DynamoDBClient,
  tableName: string,
  streamArn: string,
  precision: string,
  target: string,
  opts: DynamoDBSettleWaitOptions
): Promise<void> {
  await pollUntilSettled(
    `Kinesis streaming destination ${streamArn} on ${target} to read ACTIVE at ` +
      `ApproximateCreationDateTimePrecision ${precision}`,
    opts,
    { pollMs: KINESIS_ENABLE_SETTLE_POLL_MS, maxPolls: KINESIS_ENABLE_SETTLE_POLLS },
    async () =>
      currentDestination(
        (
          await client.send(
            new DescribeKinesisStreamingDestinationCommand({ TableName: tableName })
          )
        ).KinesisDataStreamDestinations ?? [],
        streamArn
      ),
    (dest, poll) => {
      const status = dest?.DestinationStatus;
      if (status === 'ACTIVE' && dest?.ApproximateCreationDateTimePrecision === precision) {
        return 'settled';
      }
      if (status === 'ENABLING' || status === 'UPDATING') return 'pending';
      if (poll <= SETTLE_STALE_READ_GRACE_POLLS) return 'pending';
      return settledFailure(
        `Kinesis streaming destination ${streamArn} on ${target} settled as ` +
          `${status ?? 'absent'} with ApproximateCreationDateTimePrecision ` +
          `${dest?.ApproximateCreationDateTimePrecision ?? 'unset'}, expected ACTIVE / ${precision}`,
        { message: dest?.DestinationStatusDescription },
        opts
      );
    },
    (dest) =>
      dest === undefined
        ? 'absent'
        : `${dest.DestinationStatus ?? 'unknown'} / ${dest.ApproximateCreationDateTimePrecision ?? 'unset'}`
  );
}

export const KINESIS_PRE_UPDATE_POLLS = 150;

/**
 * AWS refuses the precision update unless ACTIVE, and a --no-wait deploy can leave it UPDATING, so
 * this waits even under --no-wait.
 */
export async function waitForKinesisUpdatable(
  client: DynamoDBClient,
  tableName: string,
  streamArn: string,
  target: string,
  opts: DynamoDBSettleWaitOptions
): Promise<void> {
  await pollUntilSettled(
    `Kinesis streaming destination ${streamArn} on ${target} to accept an update`,
    opts,
    {
      pollMs: KINESIS_ENABLE_SETTLE_POLL_MS,
      maxPolls: KINESIS_PRE_UPDATE_POLLS,
      runsUnderNoWait: true,
      beforeSend: true,
    },
    async () =>
      currentDestination(
        (
          await client.send(
            new DescribeKinesisStreamingDestinationCommand({ TableName: tableName })
          )
        ).KinesisDataStreamDestinations ?? [],
        streamArn
      ),
    (dest) =>
      dest?.DestinationStatus === 'UPDATING' || dest?.DestinationStatus === 'ENABLING'
        ? 'pending'
        : 'settled',
    (dest) => dest?.DestinationStatus ?? 'absent'
  );
}
