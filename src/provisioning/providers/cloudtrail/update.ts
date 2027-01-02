import type { CloudTrailProvider } from '../cloudtrail-provider.js';
import {
  UpdateTrailCommand,
  StartLoggingCommand,
  StopLoggingCommand,
  PutEventSelectorsCommand,
  PutInsightSelectorsCommand,
  PutEventConfigurationCommand,
  type AggregationConfiguration,
  type InsightSelector,
} from '@aws-sdk/client-cloudtrail';
import { safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { withoutRefusedEmptyLists } from '../../refused-empty-lists.js';
import { clearOnUpdateRemoval, withRemovalDefaults } from '../../update-removal.js';
import { type ResourceUpdateResult, type UpdateContext } from '../../../types/resource.js';
import {
  emptyToUndefined,
  trailBoolean,
  resolveCloudWatchLogsPair,
  readListBlock,
  listOf,
  retainPreviousLists,
  setKey,
  nonEmptyListOf,
  eventSelectorRequest,
  ADVANCED_SELECTOR_PHRASE,
  ACCESS_DENIAL_CLASS,
  withoutTrailIdentifiers,
  removalsLeftInPlace,
  leftInPlaceWarning,
  trailAttributes,
} from './shared.js';
import {
  globalEventsForUpdate,
  globalEventsKeptWarning,
  globalEventsTurnedOffWarning,
  refuseGlobalEventsRevert,
} from './global-events.js';

export async function update(
  this: CloudTrailProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const desiredProperties = properties;
  properties = withRemovalDefaults(
    this.removalDefaults,
    resourceType,
    properties,
    previousProperties,
    context
  );
  this.logger.debug(`Updating CloudTrail Trail ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  refuseGlobalEventsRevert(
    logicalId,
    physicalId,
    resourceType,
    properties,
    previousProperties,
    context
  );

  // UpdateTrail keeps omitted fields, but CFn resets most removed ones ('' clears the strings).
  // CFn retains the CloudWatch Logs pair, so do not reset it.
  const s3BucketName = properties['S3BucketName'] as string | undefined;
  const s3KeyPrefix = clearOnUpdateRemoval(
    emptyToUndefined(properties['S3KeyPrefix']),
    emptyToUndefined(previousProperties['S3KeyPrefix']),
    ''
  );
  const isMultiRegionTrail = trailBoolean(properties['IsMultiRegionTrail']);
  const enableLogFileValidation = trailBoolean(properties['EnableLogFileValidation']);
  const isLogging = trailBoolean(properties['IsLogging']);
  const cwPair = resolveCloudWatchLogsPair(properties);
  if (cwPair.unusable !== undefined) {
    this.logger.warn(
      `CloudTrail Trail ${logicalId}: ${cwPair.unusable}. The trail's existing ` +
        `CloudWatch Logs wiring is left untouched for this update.`
    );
  }
  const cloudWatchLogsLogGroupArn = cwPair.logGroupArn;
  const cloudWatchLogsRoleArn = cwPair.roleArn;
  const kmsKeyId = clearOnUpdateRemoval(
    emptyToUndefined(properties['KMSKeyId']),
    emptyToUndefined(previousProperties['KMSKeyId']),
    ''
  );
  const snsTopicName = clearOnUpdateRemoval(
    emptyToUndefined(properties['SnsTopicName']),
    emptyToUndefined(previousProperties['SnsTopicName']),
    ''
  );
  const isOrganizationTrail = trailBoolean(properties['IsOrganizationTrail']);
  const recursiveLogging = trailBoolean(properties['RecursiveLogging']);
  const appliedBeforeFailure: string[] = [];

  // `attributes` REPLACES the recorded set, so return every key.
  let attributes: Record<string, unknown> | undefined;
  try {
    const globalEvents = await globalEventsForUpdate.call(
      this,
      physicalId,
      properties,
      previousProperties,
      context
    );
    const updated = await this.getClient().send(
      new UpdateTrailCommand({
        Name: physicalId,
        S3BucketName: s3BucketName,
        S3KeyPrefix: s3KeyPrefix,
        IsMultiRegionTrail: isMultiRegionTrail,
        IncludeGlobalServiceEvents: globalEvents.send,
        EnableLogFileValidation: enableLogFileValidation,
        CloudWatchLogsLogGroupArn: cloudWatchLogsLogGroupArn,
        CloudWatchLogsRoleArn: cloudWatchLogsRoleArn,
        KmsKeyId: kmsKeyId,
        SnsTopicName: snsTopicName,
        IsOrganizationTrail: isOrganizationTrail,
        RecursiveLogging: recursiveLogging,
      })
    );
    // With no TrailARN, leave `attributes` undefined so the engine does not replace the record
    // with `{}`.
    attributes = updated?.TrailARN
      ? trailAttributes(updated.TrailARN, updated.SnsTopicARN)
      : undefined;

    const caller = context?.replayingState ? 'rollback' : 'deploy';
    const keptNames = removalsLeftInPlace(properties, previousProperties, context);
    if (keptNames.length > 0) {
      this.logger.warn(leftInPlaceWarning(logicalId, keptNames, caller));
    }
    if (globalEvents.kept) this.logger.warn(globalEventsKeptWarning(logicalId, caller));
    if (globalEvents.turnedOff) this.logger.warn(globalEventsTurnedOffWarning(logicalId));

    // Only absent or [] resets selectors; a malformed value must not wipe them. Warn, not throw:
    // state replays can carry it.
    const basicRead = readListBlock(
      properties['EventSelectors'],
      'AWS::CloudTrail::Trail EventSelectors'
    );
    const advancedRead = readListBlock(
      properties['AdvancedEventSelectors'],
      'AWS::CloudTrail::Trail AdvancedEventSelectors'
    );
    for (const read of [basicRead, advancedRead]) {
      if (read.kind === 'unusable') {
        this.logger.warn(
          safeMsg`${read.detail} The trail's existing event selectors are left untouched for this update rather than reset to the AWS default.`
        );
      }
    }
    const selectorsUnusable = basicRead.kind === 'unusable' || advancedRead.kind === 'unusable';
    const newEventSelectors = listOf(basicRead);
    const newAdvancedSelectors = listOf(advancedRead);
    const oldEventSelectors = previousProperties['EventSelectors'];
    const oldAdvancedSelectors = previousProperties['AdvancedEventSelectors'];
    const hadAdvancedSelectors =
      Array.isArray(oldAdvancedSelectors) && oldAdvancedSelectors.length > 0;

    // An aggregation removal goes before a selector change; other aggregation changes go after it.
    const aggregationRead = readListBlock(
      properties['AggregationConfigurations'],
      'AWS::CloudTrail::Trail AggregationConfigurations'
    );
    if (aggregationRead.kind === 'unusable') {
      this.logger.warn(
        safeMsg`${aggregationRead.detail} The trail's existing aggregation configurations are left untouched for this update rather than cleared.`
      );
    }
    const newAggregation = listOf(aggregationRead);
    const aggregationChanged =
      aggregationRead.kind !== 'unusable' &&
      setKey(newAggregation) !== setKey(previousProperties['AggregationConfigurations']);
    const aggregationCleared = aggregationChanged && nonEmptyListOf(aggregationRead) === undefined;
    const putAggregation = async (): Promise<void> => {
      this.logger.debug(
        safeMsg`Updating aggregation configurations for CloudTrail Trail ${logicalId}`
      );
      await this.getClient().send(
        new PutEventConfigurationCommand({
          TrailName: physicalId,
          AggregationConfigurations: (newAggregation ??
            []) as unknown as AggregationConfiguration[],
        })
      );
    };
    if (aggregationCleared) {
      await putAggregation();
      appliedBeforeFailure.push('AggregationConfigurations was cleared');
    }

    if (
      !selectorsUnusable &&
      (JSON.stringify(newEventSelectors) !== JSON.stringify(oldEventSelectors) ||
        setKey(newAdvancedSelectors) !== setKey(oldAdvancedSelectors))
    ) {
      // `drift --revert` can send both lists; send only the one that differs from the live side.
      let basicToSend = newEventSelectors;
      let advancedToSend = newAdvancedSelectors;
      if (
        context?.desiredFromAwsReadback === true &&
        nonEmptyListOf(basicRead) !== undefined &&
        nonEmptyListOf(advancedRead) !== undefined
      ) {
        if (JSON.stringify(newEventSelectors) === JSON.stringify(oldEventSelectors)) {
          basicToSend = undefined;
        } else if (setKey(newAdvancedSelectors) === setKey(oldAdvancedSelectors)) {
          advancedToSend = undefined;
        }
      }
      const { members, isReset: isRemoval } = eventSelectorRequest(basicToSend, advancedToSend);
      this.logger.debug(
        isRemoval
          ? `Resetting event selectors to the AWS default for CloudTrail Trail ${logicalId}`
          : `Updating event selectors for CloudTrail Trail ${logicalId}`
      );
      try {
        await this.getClient().send(
          new PutEventSelectorsCommand({
            TrailName: physicalId,
            ...members,
          })
        );
        appliedBeforeFailure.push('the event selectors were updated');
      } catch (error) {
        // Tolerate only on reset. AWS spells it "advanced event selectors"; match `.detail`, not
        // `.summary`.
        const failure = describeAwsFailure(error);
        const message = withoutTrailIdentifiers(failure.detail, physicalId);
        const errorClass = error instanceof Error ? error.name : '';
        if (
          !isRemoval ||
          hadAdvancedSelectors ||
          ACCESS_DENIAL_CLASS.test(errorClass) ||
          !ADVANCED_SELECTOR_PHRASE.test(message)
        ) {
          throw error;
        }
        const m = maskerOrIdentity(context?.maskSecrets);
        const head =
          `CloudTrail Trail ${logicalId}: skipping the EventSelectors reset — the ` +
          `trail is using AdvancedEventSelectors, which AWS manages through a ` +
          `separate API, so there are no basic event selectors to clear (`;
        if (failure.redacted) this.logger.debug(m(`${head}${m(failure.detail)})`));
        this.logger.warn(m(`${head}${failure.redacted ? failure.summary : failure.detail})`));
      }
    }

    if (aggregationChanged && !aggregationCleared) {
      await putAggregation();
      appliedBeforeFailure.push('AggregationConfigurations was updated');
    }

    const insightSelectorsOf = (bag: Record<string, unknown>): InsightSelector[] | undefined =>
      withoutRefusedEmptyLists(resourceType, bag, 'update')['InsightSelectors'] as
        | InsightSelector[]
        | undefined;
    const newInsightSelectors = insightSelectorsOf(properties);
    const oldInsightSelectors = insightSelectorsOf(previousProperties);
    if (JSON.stringify(newInsightSelectors) !== JSON.stringify(oldInsightSelectors)) {
      this.logger.debug(`Updating insight selectors for CloudTrail Trail ${logicalId}`);
      await this.getClient().send(
        new PutInsightSelectorsCommand({
          TrailName: physicalId,
          InsightSelectors: newInsightSelectors ?? [],
        })
      );
    }

    // An absent IsLogging must not start logging: replayed state records can lack the key.
    const oldIsLogging = trailBoolean(previousProperties['IsLogging']);
    if (isLogging !== undefined && isLogging !== oldIsLogging) {
      if (isLogging === false) {
        this.logger.debug(`Stopping logging for CloudTrail Trail ${logicalId}`);
        await this.getClient().send(new StopLoggingCommand({ Name: physicalId }));
      } else {
        this.logger.debug(`Starting logging for CloudTrail Trail ${logicalId}`);
        await this.getClient().send(new StartLoggingCommand({ Name: physicalId }));
      }
    }

    await this.applyTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags']
    );

    this.logger.debug(`Successfully updated CloudTrail Trail ${logicalId}`);

    const skipped = [
      ...(selectorsUnusable ? ['EventSelectors', 'AdvancedEventSelectors'] : []),
      ...(aggregationRead.kind === 'unusable' ? ['AggregationConfigurations'] : []),
    ];
    if (skipped.length === 0)
      return { physicalId, wasReplaced: false, ...(attributes && { attributes }) };
    const needsLive = skipped.some(
      (key) => previousProperties[key] != null && !Array.isArray(previousProperties[key])
    );
    const live = needsLive ? await this.readLiveForRecord(physicalId, resourceType) : undefined;
    return {
      physicalId,
      wasReplaced: false,
      ...(attributes && { attributes }),
      effectiveProperties: retainPreviousLists(
        desiredProperties,
        previousProperties,
        skipped,
        live
      ),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update CloudTrail Trail ${logicalId}: ${text}` +
            (appliedBeforeFailure.length > 0
              ? ` (selector/aggregation writes already applied before this failure: ${appliedBeforeFailure.join('; ')})`
              : ''),
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
