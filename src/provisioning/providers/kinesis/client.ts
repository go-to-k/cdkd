import type { KinesisStreamProvider } from '../kinesis-provider.js';
import { sdkWaitPolls } from '../../resource-timeout-registry.js';
import {
  KinesisClient,
  type MetricsName,
  type StreamDescriptionSummary,
  DescribeStreamSummaryCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-kinesis';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import { isAuxiliaryFailure } from '../../auxiliary-failure.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { withoutServerErrorRetries } from '../ambiguous-create.js';
import { expandShardLevelMetrics, isUsableMetricsList } from './shared.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';
import { waitReads } from '../../status-read-again.js';

export function getClient(this: KinesisStreamProvider): KinesisClient {
  if (!this.client) {
    this.client = new KinesisClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
  }
  return this.client;
}

/**
 * No 5xx SDK retry: a replayed `CreateStream` collides with its own stream and looks like another
 * holder's name.
 */
export function getCreateClient(this: KinesisStreamProvider): KinesisClient {
  if (!this.createClient) {
    this.createClient = withoutServerErrorRetries(
      new KinesisClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      })
    );
  }
  return this.createClient;
}

/** `build` runs twice: it must be a side-effect-free constructor call, with `error` as `cause`. */
export function wrapCaughtError(
  this: KinesisStreamProvider,
  mask: MaskerFn,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
  this.logger.debug(mask(build(mask(failure.detail)).message));
  const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
  const wrapped = build(`${mask(failure.summary)}${relay}`);
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

export async function readStreamArnIfExists(
  this: KinesisStreamProvider,
  streamName: string
): Promise<string | undefined> {
  let response;
  try {
    response = await this.getClient().send(
      new DescribeStreamSummaryCommand({ StreamName: streamName })
    );
  } catch (error) {
    if (error instanceof ResourceNotFoundException) return undefined;
    throw error;
  }
  const arn = response.StreamDescriptionSummary?.StreamARN;
  if (typeof arn !== 'string' || arn === '') {
    throw new Error('DescribeStreamSummary returned no StreamARN');
  }
  return arn;
}

export async function readStreamStatusForDelete(
  this: KinesisStreamProvider,
  streamName: string
): Promise<string | undefined> {
  try {
    const response = await this.getClient().send(
      new DescribeStreamSummaryCommand({ StreamName: streamName })
    );
    return response.StreamDescriptionSummary?.StreamStatus ?? 'UNKNOWN';
  } catch (error) {
    if (error instanceof ResourceNotFoundException) return undefined;
    throw error;
  }
}

export async function waitForStreamActive(
  this: KinesisStreamProvider,
  streamName: string,
  ownMaxAttempts = 30
): Promise<{ streamArn: string | undefined; summary: StreamDescriptionSummary | undefined }> {
  const maxAttempts = sdkWaitPolls('AWS::Kinesis::Stream', ownMaxAttempts, 2_000);
  const reads = waitReads(this.logger, `Stream ${streamName}`, 'ends-on-interrupt');
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const response = await reads.next(() =>
      this.getClient().send(new DescribeStreamSummaryCommand({ StreamName: streamName }))
    );
    if (response === undefined) {
      await deadlineSleep(2000);
      continue;
    }

    const status = response.StreamDescriptionSummary?.StreamStatus;
    this.logger.debug(`Stream ${streamName} status: ${status} (attempt ${attempt}/${maxAttempts})`);

    if (status === 'ACTIVE') {
      return {
        streamArn: response.StreamDescriptionSummary?.StreamARN,
        summary: response.StreamDescriptionSummary,
      };
    }

    if (status !== 'CREATING' && status !== 'UPDATING') {
      throw new Error(`Unexpected stream status: ${status}`);
    }

    await deadlineSleep(2000);
  }

  throw new Error(
    `Stream ${streamName} did not reach ACTIVE status within ${maxAttempts * 2} seconds${reads.note()}`
  );
}

export async function resolveStreamArn(
  this: KinesisStreamProvider,
  streamName: string
): Promise<string> {
  const response = await this.getClient().send(
    new DescribeStreamSummaryCommand({ StreamName: streamName })
  );
  const arn = response.StreamDescriptionSummary?.StreamARN;
  if (!arn) {
    throw new Error(`Unable to resolve StreamARN for stream ${streamName}`);
  }
  return arn;
}

export async function getOpenShardCount(
  this: KinesisStreamProvider,
  streamName: string
): Promise<number> {
  const response = await this.getClient().send(
    new DescribeStreamSummaryCommand({ StreamName: streamName })
  );
  return Number(response.StreamDescriptionSummary?.OpenShardCount ?? 1);
}

export async function readLiveRetentionHours(
  this: KinesisStreamProvider,
  streamName: string
): Promise<number> {
  const response = await this.getClient().send(
    new DescribeStreamSummaryCommand({ StreamName: streamName })
  );
  const hours = response.StreamDescriptionSummary?.RetentionPeriodHours;
  if (typeof hours !== 'number' || !Number.isFinite(hours)) {
    throw new Error(`DescribeStreamSummary returned no RetentionPeriodHours for ${streamName}`);
  }
  return hours;
}

export async function readLiveShardLevelMetrics(
  this: KinesisStreamProvider,
  streamName: string
): Promise<MetricsName[]> {
  const response = await this.getClient().send(
    new DescribeStreamSummaryCommand({ StreamName: streamName })
  );
  const live = (response.StreamDescriptionSummary?.EnhancedMonitoring ?? []).flatMap(
    (entry) => entry.ShardLevelMetrics ?? []
  );
  const expanded = expandShardLevelMetrics(live);
  return isUsableMetricsList(expanded) ? (expanded as MetricsName[]) : [];
}
