import { isDeepStrictEqual } from 'node:util';
import {
  GetEventSourceMappingCommand,
  UpdateEventSourceMappingCommand,
  TagResourceCommand,
  UntagResourceCommand,
} from '@aws-sdk/client-lambda';
import type { LambdaEventSourceMappingProvider } from '../lambda-eventsource-provider.js';
import {
  CdkdError,
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  planTagDiff,
  tagPlanWarning,
  refuseMalformedDesiredTags,
  DBPROXY_TAG_OPTIONS,
  DBPROXY_TAGS_WHAT,
} from '../../tag-list.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import {
  classifyEventSourceFromProperties,
  DEFAULT_BATCH_SIZE_BY_KIND,
  documentDbConfigForUpdate,
  EVENT_SOURCE_KIND_LABEL,
  KAFKA_CONSUMPTION_MODE_KEY,
  kafkaConfigForUpdate,
  KINDS_WITH_BISECT,
  KINDS_WITH_FUNCTION_RESPONSE_TYPES,
  KINDS_WITH_SOURCE_ACCESS_CONFIGURATIONS,
  KINDS_WITH_STREAM_NUMERICS,
  KINDS_WITH_ZERO_BATCHING_WINDOW_DEFAULT,
} from './shared.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import { waitForMappingSettled } from './settle-wait.js';
import { removedKmsKeyArn, type MappingReplay } from './kms-restore.js';
import { removedSourceAccessConfigurations } from './source-access-restore.js';
import {
  consumptionModeCheck,
  liveConsumptionModeDiffers,
  removesKafkaConsumerGroup,
} from './consumption-mode.js';

export async function update(
  this: LambdaEventSourceMappingProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const log = this.operationSinks(context?.maskSecrets, properties, previousProperties);
  refuseMalformedDesiredTags(
    properties['Tags'],
    resourceType,
    logicalId,
    physicalId,
    'Tags',
    DBPROXY_TAGS_WHAT,
    DBPROXY_TAG_OPTIONS
  );
  // UpdateEventSourceMapping takes no Queues / Topics, and CloudFormation refuses a changed Topics
  // value rather than replacing the mapping.
  // cfn-verdict: lambda-esm-queues-topics-change (dated in scripts/cfn-verdicts.ts, #8006)
  const restoring = context?.replayingState === true || context?.desiredFromAwsReadback === true;
  const refuseChange = (reason: string): void => {
    if (!restoring) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `${reason}; deploy with --replace to delete and recreate the mapping. A mapping that UpdateReplacePolicy: Retain keeps can block the new one`
      );
    }
    log.warn(
      safeMsg`AWS::Lambda::EventSourceMapping ${logicalId}: ${reason}. Proceeding without it: this update restores a recorded or read-back configuration.`
    );
  };
  for (const key of ['Queues', 'Topics'] as const) {
    if (JSON.stringify(properties[key]) === JSON.stringify(previousProperties[key])) continue;
    const cloudFormationRefuses =
      key === 'Topics' && properties[key] != null && previousProperties[key] != null;
    refuseChange(
      `${key} cannot be changed on an existing event source mapping ` +
        `(UpdateEventSourceMapping does not take it` +
        `${cloudFormationRefuses ? ', and CloudFormation refuses the change too' : ''})`
    );
  }
  const consumptionModeRefusal =
    `SelfManagedKafkaEventSourceConfig.${KAFKA_CONSUMPTION_MODE_KEY} cannot be changed on an ` +
    `existing event source mapping (UpdateEventSourceMapping refuses it)`;
  const modeCheck = consumptionModeCheck(properties, previousProperties, { restoring });
  if (modeCheck.kind === 'refuse') refuseChange(consumptionModeRefusal);
  if (modeCheck.kind === 'kept')
    log.warn(
      safeMsg`${logicalId} (${resourceType}): SelfManagedKafkaEventSourceConfig.${KAFKA_CONSUMPTION_MODE_KEY} ${restoring ? 'is absent from the configuration being restored' : 'was removed from the template'}; the mapping keeps ${String(modeCheck.mode)}, as CloudFormation keeps it. Declare the mode to keep it. To move to the default mode, remove the mapping from the template, deploy, then add it back; if its DeletionPolicy is Retain, first deploy without that policy, or the old mapping stays and can block the new one.`
    );
  // CloudFormation fails the removal of a block naming ConsumerGroupId (its re-create gets 409),
  // so refuse it too.
  // cfn-verdict: lambda-esm-kafka-queues-removal (dated in scripts/cfn-verdicts.ts, #8006)
  for (const key of [
    'SelfManagedKafkaEventSourceConfig',
    'AmazonManagedKafkaEventSourceConfig',
  ] as const) {
    if (removesKafkaConsumerGroup(properties[key], previousProperties[key])) {
      refuseChange(
        `${key} (with its ConsumerGroupId) cannot be removed from an existing event source ` +
          `mapping (CloudFormation re-creates the mapping for it, and the re-create is refused ` +
          `while this mapping exists, so its update fails)`
      );
    }
  }
  if (!restoring) {
    const blocking = leaveProvisionedDeclaredBlockers(properties, previousProperties);
    if (blocking.length > 0) {
      throw new ProvisioningError(
        `Failed to update event source mapping ${logicalId}: this update removes ` +
          `ProvisionedPollerConfig (leaving provisioned mode) but declares ` +
          `${blocking.map((b) => b.declared).join(', ')}, which Lambda accepts in provisioned ` +
          `mode only. Declare ${blocking.map((b) => b.remedy).join(', ')} (or remove ` +
          `${blocking.length === 1 ? 'it' : 'them'}) in this update, or keep ProvisionedPollerConfig`,
        resourceType,
        logicalId,
        physicalId
      );
    }
  }
  try {
    if (modeCheck.kind === 'read-live') {
      const live = await this.lambdaClient.send(
        new GetEventSourceMappingCommand({ UUID: physicalId })
      );
      if (liveConsumptionModeDiffers(modeCheck.want, live)) refuseChange(consumptionModeRefusal);
    }
    return await this.applyUpdate(
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      log,
      restoring,
      context?.replayingState === true
        ? {
            restoredObservedProperties: context.restoredObservedProperties,
            previousIsAttempted: context.previousIsAttempted !== undefined,
            warn: (message: string): void => log.warn(message),
          }
        : undefined
    );
  } catch (error) {
    if (error instanceof CdkdError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update event source mapping ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

/**
 * Only absent or `{}` turns provisioned mode off; any member, even PollerGroupName alone, keeps it
 * on.
 */
function pollerConfigOff(value: unknown): boolean {
  if (value === undefined) return true;
  return isPlainObject(value) && Object.values(value).every((member) => member === undefined);
}

function kafkaLeavesProvisionedMode(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): boolean {
  return (
    classifyEventSourceFromProperties(previousProperties) === 'kafka' &&
    !pollerConfigOff(previousProperties['ProvisionedPollerConfig']) &&
    pollerConfigOff(properties['ProvisionedPollerConfig'])
  );
}

function leaveProvisionedDeclaredBlockers(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): Array<{ declared: string; remedy: string }> {
  if (!kafkaLeavesProvisionedMode(properties, previousProperties)) return [];
  const blockers: Array<{ declared: string; remedy: string }> = [];
  if (coerceCfnBoolean(properties['BisectBatchOnFunctionError']) === true)
    blockers.push({
      declared: 'BisectBatchOnFunctionError: true',
      remedy: 'BisectBatchOnFunctionError: false',
    });
  for (const key of ['MaximumRetryAttempts', 'MaximumRecordAgeInSeconds'] as const) {
    const value = properties[key];
    if (value === undefined || Number(value) === -1) continue;
    // Do not echo the value: this message bypasses the masked sinks.
    blockers.push({ declared: `a finite ${key}`, remedy: `${key}: -1` });
  }
  return blockers;
}

type LambdaDestinationConfig = import('@aws-sdk/client-lambda').DestinationConfig;

/** Only an empty `Destination` clears it: Lambda ignores `{}` and refuses `{ OnFailure: {} }`. */
function clearedDestinationConfig(): LambdaDestinationConfig {
  return { OnFailure: { Destination: '' } };
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

function holdsDestination(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const onFailure = value['OnFailure'];
  if (!isPlainObject(onFailure)) return false;
  const destination = onFailure['Destination'];
  return destination !== undefined && destination !== null && destination !== '';
}

function destinationConfigForUpdate(
  value: unknown,
  previous: unknown
): LambdaDestinationConfig | undefined {
  if (holdsDestination(value)) return value as LambdaDestinationConfig;
  if (!isPlainObject(value)) return value as LambdaDestinationConfig;
  const onFailure = value['OnFailure'];
  if (onFailure !== undefined && !isPlainObject(onFailure)) return value as LambdaDestinationConfig;
  return holdsDestination(previous) ? clearedDestinationConfig() : undefined;
}

export async function applyUpdate(
  this: LambdaEventSourceMappingProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks,
  restoring: boolean,
  replay?: MappingReplay
): Promise<ResourceUpdateResult> {
  log.debug(`Updating event source mapping ${logicalId}: ${physicalId}`);
  const removed = (one = true): string =>
    restoring
      ? `${one ? 'is' : 'are'} absent from the configuration being restored`
      : `${one ? 'was' : 'were'} removed from the template`;

  const updateParams: import('@aws-sdk/client-lambda').UpdateEventSourceMappingCommandInput = {
    UUID: physicalId,
    FunctionName: properties['FunctionName'] as string,
  };
  // Test `!== undefined`, not truthiness: `0` and `[]` are meaningful inputs.
  if (properties['BatchSize'] !== undefined)
    updateParams.BatchSize = properties['BatchSize'] as number;
  if (properties['Enabled'] !== undefined) updateParams.Enabled = properties['Enabled'] as boolean;
  if (properties['MaximumBatchingWindowInSeconds'] !== undefined)
    updateParams.MaximumBatchingWindowInSeconds = properties[
      'MaximumBatchingWindowInSeconds'
    ] as number;
  if (properties['MaximumRetryAttempts'] !== undefined)
    updateParams.MaximumRetryAttempts = properties['MaximumRetryAttempts'] as number;
  if (properties['BisectBatchOnFunctionError'] !== undefined)
    updateParams.BisectBatchOnFunctionError = properties['BisectBatchOnFunctionError'] as boolean;
  if (properties['MaximumRecordAgeInSeconds'] !== undefined)
    updateParams.MaximumRecordAgeInSeconds = properties['MaximumRecordAgeInSeconds'] as number;
  if (properties['ParallelizationFactor'] !== undefined)
    updateParams.ParallelizationFactor = properties['ParallelizationFactor'] as number;
  // A drift revert's two sides hold the same recorded value for a filter Lambda could not decrypt;
  // sending it would overwrite the one AWS holds. A changed key still takes the filter with it.
  if (
    properties['FilterCriteria'] !== undefined &&
    !(
      restoring &&
      replay === undefined &&
      properties['KmsKeyArn'] === previousProperties['KmsKeyArn'] &&
      isDeepStrictEqual(properties['FilterCriteria'], previousProperties['FilterCriteria'])
    )
  )
    updateParams.FilterCriteria = properties['FilterCriteria'] as {
      Filters?: Array<{ Pattern?: string }>;
    };
  if (properties['DestinationConfig'] !== undefined)
    updateParams.DestinationConfig = destinationConfigForUpdate(
      properties['DestinationConfig'],
      previousProperties['DestinationConfig']
    );
  if (properties['TumblingWindowInSeconds'] !== undefined)
    updateParams.TumblingWindowInSeconds = properties['TumblingWindowInSeconds'] as number;
  if (properties['FunctionResponseTypes'] !== undefined)
    updateParams.FunctionResponseTypes = properties[
      'FunctionResponseTypes'
    ] as import('@aws-sdk/client-lambda').FunctionResponseType[];
  if (properties['SourceAccessConfigurations'] !== undefined)
    updateParams.SourceAccessConfigurations = properties[
      'SourceAccessConfigurations'
    ] as import('@aws-sdk/client-lambda').SourceAccessConfiguration[];
  if (properties['ScalingConfig'] !== undefined)
    updateParams.ScalingConfig = properties[
      'ScalingConfig'
    ] as import('@aws-sdk/client-lambda').ScalingConfig;
  const documentDb = documentDbConfigForUpdate(
    properties['DocumentDBEventSourceConfig'],
    previousProperties['DocumentDBEventSourceConfig'],
    replay?.previousIsAttempted === true
  );
  if (documentDb.send !== undefined)
    updateParams.DocumentDBEventSourceConfig =
      documentDb.send as import('@aws-sdk/client-lambda').DocumentDBEventSourceConfig;
  if (documentDb.unchangeable.length > 0)
    log.warn(
      safeMsg`${logicalId} (${resourceType}): DocumentDBEventSourceConfig.${documentDb.unchangeable.join(' / ')} cannot be changed on an existing event source mapping (UpdateEventSourceMapping refuses it, and CloudFormation leaves it as it is), so the mapping keeps reading its current ${documentDb.unchangeable.length === 1 ? 'value' : 'values'}. To read another database or collection, remove the mapping, deploy, then add it back.`
    );
  if (documentDb.fullDocumentKept)
    log.warn(
      safeMsg`${logicalId} (${resourceType}): DocumentDBEventSourceConfig.FullDocument ${removed()}; the mapping keeps its current value, as CloudFormation keeps it. Declare FullDocument: Default to turn the full-document lookup off.`
    );
  for (const key of [
    'SelfManagedKafkaEventSourceConfig',
    'AmazonManagedKafkaEventSourceConfig',
  ] as const) {
    const block = kafkaConfigForUpdate(properties[key], previousProperties[key], {
      restoring,
    });
    if (block !== undefined) updateParams[key] = block;
  }
  if (properties['KmsKeyArn'] !== undefined)
    updateParams.KMSKeyArn = properties['KmsKeyArn'] as string;
  if (properties['LoggingConfig'] !== undefined)
    updateParams.LoggingConfig = properties[
      'LoggingConfig'
    ] as import('@aws-sdk/client-lambda').EventSourceMappingLoggingConfig;
  if (properties['MetricsConfig'] !== undefined)
    updateParams.MetricsConfig = properties[
      'MetricsConfig'
    ] as import('@aws-sdk/client-lambda').EventSourceMappingMetricsConfig;
  if (properties['ProvisionedPollerConfig'] !== undefined)
    updateParams.ProvisionedPollerConfig = properties[
      'ProvisionedPollerConfig'
    ] as import('@aws-sdk/client-lambda').ProvisionedPollerConfig;

  const wasSet = (key: string): boolean =>
    previousProperties[key] !== undefined && properties[key] === undefined;
  const prevKind = classifyEventSourceFromProperties(previousProperties);

  if (wasSet('FilterCriteria')) updateParams.FilterCriteria = {};
  if (wasSet('ScalingConfig')) updateParams.ScalingConfig = {};
  if (wasSet('DestinationConfig') && holdsDestination(previousProperties['DestinationConfig']))
    updateParams.DestinationConfig = clearedDestinationConfig();

  if (wasSet('FunctionResponseTypes') && KINDS_WITH_FUNCTION_RESPONSE_TYPES.has(prevKind))
    updateParams.FunctionResponseTypes = [];
  if (wasSet('SourceAccessConfigurations')) {
    const restored = removedSourceAccessConfigurations(
      replay,
      logicalId,
      KINDS_WITH_SOURCE_ACCESS_CONFIGURATIONS.has(prevKind)
    );
    if (restored !== undefined) updateParams.SourceAccessConfigurations = restored;
    else if (!restoring)
      log.warn(
        safeMsg`${logicalId} (${resourceType}): SourceAccessConfigurations ${removed()}; the mapping keeps its current access configuration, as CloudFormation keeps it. Declare the entries you want instead.`
      );
  }

  if (wasSet('MetricsConfig')) updateParams.MetricsConfig = { Metrics: [] };

  if (wasSet('KmsKeyArn')) {
    const kms = removedKmsKeyArn(replay, logicalId);
    if (kms !== undefined) updateParams.KMSKeyArn = kms;
  }

  if (KINDS_WITH_STREAM_NUMERICS.has(prevKind)) {
    if (wasSet('MaximumRetryAttempts')) updateParams.MaximumRetryAttempts = -1;
    if (wasSet('MaximumRecordAgeInSeconds')) updateParams.MaximumRecordAgeInSeconds = -1;
    if (wasSet('ParallelizationFactor')) updateParams.ParallelizationFactor = 1;
    if (wasSet('TumblingWindowInSeconds')) updateParams.TumblingWindowInSeconds = 0;
  }

  if (
    wasSet('MaximumBatchingWindowInSeconds') &&
    KINDS_WITH_ZERO_BATCHING_WINDOW_DEFAULT.has(prevKind)
  )
    updateParams.MaximumBatchingWindowInSeconds = 0;

  if (wasSet('BatchSize')) {
    const defaultBatchSize = DEFAULT_BATCH_SIZE_BY_KIND.get(prevKind);
    if (defaultBatchSize !== undefined) updateParams.BatchSize = defaultBatchSize;
  }
  if (prevKind === 'kafka') {
    if (wasSet('LoggingConfig')) updateParams.LoggingConfig = {};
    if (wasSet('ProvisionedPollerConfig')) updateParams.ProvisionedPollerConfig = {};
  }

  if (wasSet('Enabled')) updateParams.Enabled = true;
  if (wasSet('BisectBatchOnFunctionError')) {
    if (KINDS_WITH_BISECT.has(prevKind)) updateParams.BisectBatchOnFunctionError = false;
    else if (prevKind === 'unknown')
      log.warn(
        safeMsg`${logicalId} (${resourceType}): BisectBatchOnFunctionError ${removed()}, but cdkd cannot tell this mapping's source kind, so the current AWS value is kept. Declare BisectBatchOnFunctionError: false to turn it off.`
      );
  }

  const kept: string[] = [];
  // CloudFormation keeps a removed MaximumRetryAttempts / MaximumRecordAgeInSeconds while a Kafka
  // mapping stays provisioned.
  const keptAsCfnKeeps: string[] = [];
  const kafkaStaysProvisioned =
    prevKind === 'kafka' &&
    !pollerConfigOff(previousProperties['ProvisionedPollerConfig']) &&
    !pollerConfigOff(properties['ProvisionedPollerConfig']);
  // Lambda refuses leaving provisioned mode with Bisect true or finite retries / record age, so
  // send undeclared ones at their defaults.
  const kafkaLeavesProvisioned = kafkaLeavesProvisionedMode(properties, previousProperties);
  if (kafkaLeavesProvisioned) {
    if (properties['BisectBatchOnFunctionError'] === undefined)
      updateParams.BisectBatchOnFunctionError = false;
    if (properties['MaximumRetryAttempts'] === undefined) updateParams.MaximumRetryAttempts = -1;
    if (properties['MaximumRecordAgeInSeconds'] === undefined)
      updateParams.MaximumRecordAgeInSeconds = -1;
  }
  if (wasSet('BatchSize') && !DEFAULT_BATCH_SIZE_BY_KIND.has(prevKind)) kept.push('BatchSize');
  if (
    wasSet('MaximumBatchingWindowInSeconds') &&
    !KINDS_WITH_ZERO_BATCHING_WINDOW_DEFAULT.has(prevKind) &&
    prevKind !== 'kafka'
  )
    kept.push('MaximumBatchingWindowInSeconds');
  if (!KINDS_WITH_STREAM_NUMERICS.has(prevKind)) {
    for (const key of [
      'MaximumRetryAttempts',
      'MaximumRecordAgeInSeconds',
      'ParallelizationFactor',
      'TumblingWindowInSeconds',
    ]) {
      if (!wasSet(key)) continue;
      if (
        kafkaLeavesProvisioned &&
        (key === 'MaximumRetryAttempts' || key === 'MaximumRecordAgeInSeconds')
      )
        continue;
      const measuredKeep =
        kafkaStaysProvisioned &&
        (key === 'MaximumRetryAttempts' || key === 'MaximumRecordAgeInSeconds');
      (measuredKeep ? keptAsCfnKeeps : kept).push(key);
    }
  }
  if (keptAsCfnKeeps.length > 0) {
    const one = keptAsCfnKeeps.length === 1;
    log.warn(
      safeMsg`${logicalId} (${resourceType}): ${one ? 'property' : 'properties'} ${keptAsCfnKeeps.join(', ')} ${removed(one)}; the Kafka mapping keeps its current ${one ? 'value' : 'values'}, as CloudFormation keeps ${one ? 'it' : 'them'}. Declare -1 for no limit instead.`
    );
  }
  if (wasSet('FunctionResponseTypes') && !KINDS_WITH_FUNCTION_RESPONSE_TYPES.has(prevKind))
    kept.push('FunctionResponseTypes');
  if (prevKind !== 'kafka') {
    if (wasSet('LoggingConfig')) kept.push('LoggingConfig');
    if (wasSet('ProvisionedPollerConfig') && prevKind !== 'sqs')
      kept.push('ProvisionedPollerConfig');
  }
  if (kept.length > 0) {
    const one = kept.length === 1;
    const source =
      prevKind === 'unknown'
        ? 'a mapping whose source kind cdkd cannot tell'
        : `this ${EVENT_SOURCE_KIND_LABEL[prevKind]} mapping`;
    log.warn(
      safeMsg`${logicalId} (${resourceType}): ${one ? 'property' : 'properties'} ${kept.join(', ')} ${removed(one)}; cdkd keeps the current AWS ${one ? 'value' : 'values'} on ${source}, since what CloudFormation resets there is not measured. Declare the ${one ? 'value' : 'values'} you want instead.`
    );
  }

  if (wasSet('DocumentDBEventSourceConfig'))
    log.warn(
      safeMsg`${logicalId} (${resourceType}): DocumentDBEventSourceConfig ${removed()}; the mapping keeps its current DocumentDB settings, as CloudFormation keeps them. Declare the block with the values you want instead.`
    );

  const updateResp = await this.lambdaClient.send(
    new UpdateEventSourceMappingCommand(updateParams)
  );
  await waitForMappingSettled(
    this.lambdaClient,
    logicalId,
    physicalId,
    coerceCfnBoolean(updateParams.Enabled),
    log,
    { ...(updateResp.State !== undefined && { answeredState: updateResp.State }) }
  );

  const eventSourceMappingArn = updateResp.EventSourceMappingArn;
  if (eventSourceMappingArn) {
    await this.applyTagDiff(
      eventSourceMappingArn,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags'],
      log
    );
  }

  log.debug(`Successfully updated event source mapping ${logicalId}`);

  return {
    physicalId,
    wasReplaced: false,
    attributes: {
      Id: physicalId,
      EventSourceMappingArn: updateResp.EventSourceMappingArn,
    },
    ...(documentDb.recorded !== undefined && {
      effectiveProperties: {
        ...properties,
        DocumentDBEventSourceConfig: documentDb.recorded,
      },
    }),
  };
}

export async function applyTagDiff(
  this: LambdaEventSourceMappingProvider,
  arn: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown,
  log: MaskedLogSinks
): Promise<void> {
  const plan = planTagDiff(oldTagsRaw, newTagsRaw, DBPROXY_TAG_OPTIONS);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    log.warn(tagWarning);
  }
  const tagsToAdd = Object.fromEntries(plan.set);
  const tagsToRemove = plan.remove;

  if (tagsToRemove.length > 0) {
    await this.lambdaClient.send(
      new UntagResourceCommand({ Resource: arn, TagKeys: tagsToRemove })
    );
    log.debug(`Removed ${tagsToRemove.length} tag(s) from EventSourceMapping ${arn}`);
  }
  if (Object.keys(tagsToAdd).length > 0) {
    await this.lambdaClient.send(new TagResourceCommand({ Resource: arn, Tags: tagsToAdd }));
    log.debug(`Added/updated ${Object.keys(tagsToAdd).length} tag(s) on EventSourceMapping ${arn}`);
  }
}
