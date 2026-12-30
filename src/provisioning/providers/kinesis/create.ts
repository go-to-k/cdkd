import type { KinesisStreamProvider } from '../kinesis-provider.js';
import {
  CreateStreamCommand,
  EnableEnhancedMonitoringCommand,
  IncreaseStreamRetentionPeriodCommand,
  DecreaseStreamRetentionPeriodCommand,
  StartStreamEncryptionCommand,
  type EncryptionType,
} from '@aws-sdk/client-kinesis';
import { readConfigString } from '../../config-shape.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import { errorNamed } from '../../resource-absence.js';
import { generatedNameFor } from '../../resource-name.js';
import { refuseMalformedDesiredTags, type CfnTagEntry } from '../../tag-list.js';
import type { ResourceCreateResult, CreateContext } from '../../../types/resource.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { streamAttributes } from './attributes.js';
import {
  isKmsEncryption,
  readShardLevelMetrics,
  readMaxRecordSize,
  readRetentionHours,
  readEncryptionKeyId,
  readDistributionStrategy,
  declaredStreamMode,
  SHARD_COUNT_EXPECTED,
  type MaxRecordSizeRead,
  type FollowUpRead,
  type DistributionStrategyRead,
  type ShardLevelMetricsRead,
} from './shared.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { identityTimestamp } from '../../../deployment/recorded-identity-attributes.js';

export interface KinesisCreatePreflight {
  mask: MaskerFn;
  desiredTags: CfnTagEntry[];
  streamName: string;
  streamMode: string;
  maxRecordRead: MaxRecordSizeRead;
  retentionRead: FollowUpRead;
  strategyRead: DistributionStrategyRead;
  desiredRead: ShardLevelMetricsRead;
}

export function createPreflight(
  this: KinesisStreamProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): KinesisCreatePreflight {
  const mask = maskerOrIdentity(context?.maskSecrets);
  const warn = (message: string): void => this.logger.warn(mask(message));

  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

  const streamName =
    (properties['Name'] as string | undefined) ||
    generatedNameFor('AWS::Kinesis::Stream', logicalId);

  const desiredRead = readShardLevelMetrics(properties['DesiredShardLevelMetrics'], mask);
  if (desiredRead.kind === 'unusable') {
    if (context?.replayingState === true) {
      warn(
        `${desiredRead.reason}. Replaying a state record, so the shard-level metrics are ` +
          `left unset on ${streamName} rather than refusing the restore`
      );
    } else {
      throw new ProvisioningError(desiredRead.reason, resourceType, logicalId, streamName);
    }
  }
  const maxRecordRead = readMaxRecordSize(properties['MaxRecordSizeInKiB'], mask);
  if (maxRecordRead.kind === 'unusable') {
    if (context?.replayingState === true) {
      warn(
        `${maxRecordRead.reason}. Replaying a state record, so ${streamName} is created with ` +
          `AWS's default maximum record size rather than refusing the restore`
      );
    } else {
      throw new ProvisioningError(maxRecordRead.reason, resourceType, logicalId, streamName);
    }
  }
  // Check before `CreateStream`. On replay an unusable retention only warns, but a bad KMS block
  // is refused: skipping it leaves the stream unencrypted.
  const retentionRead = readRetentionHours(properties['RetentionPeriodHours'], mask);
  if (retentionRead.kind === 'unusable') {
    if (context?.replayingState !== true) {
      throw new ProvisioningError(retentionRead.reason, resourceType, logicalId, streamName);
    }
    warn(
      `${retentionRead.reason}. Replaying a state record, so the retention period is left at ` +
        `AWS's default on ${streamName} rather than refusing the restore`
    );
  }
  const encryptionRead = readEncryptionKeyId(
    properties['StreamEncryption'] as Record<string, unknown> | undefined,
    mask
  );
  if (encryptionRead.kind === 'unusable') {
    throw new ProvisioningError(encryptionRead.reason, resourceType, logicalId, streamName);
  }
  const strategyRead = readDistributionStrategy(properties['RecordDistributionStrategy'], mask);
  if (strategyRead.kind === 'unusable') {
    if (context?.replayingState !== true) {
      throw new ProvisioningError(strategyRead.reason, resourceType, logicalId, streamName);
    }
    warn(
      `${strategyRead.reason}. Replaying a state record, so ${streamName} is created with ` +
        `AWS's default record distribution strategy rather than refusing the restore`
    );
  }

  if (
    declaredStreamMode(properties['StreamModeDetails']) === 'PROVISIONED' &&
    properties['ShardCount'] == null &&
    context?.replayingState !== true
  ) {
    // cfn-verdict: kinesis-provisioned-without-shardcount (dated in scripts/cfn-verdicts.ts, #8006)
    throw markNonRetryable(
      new ProvisioningError(
        `Kinesis stream ${logicalId}: the template declares a PROVISIONED stream without ` +
          `ShardCount, which CloudFormation refuses (${SHARD_COUNT_EXPECTED}). Nothing was ` +
          'created; declare ShardCount, or set StreamModeDetails.StreamMode to ON_DEMAND',
        resourceType,
        logicalId,
        streamName
      )
    );
  }
  let streamMode: string;
  try {
    streamMode = readConfigString(
      properties['StreamModeDetails'] as Record<string, unknown> | undefined,
      'StreamMode',
      'PROVISIONED',
      'AWS::Kinesis::Stream StreamModeDetails'
    );
  } catch (error) {
    throw wrapCreateError(this, mask, error, resourceType, logicalId, streamName);
  }
  return {
    mask,
    desiredTags,
    streamName,
    streamMode,
    maxRecordRead,
    retentionRead,
    strategyRead,
    desiredRead,
  };
}

function wrapCreateError(
  provider: KinesisStreamProvider,
  mask: MaskerFn,
  error: unknown,
  resourceType: string,
  logicalId: string,
  streamName: string,
  note = ''
): Error {
  return error instanceof ProvisioningError
    ? error
    : provider.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create Kinesis stream ${logicalId}: ${text}${note === '' ? '' : `${text.endsWith('.') ? '' : '.'} ${note}`}`,
            resourceType,
            logicalId,
            streamName,
            error instanceof Error ? error : undefined
          )
      );
}

// AWS words the per-stream daily cap on KMS key applications as its rate throttle.
const ENCRYPTION_LIMIT_NOTE =
  'Kinesis created the stream, then refused StartStreamEncryption: a stream takes at most 25 successful KMS key applications in a ' +
  'rolling 24 hours, which destroying and re-deploying a stream of the same name uses up, and ' +
  'the per-stream request rate is refused the same way. If it fails again, wait for that ' +
  'window to pass or give the stream another Name';

export async function create(
  this: KinesisStreamProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating Kinesis stream ${logicalId}`);
  const {
    mask,
    desiredTags,
    streamName,
    streamMode,
    maxRecordRead,
    retentionRead,
    strategyRead,
    desiredRead,
  } = createPreflight.call(this, logicalId, resourceType, properties, context);

  let streamCreated = false;
  let encryptionLimited = false;
  try {
    const shardCount =
      streamMode === 'PROVISIONED' ? Number(properties['ShardCount'] ?? 1) : undefined;

    const maxRecordSizeInKiB = maxRecordRead.kind === 'usable' ? maxRecordRead.size : undefined;

    // Tags must ride on `CreateStream` so SCPs on `aws:RequestTag` see them.
    const tags: Record<string, string> = {};
    for (const tag of desiredTags) {
      tags[tag.Key] = tag.Value;
    }

    await this.getCreateClient().send(
      new CreateStreamCommand({
        StreamName: streamName,
        ...(shardCount !== undefined && { ShardCount: shardCount }),
        StreamModeDetails: {
          StreamMode: streamMode as 'PROVISIONED' | 'ON_DEMAND',
        },
        ...(maxRecordSizeInKiB !== undefined && { MaxRecordSizeInKiB: maxRecordSizeInKiB }),
        ...(strategyRead.kind === 'usable' && {
          RecordDistributionStrategy: strategyRead.strategy,
        }),
        ...(Object.keys(tags).length > 0 && { Tags: tags }),
      })
    );
    streamCreated = true;
    reportCreatedResource(logicalId, resourceType, streamName);

    this.logger.debug(`CreateStream initiated for ${streamName}, waiting for ACTIVE status`);

    let settled = await this.waitForStreamActive(streamName);

    const retentionPeriodHours = retentionRead.kind === 'usable' ? retentionRead.hours : undefined;
    if (retentionPeriodHours !== undefined && retentionPeriodHours !== 24) {
      this.logger.debug(
        `Setting retention period to ${retentionPeriodHours} hours for ${streamName}`
      );
      if (retentionPeriodHours > 24) {
        await this.getClient().send(
          new IncreaseStreamRetentionPeriodCommand({
            StreamName: streamName,
            RetentionPeriodHours: retentionPeriodHours,
          })
        );
      } else {
        await this.getClient().send(
          new DecreaseStreamRetentionPeriodCommand({
            StreamName: streamName,
            RetentionPeriodHours: retentionPeriodHours,
          })
        );
      }
      settled = await this.waitForStreamActive(streamName);
    }

    // `StartStreamEncryption` accepts only `KMS`, while `readCurrentState` emits `NONE` for
    // unencrypted streams.
    const streamEncryption = properties['StreamEncryption'] as Record<string, unknown> | undefined;
    if (isKmsEncryption(streamEncryption)) {
      const keyId = streamEncryption!['KeyId'] as string;
      this.logger.debug(`Enabling stream encryption for ${streamName}`);
      try {
        await this.getClient().send(
          new StartStreamEncryptionCommand({
            StreamName: streamName,
            EncryptionType: 'KMS' as EncryptionType,
            KeyId: keyId,
          })
        );
      } catch (error) {
        encryptionLimited = errorNamed(error, 'LimitExceededException');
        throw error;
      }
      settled = await this.waitForStreamActive(streamName);
    }

    const desiredMetrics = desiredRead.kind === 'usable' ? desiredRead.expanded : undefined;
    const metricsToEnable = desiredRead.kind === 'usable' ? desiredRead.metrics : [];
    if (metricsToEnable.length > 0) {
      this.logger.debug(
        `Enabling ${metricsToEnable.length} shard-level metric(s) on ${streamName}`
      );
      await this.getClient().send(
        new EnableEnhancedMonitoringCommand({
          StreamName: streamName,
          ShardLevelMetrics: metricsToEnable,
        })
      );
      settled = await this.waitForStreamActive(streamName);
    }

    this.logger.debug(`Successfully created Kinesis stream ${logicalId}: ${streamName}`);

    return {
      physicalId: streamName,
      attributes: {
        ...streamAttributes(settled.summary),
      },
      copyIdentity: identityTimestamp(settled.summary?.StreamCreationTimestamp),
      ...this.effectiveMetricsProperties(properties, desiredMetrics),
    };
  } catch (error) {
    if (streamCreated) markAuxiliaryFailure(error, logicalId);
    const thrown = wrapCreateError(
      this,
      mask,
      error,
      resourceType,
      logicalId,
      streamName,
      encryptionLimited ? ENCRYPTION_LIMIT_NOTE : ''
    );
    if (streamCreated) markCreatedBeforeFailure(thrown, logicalId, resourceType, streamName);
    throw thrown;
  }
}
