import type { CloudTrailProvider } from '../cloudtrail-provider.js';
import {
  CreateTrailCommand,
  StartLoggingCommand,
  PutEventSelectorsCommand,
  PutInsightSelectorsCommand,
  PutEventConfigurationCommand,
  type AggregationConfiguration,
  type EventSelector,
  type InsightSelector,
} from '@aws-sdk/client-cloudtrail';
import { safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { refuseMalformedDesiredTags, type CfnTagEntry } from '../../tag-list.js';
import { replayWarn, requireConfigArray } from '../../config-shape.js';
import type { ResourceCreateResult, CreateContext } from '../../../types/resource.js';
import {
  isAuxiliaryFailure,
  markAuxiliaryFailure,
  markCreatedBeforeFailure,
} from '../../auxiliary-failure.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import { generatedNameFor } from '../../resource-name.js';
import {
  emptyToUndefined,
  retainPreviousLists,
  eventSelectorRequest,
  trailBoolean,
  trailAttributes,
} from './shared.js';
import { replayCreateWarning, globalEventsForCreate } from './global-events.js';
import { withoutRefusedEmptyLists } from '../../refused-empty-lists.js';

/**
 * Thrown messages are persisted: withhold AWS text (it can name role ARNs). `build` runs twice, so
 * keep it side-effect free.
 */
export function wrapCaughtError(
  this: CloudTrailProvider,
  mask: MaskerFn | undefined,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const m = maskerOrIdentity(mask);
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(m, error, build);
  this.logger.debug(m(build(m(failure.detail)).message));
  const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
  const wrapped = build(`${m(failure.summary)}${relay}`);
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

/** Must make no AWS call: runs before a destroy-then-create replacement deletes the old trail. */
export function createPreflight(
  this: CloudTrailProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): {
  desiredTags: CfnTagEntry[];
  s3BucketName: string;
  advancedEventSelectors: Array<Record<string, unknown>> | undefined;
  aggregationConfigurations: Array<Record<string, unknown>> | undefined;
} {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

  const s3BucketName = properties['S3BucketName'] as string | undefined;
  if (!s3BucketName) {
    throw new ProvisioningError(
      `S3BucketName is required for CloudTrail Trail ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const advancedEventSelectors =
    properties['AdvancedEventSelectors'] == null
      ? undefined
      : requireConfigArray(
          properties['AdvancedEventSelectors'],
          'AWS::CloudTrail::Trail AdvancedEventSelectors',
          replayWarn(this.logger, context)
        );
  const aggregationConfigurations =
    properties['AggregationConfigurations'] == null
      ? undefined
      : requireConfigArray(
          properties['AggregationConfigurations'],
          'AWS::CloudTrail::Trail AggregationConfigurations',
          replayWarn(this.logger, context)
        );
  return { desiredTags, s3BucketName, advancedEventSelectors, aggregationConfigurations };
}

export async function create(
  this: CloudTrailProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const declared = properties;
  properties = withoutRefusedEmptyLists(resourceType, properties, 'create');
  this.logger.debug(`Creating CloudTrail Trail ${logicalId}`);
  const { desiredTags, s3BucketName, advancedEventSelectors, aggregationConfigurations } =
    createPreflight.call(this, logicalId, resourceType, properties, context);

  const trailName = properties['TrailName'] as string | undefined;
  const s3KeyPrefix = emptyToUndefined(properties['S3KeyPrefix']);
  const isMultiRegionTrail = trailBoolean(properties['IsMultiRegionTrail']);
  const includeGlobalServiceEvents = globalEventsForCreate(properties, context);
  const enableLogFileValidation = trailBoolean(properties['EnableLogFileValidation']);
  const isLogging = trailBoolean(properties['IsLogging']);
  // No resolveCloudWatchLogsPair on create: a half-populated pair must reach AWS and fail loudly.
  const cloudWatchLogsLogGroupArn = emptyToUndefined(properties['CloudWatchLogsLogGroupArn']);
  const cloudWatchLogsRoleArn = emptyToUndefined(properties['CloudWatchLogsRoleArn']);
  const kmsKeyId = emptyToUndefined(properties['KMSKeyId']);
  const snsTopicName = emptyToUndefined(properties['SnsTopicName']);
  const isOrganizationTrail = trailBoolean(properties['IsOrganizationTrail']);
  const recursiveLogging = trailBoolean(properties['RecursiveLogging']);
  const eventSelectors = properties['EventSelectors'] as EventSelector[] | undefined;
  const insightSelectors = properties['InsightSelectors'] as InsightSelector[] | undefined;
  const skippedOnReplay = [
    ...(properties['AdvancedEventSelectors'] != null && advancedEventSelectors === undefined
      ? ['AdvancedEventSelectors']
      : []),
    ...(properties['AggregationConfigurations'] != null && aggregationConfigurations === undefined
      ? ['AggregationConfigurations']
      : []),
  ];

  // After CreateTrail returns, a later failure must not classify as this trail's name collision.
  let trailCreated = false;
  let createdTrailArn: string | undefined;
  try {
    const result = await this.getCreateClient().send(
      new CreateTrailCommand({
        Name: trailName ?? generatedNameFor('AWS::CloudTrail::Trail', logicalId),
        S3BucketName: s3BucketName,
        S3KeyPrefix: s3KeyPrefix,
        IsMultiRegionTrail: isMultiRegionTrail,
        IncludeGlobalServiceEvents: includeGlobalServiceEvents,
        EnableLogFileValidation: enableLogFileValidation,
        TagsList: properties['Tags']
          ? desiredTags.map((t) => ({ Key: t.Key, Value: t.Value }))
          : undefined,
        CloudWatchLogsLogGroupArn: cloudWatchLogsLogGroupArn,
        CloudWatchLogsRoleArn: cloudWatchLogsRoleArn,
        KmsKeyId: kmsKeyId,
        SnsTopicName: snsTopicName,
        IsOrganizationTrail: isOrganizationTrail,
        RecursiveLogging: recursiveLogging,
      })
    );

    trailCreated = true;
    const trailArn = result.TrailARN!;
    createdTrailArn = result.TrailARN;
    if (createdTrailArn) reportCreatedResource(logicalId, resourceType, createdTrailArn);
    const replayWarning = replayCreateWarning(logicalId, properties, context);
    if (replayWarning !== undefined) this.logger.warn(replayWarning);

    const basicForCreate =
      eventSelectors && eventSelectors.length > 0
        ? (eventSelectors as unknown as Array<Record<string, unknown>>)
        : undefined;
    if (basicForCreate || (advancedEventSelectors && advancedEventSelectors.length > 0)) {
      this.logger.debug(`Setting event selectors for CloudTrail Trail ${logicalId}`);
      await this.getClient().send(
        new PutEventSelectorsCommand({
          TrailName: trailArn,
          ...eventSelectorRequest(basicForCreate, advancedEventSelectors).members,
        })
      );
    }

    if (aggregationConfigurations && aggregationConfigurations.length > 0) {
      this.logger.debug(
        safeMsg`Setting aggregation configurations for CloudTrail Trail ${logicalId}`
      );
      await this.getClient().send(
        new PutEventConfigurationCommand({
          TrailName: trailArn,
          AggregationConfigurations:
            aggregationConfigurations as unknown as AggregationConfiguration[],
        })
      );
    }

    if (insightSelectors && insightSelectors.length > 0) {
      this.logger.debug(`Setting insight selectors for CloudTrail Trail ${logicalId}`);
      await this.getClient().send(
        new PutInsightSelectorsCommand({
          TrailName: trailArn,
          InsightSelectors: insightSelectors,
        })
      );
    }

    // Unlike update(), an absent IsLogging starts logging on create, as CloudFormation does.
    if (isLogging !== false) {
      this.logger.debug(`Starting logging for CloudTrail Trail ${logicalId}`);
      await this.getClient().send(new StartLoggingCommand({ Name: trailArn }));
    }

    this.logger.debug(`Successfully created CloudTrail Trail ${logicalId}: ${trailArn}`);

    return {
      physicalId: trailArn,
      attributes: trailAttributes(trailArn, result.SnsTopicARN),
      ...(skippedOnReplay.length > 0 && {
        effectiveProperties: retainPreviousLists(declared, {}, skippedOnReplay),
      }),
    };
  } catch (error) {
    if (trailCreated) markAuxiliaryFailure(error, logicalId);
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create CloudTrail Trail ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    if (createdTrailArn) markCreatedBeforeFailure(thrown, logicalId, resourceType, createdTrailArn);
    throw thrown;
  }
}
