import type { FirehoseProvider } from '../firehose-provider.js';
import {
  FirehoseClient,
  DescribeDeliveryStreamCommand,
  type DescribeDeliveryStreamCommandOutput,
} from '@aws-sdk/client-firehose';
import { describeAwsFailure, describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from '../ambiguous-create.js';
import {
  markNonRetryable,
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import {
  deadlineSleep,
  enclosingDeadlineRemainingMs,
} from '../../../deployment/resource-deadline.js';
import {
  ACTIVE_POLL_INTERVAL_MS,
  ACTIVE_POLL_MAX_ATTEMPTS,
  ACTIVE_DEADLINE_MARGIN_MS,
} from './shared.js';
import { sdkWaitPolls } from '../../resource-timeout-registry.js';
import { waitReads } from '../../status-read-again.js';

export function wrapCaughtError(
  this: FirehoseProvider,
  mask: MaskerFn,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
  this.logger.debug(mask(build(mask(failure.detail)).message));
  const wrapped = build(`${mask(failure.summary)}${relayedNameCollision(failure.detail)}`);
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

export function getClient(this: FirehoseProvider): FirehoseClient {
  if (!this.client) {
    this.client = new FirehoseClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
    this.createClient = withoutServerErrorRetries(
      new FirehoseClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      })
    );
  }
  return this.client;
}

/**
 * No SDK 5xx retry (CreateDeliveryStream has no token). Build in getClient's step so both share
 * region and identity.
 */
export function getCreateClient(this: FirehoseProvider): FirehoseClient {
  this.getClient();
  return this.createClient as FirehoseClient;
}

export function destinationKeyOf(properties: Record<string, unknown>): string | undefined {
  const destinationKeys = [
    'ExtendedS3DestinationConfiguration',
    'S3DestinationConfiguration',
    'HttpEndpointDestinationConfiguration',
    'RedshiftDestinationConfiguration',
    'ElasticsearchDestinationConfiguration',
    'AmazonopensearchserviceDestinationConfiguration',
    'SplunkDestinationConfiguration',
    'AmazonOpenSearchServerlessDestinationConfiguration',
    'IcebergDestinationConfiguration',
    'SnowflakeDestinationConfiguration',
  ];
  for (const key of destinationKeys) {
    if (properties[key] !== undefined) return key;
  }
  return undefined;
}

export function findDestinationKey(
  this: FirehoseProvider,
  properties: Record<string, unknown>
): string | undefined {
  return destinationKeyOf(properties);
}

/**
 * Every throw is non-retryable; throw before the engine deadline fires, or the created-id mark is
 * lost.
 */
export async function waitForActive(
  this: FirehoseProvider,
  streamName: string,
  logicalId: string,
  resourceType: string,
  mask: MaskerFn
): Promise<void> {
  const watch = startInterruptWatch(`Firehose ${logicalId} create`);
  try {
    const reads = waitReads(this.logger, `Firehose ${logicalId}`, 'ends-on-interrupt', mask);
    let last: string | undefined;
    let deadlineNear = false;
    const maxAttempts = sdkWaitPolls(
      'AWS::KinesisFirehose::DeliveryStream',
      ACTIVE_POLL_MAX_ATTEMPTS,
      ACTIVE_POLL_INTERVAL_MS
    );
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      if (enclosingDeadlineRemainingMs() <= ACTIVE_DEADLINE_MARGIN_MS) {
        deadlineNear = true;
        break;
      }
      const resp = await reads.next(() => this.describeBeforeDeadline(streamName));
      if (resp === 'deadline') {
        deadlineNear = true;
        break;
      }
      const description = resp?.DeliveryStreamDescription;
      if (resp) last = description?.DeliveryStreamStatus;
      if (last === 'ACTIVE') {
        this.logger.debug(`Firehose ${logicalId} is ACTIVE`);
        return;
      }
      if (last !== undefined && last.endsWith('_FAILED')) {
        const failure = description?.FailureDescription;
        const reason = describeAwsStatusReason(
          { code: failure?.Type, message: failure?.Details },
          ''
        );
        if (reason.redacted) {
          this.logger.debug(mask(`Firehose ${logicalId} FailureDescription: ${reason.detail}`));
        }
        throw markNonRetryable(
          new ProvisioningError(
            `Firehose delivery stream ${logicalId} did not become ACTIVE: AWS reports ${last}` +
              (reason.redacted ? `. ${reason.summary}` : failure?.Type ? ` (${failure.Type})` : ''),
            resourceType,
            logicalId,
            streamName
          )
        );
      }
      this.logger.debug(
        `Firehose ${logicalId} status: ${last} (attempt ${attempt}/${maxAttempts})`
      );
      if (watch.isInterrupted()) throw watch.onInterrupted();
      if (enclosingDeadlineRemainingMs() <= ACTIVE_POLL_INTERVAL_MS + ACTIVE_DEADLINE_MARGIN_MS) {
        deadlineNear = true;
        break;
      }
      await deadlineSleep(ACTIVE_POLL_INTERVAL_MS);
    }
    throw markNonRetryable(
      new ProvisioningError(
        (deadlineNear
          ? `The resource timeout would expire while waiting for Firehose delivery stream ${logicalId} to become ACTIVE `
          : `Timed out waiting for Firehose delivery stream ${logicalId} to become ACTIVE `) +
          `(last status: ${last ?? 'none reported'})${reads.note()}`,
        resourceType,
        logicalId,
        streamName
      )
    );
  } finally {
    watch.dispose();
  }
}

export async function describeBeforeDeadline(
  this: FirehoseProvider,
  streamName: string
): Promise<DescribeDeliveryStreamCommandOutput | 'deadline'> {
  const command = new DescribeDeliveryStreamCommand({ DeliveryStreamName: streamName });
  const remaining = enclosingDeadlineRemainingMs();
  if (!Number.isFinite(remaining)) return this.getClient().send(command);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), Math.max(0, remaining - ACTIVE_DEADLINE_MARGIN_MS));
  try {
    return await this.getClient().send(command, { abortSignal: abort.signal });
  } catch (error) {
    if (abort.signal.aborted) return 'deadline';
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
