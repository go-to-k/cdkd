import {
  DescribeKinesisStreamingDestinationCommand,
  DisableKinesisStreamingDestinationCommand,
  EnableKinesisStreamingDestinationCommand,
  UpdateKinesisStreamingDestinationCommand,
  type ApproximateCreationDateTimePrecision,
  type KinesisDataStreamDestination,
} from '@aws-sdk/client-dynamodb';
import { describeAwsFailure, describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  enclosingDeadlineRemainingMs,
  runSwap,
  sleepWithinDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import type { SecretMasker } from '../../../types/resource.js';
import type { DynamoDBTableProvider } from '../dynamodb-table-provider.js';
import { waitForKinesisEnableActive } from '../dynamodb-settle-waits.js';
import { DEFAULT_KINESIS_PRECISION } from '../../dynamodb-replica-settings.js';
import {
  KINESIS_DESTINATION_PRE_UPDATE_POLLS,
  KINESIS_DESTINATION_SETTLE_POLLS,
  KINESIS_DESTINATION_SETTLE_POLL_MS,
  KINESIS_DISABLE_PENDING_STATUSES,
  KINESIS_DISABLE_SETTLE_POLLS,
  KINESIS_DISABLE_SETTLE_POLL_MS,
  KINESIS_PRECISION_STALE_READ_GRACE_POLLS,
} from './table-helpers.js';
import { waitReads } from '../../status-read-again.js';

export async function applyKinesisStreamingDestination(
  this: DynamoDBTableProvider,
  tableName: string,
  spec: unknown,
  previousSpec: unknown,
  maskSecrets: SecretMasker,
  replay?: { restoredObservedProperties: Readonly<Record<string, unknown>> | undefined }
): Promise<void> {
  const newArn = this.extractKinesisStreamArn(spec);
  const prevArn = this.extractKinesisStreamArn(previousSpec);

  // Enable is not idempotent: with the same stream ARN, only a precision change is sent.
  if (newArn === prevArn) {
    if (!newArn) return;
    const precision = this.extractKinesisPrecision(spec);
    const prevPrecision = this.extractKinesisPrecision(previousSpec);
    if (precision === prevPrecision) return;
    // A removed precision returns to the default, as in CloudFormation; a rollback restores the
    // observed value instead.
    let target = precision ?? DEFAULT_KINESIS_PRECISION;
    if (precision === undefined && replay) {
      const observed = replay.restoredObservedProperties?.['KinesisStreamSpecification'];
      const observedSpec =
        observed !== null && typeof observed === 'object' && !Array.isArray(observed)
          ? (observed as Record<string, unknown>)
          : undefined;
      const observedPrecision = observedSpec?.['ApproximateCreationDateTimePrecision'];
      if (
        observedSpec?.['StreamArn'] !== newArn ||
        (observedPrecision !== 'MILLISECOND' && observedPrecision !== 'MICROSECOND')
      ) {
        this.logger.warn(
          maskSecrets(
            `DynamoDB table ${tableName}: the restored template declares no Kinesis ApproximateCreationDateTimePrecision and cdkd recorded no usable pre-deploy reading of it, so the precision the failed deploy applied stays. Declare the precision to set it.`
          )
        );
        return;
      }
      target = observedPrecision;
    }
    await this.updateKinesisStreamingPrecision(tableName, newArn, target, maskSecrets);
    return;
  }

  const disable = async (): Promise<void> => {
    await this.retryOnTransientControlPlane(
      () =>
        this.dynamoDBClient.send(
          new DisableKinesisStreamingDestinationCommand({
            TableName: tableName,
            StreamArn: prevArn,
          })
        ),
      `disable Kinesis streaming on ${tableName}`,
      undefined,
      { maskSecrets }
    );
    this.logger.debug(
      maskSecrets(
        `Disabled Kinesis streaming destination ${prevArn} on DynamoDB table ${tableName}`
      )
    );
  };

  const enable = async (): Promise<void> => {
    const s = spec as Record<string, unknown>;
    const precision = s['ApproximateCreationDateTimePrecision'] as string | undefined;
    await this.retryOnTransientControlPlane(
      () =>
        this.dynamoDBClient.send(
          new EnableKinesisStreamingDestinationCommand({
            TableName: tableName,
            StreamArn: newArn,
            ...(precision
              ? {
                  EnableKinesisStreamingConfiguration: {
                    ApproximateCreationDateTimePrecision: precision as
                      | 'MICROSECOND'
                      | 'MILLISECOND',
                  },
                }
              : {}),
          })
        ),
      `enable Kinesis streaming on ${tableName}`,
      undefined,
      { maskSecrets }
    );
    this.logger.debug(
      maskSecrets(`Enabled Kinesis streaming destination ${newArn} on DynamoDB table ${tableName}`)
    );
  };
  const enabled = async (): Promise<void> => {
    await waitForKinesisEnableActive(
      this.dynamoDBClient,
      tableName,
      newArn as string,
      `DynamoDB table ${tableName}`,
      { maskSecrets, debug: (message) => this.logger.debug(message) }
    );
  };

  if (prevArn && newArn) {
    // The table streams nowhere between disable and enable, so once the disable is sent, run
    // through to the enable.
    await runSwap({
      what: `DynamoDB table ${tableName} Kinesis destination change`,
      first: async (accepted) => {
        await disable();
        accepted();
      },
      second: async () => {
        await this.waitForKinesisDisableSettled(tableName, prevArn, maskSecrets);
        await enable();
      },
    });
    await enabled();
  } else if (prevArn) {
    await disable();
    await this.waitForKinesisDisableSettled(tableName, prevArn, maskSecrets);
    throwIfDeadlineExpired();
  } else if (newArn) {
    throwIfDeadlineExpired();
    await enable();
    await enabled();
  }
}

/**
 * Describe can still read ACTIVE just after a disable. Best-effort: AWS accepted it, so warn
 * rather than fail.
 */
export async function waitForKinesisDisableSettled(
  this: DynamoDBTableProvider,
  tableName: string,
  streamArn: string,
  maskSecrets: SecretMasker
): Promise<void> {
  const watch = startInterruptWatch(
    maskSecrets(`Kinesis streaming destination on ${tableName} disabling`)
  );
  const warnUnsettled = (state: string): void =>
    this.logger.warn(
      maskSecrets(
        `The Kinesis streaming destination ${streamArn} disabled on DynamoDB table ` +
          `${tableName} ${state}; \`cdkd drift\` may report it until AWS finishes disabling it`
      )
    );
  let last: string | undefined;
  try {
    for (let poll = 1; poll <= KINESIS_DISABLE_SETTLE_POLLS; poll++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      if (enclosingDeadlineRemainingMs() <= 0) {
        warnUnsettled(`still read as ${last ?? 'unread'} when the resource timeout expired`);
        return;
      }
      let destinations: KinesisDataStreamDestination[];
      try {
        const response = await this.retryOnTransientControlPlane(
          () =>
            this.dynamoDBClient.send(
              new DescribeKinesisStreamingDestinationCommand({ TableName: tableName })
            ),
          `describe Kinesis streaming on ${tableName}`,
          undefined,
          { maskSecrets }
        );
        destinations = response?.KinesisDataStreamDestinations ?? [];
      } catch (error) {
        this.logger.debug(
          maskSecrets(
            `Could not read Kinesis streaming on ${tableName} after the disable: ` +
              describeAwsFailure(error).detail
          )
        );
        warnUnsettled('could not be read back');
        return;
      }
      const pending = destinations.find(
        (d) =>
          d.StreamArn === streamArn &&
          d.DestinationStatus !== undefined &&
          KINESIS_DISABLE_PENDING_STATUSES.has(d.DestinationStatus)
      );
      if (!pending) return;
      last = pending.DestinationStatus ?? 'unknown';
      if (poll === KINESIS_DISABLE_SETTLE_POLLS) break;
      await sleepWithinDeadline(
        Math.max(0, Math.min(KINESIS_DISABLE_SETTLE_POLL_MS, enclosingDeadlineRemainingMs()))
      );
    }
  } finally {
    watch.dispose();
  }
  warnUnsettled(
    `still read as ${last ?? 'unread'} after ` +
      `${(KINESIS_DISABLE_SETTLE_POLLS * KINESIS_DISABLE_SETTLE_POLL_MS) / 1000} seconds`
  );
}

/**
 * "Precision is already set" is success. "Not in ACTIVE state" after the wait means a retried call
 * already landed.
 */
export async function updateKinesisStreamingPrecision(
  this: DynamoDBTableProvider,
  tableName: string,
  streamArn: string,
  precision: ApproximateCreationDateTimePrecision,
  maskSecrets: SecretMasker
): Promise<void> {
  await this.waitForKinesisDestinationSettled(
    tableName,
    streamArn,
    undefined,
    maskSecrets,
    KINESIS_DESTINATION_PRE_UPDATE_POLLS
  );
  try {
    await this.retryOnTransientControlPlane(
      () =>
        this.dynamoDBClient.send(
          new UpdateKinesisStreamingDestinationCommand({
            TableName: tableName,
            StreamArn: streamArn,
            UpdateKinesisStreamingConfiguration: {
              ApproximateCreationDateTimePrecision: precision,
            },
          })
        ),
      `update Kinesis streaming precision on ${tableName}`,
      undefined,
      { maskSecrets }
    );
  } catch (error) {
    if (!(error instanceof Error && error.name === 'ValidationException')) throw error;
    const detail = describeAwsFailure(error).detail;
    if (/already set to the desired value/i.test(detail)) {
      this.logger.debug(
        maskSecrets(
          `Kinesis streaming ApproximateCreationDateTimePrecision on ${tableName} is already ${precision}`
        )
      );
    } else if (/not in ACTIVE state/i.test(detail)) {
      this.logger.debug(
        maskSecrets(
          `Kinesis streaming destination on ${tableName} left ACTIVE during the precision update; verifying the result`
        )
      );
    } else {
      throw error;
    }
  }
  await this.waitForKinesisDestinationSettled(
    tableName,
    streamArn,
    precision,
    maskSecrets,
    KINESIS_DESTINATION_SETTLE_POLLS
  );
  this.logger.debug(
    maskSecrets(
      `Updated Kinesis streaming ApproximateCreationDateTimePrecision on ${tableName} to ${precision}`
    )
  );
}

export async function waitForKinesisDestinationSettled(
  this: DynamoDBTableProvider,
  tableName: string,
  streamArn: string,
  expectedPrecision: ApproximateCreationDateTimePrecision | undefined,
  maskSecrets: SecretMasker,
  maxPolls: number
): Promise<void> {
  const watch = startInterruptWatch(
    maskSecrets(`Kinesis streaming destination on ${tableName} settling`)
  );
  const reads = waitReads(this.logger, `Table ${tableName}`, 'ends-on-interrupt', maskSecrets);
  let last: KinesisDataStreamDestination | undefined;
  const sleep = async (): Promise<void> => {
    await sleepWithinDeadline(
      Math.max(0, Math.min(KINESIS_DESTINATION_SETTLE_POLL_MS, enclosingDeadlineRemainingMs()))
    );
  };
  try {
    for (let poll = 1; poll <= maxPolls; poll++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      // The engine's deadline does not cancel this update, so the wait must stop itself.
      if (enclosingDeadlineRemainingMs() <= 0) {
        throw markNonRetryable(
          new Error(
            maskSecrets(
              `The resource timeout expired while waiting for Kinesis streaming destination ` +
                `${streamArn} on ${tableName} to settle (last status: ` +
                `${last?.DestinationStatus ?? 'none read'})${reads.note()}`
            )
          )
        );
      }
      const response = await reads.next(() =>
        this.retryOnTransientControlPlane(
          () =>
            this.dynamoDBClient.send(
              new DescribeKinesisStreamingDestinationCommand({ TableName: tableName })
            ),
          `describe Kinesis streaming on ${tableName}`,
          undefined,
          { maskSecrets }
        )
      );
      if (response === undefined) {
        await sleep();
        continue;
      }
      // DISABLED entries linger beside a re-enabled one for the same stream.
      const matching = (response.KinesisDataStreamDestinations ?? []).filter(
        (d) => d.StreamArn === streamArn
      );
      last = matching.find((d) => d.DestinationStatus !== 'DISABLED') ?? matching[0];
      const status = last?.DestinationStatus;
      if (status !== 'ENABLING' && status !== 'UPDATING') {
        if (expectedPrecision === undefined) return;
        if (status === 'ACTIVE') {
          if (last?.ApproximateCreationDateTimePrecision === expectedPrecision) return;
          if (poll <= KINESIS_PRECISION_STALE_READ_GRACE_POLLS) {
            await sleep();
            continue;
          }
        }
        const head =
          `Kinesis streaming destination ${streamArn} on ${tableName} settled as ` +
          `${status ?? 'absent'} with ApproximateCreationDateTimePrecision ` +
          `${last?.ApproximateCreationDateTimePrecision ?? 'unset'}, expected ACTIVE / ` +
          `${expectedPrecision}`;
        // AWS's status description can name the account: debug only.
        const reason = describeAwsStatusReason({ message: last?.DestinationStatusDescription }, '');
        if (reason.redacted) this.logger.debug(maskSecrets(`${head}: ${reason.detail}`));
        throw new Error(maskSecrets(reason.redacted ? `${head}. ${reason.summary}` : head));
      }
      await sleep();
    }
  } finally {
    watch.dispose();
  }
  throw new Error(
    maskSecrets(
      `Kinesis streaming destination ${streamArn} on ${tableName} was still ` +
        `${last?.DestinationStatus ?? 'absent'} after ` +
        `${(maxPolls * KINESIS_DESTINATION_SETTLE_POLL_MS) / 1000} seconds${reads.note()}`
    )
  );
}
