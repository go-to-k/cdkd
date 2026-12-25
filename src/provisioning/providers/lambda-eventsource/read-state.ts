import {
  GetEventSourceMappingCommand,
  ListTagsCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-lambda';
import type { LambdaEventSourceMappingProvider } from '../lambda-eventsource-provider.js';
import { definedAttributes } from '../../attribute-map.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { noteUnreadKeys } from '../../unread-keys.js';
import type {
  ReadCurrentStateContext,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { parseLambdaFunctionAddress } from '../../../utils/lambda-function-name.js';
import {
  classifyEventSource,
  consumptionModeOf,
  enabledFromState,
  KAFKA_CONSUMPTION_MODE_KEY,
  KAFKA_DEFAULT_CONSUMPTION_MODE,
  KINDS_WITH_FUNCTION_RESPONSE_TYPES,
  KINDS_WITH_SOURCE_ACCESS_CONFIGURATIONS,
  toCfnSelfManagedEventSource,
} from './shared.js';

export async function readCurrentState(
  this: LambdaEventSourceMappingProvider,
  physicalId: string,
  logicalId: string,
  _resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let resp;
  try {
    resp = await this.lambdaClient.send(new GetEventSourceMappingCommand({ UUID: physicalId }));
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }

  const result: Record<string, unknown> = {};

  if (resp.FunctionArn !== undefined) {
    // Match only the unqualified ARN: a qualified ARN's last segment is the alias or version, not
    // the function name.
    const stateFn = properties?.['FunctionName'];
    const live = parseLambdaFunctionAddress(resp.FunctionArn);
    if (
      typeof stateFn === 'string' &&
      !stateFn.includes(':') &&
      live?.region !== undefined &&
      live.name === stateFn
    ) {
      result['FunctionName'] = stateFn;
    } else {
      result['FunctionName'] = resp.FunctionArn;
    }
  }
  if (resp.EventSourceArn !== undefined) result['EventSourceArn'] = resp.EventSourceArn;
  if (resp.BatchSize !== undefined) result['BatchSize'] = resp.BatchSize;
  if (resp.StartingPosition !== undefined) result['StartingPosition'] = resp.StartingPosition;
  if (resp.MaximumBatchingWindowInSeconds !== undefined) {
    result['MaximumBatchingWindowInSeconds'] = resp.MaximumBatchingWindowInSeconds;
  }
  if (resp.MaximumRetryAttempts !== undefined) {
    result['MaximumRetryAttempts'] = resp.MaximumRetryAttempts;
  }
  if (resp.BisectBatchOnFunctionError !== undefined) {
    result['BisectBatchOnFunctionError'] = resp.BisectBatchOnFunctionError;
  }
  if (resp.MaximumRecordAgeInSeconds !== undefined) {
    result['MaximumRecordAgeInSeconds'] = resp.MaximumRecordAgeInSeconds;
  }
  if (resp.ParallelizationFactor !== undefined) {
    result['ParallelizationFactor'] = resp.ParallelizationFactor;
  }
  if (resp.FilterCriteria !== undefined) result['FilterCriteria'] = resp.FilterCriteria;
  else if (resp.FilterCriteriaError !== undefined) {
    // Lambda answers without a filter it could not decrypt: unread, not unset.
    this.logger.warn(
      safeMsg`Event source mapping ${logicalId}: FilterCriteria not read (Lambda could not decrypt it; allow kms:Decrypt on its key), so it is not compared.`
    );
    noteUnreadKeys(context, ['FilterCriteria']);
  }
  if (resp.DestinationConfig !== undefined) {
    result['DestinationConfig'] = resp.DestinationConfig;
  }
  if (resp.TumblingWindowInSeconds !== undefined) {
    result['TumblingWindowInSeconds'] = resp.TumblingWindowInSeconds;
  }
  const kind = classifyEventSource(resp);
  if (KINDS_WITH_FUNCTION_RESPONSE_TYPES.has(kind)) {
    result['FunctionResponseTypes'] = resp.FunctionResponseTypes
      ? [...resp.FunctionResponseTypes]
      : [];
  } else if (resp.FunctionResponseTypes !== undefined) {
    result['FunctionResponseTypes'] = [...resp.FunctionResponseTypes];
  }
  if (KINDS_WITH_SOURCE_ACCESS_CONFIGURATIONS.has(kind)) {
    result['SourceAccessConfigurations'] = resp.SourceAccessConfigurations ?? [];
  } else if (resp.SourceAccessConfigurations !== undefined) {
    result['SourceAccessConfigurations'] = resp.SourceAccessConfigurations;
  }
  if (resp.SelfManagedEventSource !== undefined) {
    result['SelfManagedEventSource'] = toCfnSelfManagedEventSource(resp.SelfManagedEventSource);
  }
  if (resp.SelfManagedKafkaEventSourceConfig !== undefined) {
    result['SelfManagedKafkaEventSourceConfig'] = resp.SelfManagedKafkaEventSourceConfig;
  }
  if (resp.AmazonManagedKafkaEventSourceConfig !== undefined) {
    result['AmazonManagedKafkaEventSourceConfig'] = resp.AmazonManagedKafkaEventSourceConfig;
  }
  if (resp.DocumentDBEventSourceConfig !== undefined) {
    result['DocumentDBEventSourceConfig'] = resp.DocumentDBEventSourceConfig;
  }
  if (resp.ScalingConfig !== undefined) result['ScalingConfig'] = resp.ScalingConfig;
  // Emit only when present: a default placeholder would report drift on every clean run.
  if (resp.KMSKeyArn !== undefined) result['KmsKeyArn'] = resp.KMSKeyArn;
  if (resp.LoggingConfig !== undefined) result['LoggingConfig'] = resp.LoggingConfig;
  if (resp.MetricsConfig !== undefined) result['MetricsConfig'] = resp.MetricsConfig;
  if (resp.ProvisionedPollerConfig !== undefined)
    result['ProvisionedPollerConfig'] = resp.ProvisionedPollerConfig;
  if (resp.Queues !== undefined) result['Queues'] = [...resp.Queues];
  if (resp.Topics !== undefined) result['Topics'] = [...resp.Topics];
  if (resp.StartingPositionTimestamp !== undefined) {
    const raw = resp.StartingPositionTimestamp;
    const date = raw instanceof Date ? raw : new Date(raw as string);
    result['StartingPositionTimestamp'] = Math.floor(date.getTime() / 1000);
  }

  if (resp.State !== undefined) result['Enabled'] = enabledFromState(resp.State, properties);

  // Always emit `[]` so a console-side tag add on an untagged mapping shows as drift.
  let tags: Array<{ Key: string; Value: string }> = [];
  if (resp.EventSourceMappingArn) {
    try {
      const tagsResp = await this.lambdaClient.send(
        new ListTagsCommand({ Resource: resp.EventSourceMappingArn })
      );
      const tagMap = tagsResp.Tags ?? {};
      tags = Object.entries(tagMap)
        .filter(([k]) => !k.startsWith('aws:'))
        .map(([Key, Value]) => ({ Key, Value }))
        .sort((a, b) => a.Key.localeCompare(b.Key));
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
      // Other failures must throw: the `[]` placeholder would read as "no tags" and report a
      // removal.
      throw err;
    }
  }
  result['Tags'] = tags;

  return result;
}

export async function canonicalizeDriftPair(
  this: LambdaEventSourceMappingProvider,
  _resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties?: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  const key = 'SelfManagedKafkaEventSourceConfig';
  const block = baseline[key];
  if (
    typeof block !== 'object' ||
    block === null ||
    Array.isArray(block) ||
    KAFKA_CONSUMPTION_MODE_KEY in block ||
    consumptionModeOf(aws) !== KAFKA_DEFAULT_CONSUMPTION_MODE ||
    consumptionModeOf(properties ?? {}) !== KAFKA_DEFAULT_CONSUMPTION_MODE ||
    (aws[key] as Record<string, unknown> | undefined)?.[KAFKA_CONSUMPTION_MODE_KEY] === undefined
  ) {
    return { baseline, aws };
  }
  return {
    baseline: {
      ...baseline,
      [key]: { ...block, [KAFKA_CONSUMPTION_MODE_KEY]: KAFKA_DEFAULT_CONSUMPTION_MODE },
    },
    aws,
  };
}

export async function importImpl(
  this: LambdaEventSourceMappingProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (!input.knownPhysicalId) return null;
  let resp;
  try {
    resp = await this.lambdaClient.send(
      new GetEventSourceMappingCommand({ UUID: input.knownPhysicalId })
    );
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return null;
    throw err;
  }
  return {
    physicalId: input.knownPhysicalId,
    attributes: definedAttributes({
      Id: input.knownPhysicalId,
      EventSourceMappingArn: resp.EventSourceMappingArn,
    }),
  };
}
