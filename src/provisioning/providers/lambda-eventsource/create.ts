import {
  CreateEventSourceMappingCommand,
  ListEventSourceMappingsCommand,
  type EventSourcePosition,
} from '@aws-sdk/client-lambda';
import type { LambdaEventSourceMappingProvider } from '../lambda-eventsource-provider.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { CreateContext, ResourceCreateResult } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  refuseMalformedDesiredTags,
  DBPROXY_TAG_OPTIONS,
  DBPROXY_TAGS_WHAT,
} from '../../tag-list.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { replayedSendWindow, type AmbiguousCreateWindow } from '../ambiguous-create.js';
import {
  collectOrphanIds,
  orphanCommandRegionArg,
  reportPossibleOrphans,
} from '../orphan-report.js';
import { parseCfnTimestamp } from '../../../utils/cfn-timestamp.js';
import {
  createEventSourceMappingLatch,
  mappingsCreatedByThisProcess,
  replayableKafkaConfig,
  toSdkSelfManagedEventSource,
} from './shared.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { MAPPING_STALE_READ_GRACE_POLLS, waitForMappingSettled } from './settle-wait.js';

/**
 * Must make no AWS call: a destroy-then-create replacement runs this BEFORE deleting the old
 * mapping.
 */
export function createPreflight(
  this: LambdaEventSourceMappingProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { desiredTags: ReturnType<typeof refuseMalformedDesiredTags>; functionName: string } {
  const desiredTags = refuseMalformedDesiredTags(
    properties['Tags'],
    resourceType,
    logicalId,
    undefined,
    'Tags',
    DBPROXY_TAGS_WHAT,
    DBPROXY_TAG_OPTIONS
  );

  const functionName = properties['FunctionName'] as string;
  if (!functionName) {
    throw new ProvisioningError(
      `FunctionName is required for event source mapping ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  return { desiredTags, functionName };
}

export async function create(
  this: LambdaEventSourceMappingProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const log = this.operationSinks(context?.maskSecrets, properties);
  log.debug(`Creating event source mapping ${logicalId}`);
  const { desiredTags, functionName } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  let createdUuid: string | undefined;
  try {
    const params: import('@aws-sdk/client-lambda').CreateEventSourceMappingCommandInput = {
      FunctionName: functionName,
    };
    if (properties['EventSourceArn'])
      params.EventSourceArn = properties['EventSourceArn'] as string;
    if (properties['BatchSize']) params.BatchSize = properties['BatchSize'] as number;
    if (properties['StartingPosition'])
      params.StartingPosition = properties['StartingPosition'] as EventSourcePosition;
    if (properties['Enabled'] !== undefined) params.Enabled = properties['Enabled'] as boolean;
    // A declared `0` must be sent: omitting it leaves a Kafka / MQ / DocumentDB mapping on AWS's
    // 500 ms default.
    if (properties['MaximumBatchingWindowInSeconds'] !== undefined)
      params.MaximumBatchingWindowInSeconds = properties[
        'MaximumBatchingWindowInSeconds'
      ] as number;
    if (properties['MaximumRetryAttempts'] !== undefined)
      params.MaximumRetryAttempts = properties['MaximumRetryAttempts'] as number;
    if (properties['BisectBatchOnFunctionError'] !== undefined)
      params.BisectBatchOnFunctionError = properties['BisectBatchOnFunctionError'] as boolean;
    if (properties['MaximumRecordAgeInSeconds'])
      params.MaximumRecordAgeInSeconds = properties['MaximumRecordAgeInSeconds'] as number;
    if (properties['ParallelizationFactor'])
      params.ParallelizationFactor = properties['ParallelizationFactor'] as number;
    if (properties['FilterCriteria'])
      params.FilterCriteria = properties['FilterCriteria'] as {
        Filters?: Array<{ Pattern?: string }>;
      };
    if (properties['DestinationConfig'])
      params.DestinationConfig = properties[
        'DestinationConfig'
      ] as import('@aws-sdk/client-lambda').DestinationConfig;
    if (properties['TumblingWindowInSeconds'])
      params.TumblingWindowInSeconds = properties['TumblingWindowInSeconds'] as number;
    if (properties['FunctionResponseTypes'])
      params.FunctionResponseTypes = properties[
        'FunctionResponseTypes'
      ] as import('@aws-sdk/client-lambda').FunctionResponseType[];
    if (properties['SourceAccessConfigurations'])
      params.SourceAccessConfigurations = properties[
        'SourceAccessConfigurations'
      ] as import('@aws-sdk/client-lambda').SourceAccessConfiguration[];
    if (properties['SelfManagedEventSource'])
      params.SelfManagedEventSource = toSdkSelfManagedEventSource(
        properties['SelfManagedEventSource']
      );
    if (properties['SelfManagedKafkaEventSourceConfig'])
      params.SelfManagedKafkaEventSourceConfig = properties[
        'SelfManagedKafkaEventSourceConfig'
      ] as import('@aws-sdk/client-lambda').SelfManagedKafkaEventSourceConfig;
    const replayableKafka =
      context?.replayingState === true ? replayableKafkaConfig(properties) : undefined;
    if (replayableKafka !== undefined) {
      log.warn(
        safeMsg`AWS::Lambda::EventSourceMapping ${logicalId}: the state record holds ConsumptionMode Queue beside a member Lambda refuses with it, so the mapping it records never ran in Queue mode. Proceeding without ConsumptionMode: this create replays a cdkd state record.`
      );
      params.SelfManagedKafkaEventSourceConfig = replayableKafka;
    }
    if (properties['AmazonManagedKafkaEventSourceConfig'])
      params.AmazonManagedKafkaEventSourceConfig = properties[
        'AmazonManagedKafkaEventSourceConfig'
      ] as import('@aws-sdk/client-lambda').AmazonManagedKafkaEventSourceConfig;
    if (properties['DocumentDBEventSourceConfig'])
      params.DocumentDBEventSourceConfig = properties[
        'DocumentDBEventSourceConfig'
      ] as import('@aws-sdk/client-lambda').DocumentDBEventSourceConfig;
    if (properties['ScalingConfig'])
      params.ScalingConfig = properties[
        'ScalingConfig'
      ] as import('@aws-sdk/client-lambda').ScalingConfig;
    if (properties['Tags']) {
      params.Tags = Object.fromEntries(desiredTags.map((t) => [t.Key, t.Value]));
    }
    if (properties['KmsKeyArn'] !== undefined) params.KMSKeyArn = properties['KmsKeyArn'] as string;
    if (properties['LoggingConfig'] !== undefined)
      params.LoggingConfig = properties[
        'LoggingConfig'
      ] as import('@aws-sdk/client-lambda').EventSourceMappingLoggingConfig;
    if (properties['MetricsConfig'] !== undefined)
      params.MetricsConfig = properties[
        'MetricsConfig'
      ] as import('@aws-sdk/client-lambda').EventSourceMappingMetricsConfig;
    if (properties['ProvisionedPollerConfig'] !== undefined)
      params.ProvisionedPollerConfig = properties[
        'ProvisionedPollerConfig'
      ] as import('@aws-sdk/client-lambda').ProvisionedPollerConfig;
    if (properties['Queues']) params.Queues = properties['Queues'] as string[];
    if (properties['Topics']) params.Topics = properties['Topics'] as string[];
    if (properties['StartingPositionTimestamp'] !== undefined) {
      const raw = properties['StartingPositionTimestamp'];
      params.StartingPositionTimestamp =
        typeof raw === 'number'
          ? new Date(raw * 1000)
          : raw instanceof Date
            ? raw
            : parseCfnTimestamp(raw as string);
    }

    const orphanWindow = createEventSourceMappingLatch.take(logicalId);
    if (orphanWindow !== undefined) {
      await this.reportPossibleMappingOrphans(
        logicalId,
        orphanWindow,
        log,
        functionName,
        params.EventSourceArn
      );
    }
    const createClient = await this.getCreateClient();
    const attemptStartMs = Date.now();
    let response: import('@aws-sdk/client-lambda').CreateEventSourceMappingCommandOutput;
    try {
      response = await createClient.send(new CreateEventSourceMappingCommand(params));
    } catch (error) {
      createEventSourceMappingLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
      throw error;
    }

    const uuid = response.UUID;
    if (!uuid) {
      throw new Error('CreateEventSourceMapping did not return UUID');
    }
    mappingsCreatedByThisProcess.add(uuid);
    const replayWindow = replayedSendWindow(response, attemptStartMs);
    if (replayWindow !== undefined) {
      await this.reportPossibleMappingOrphans(
        logicalId,
        replayWindow,
        log,
        functionName,
        params.EventSourceArn
      );
    }

    // Report before the wait, so a deadline that drops the wait's error still journals the
    // mapping.
    createdUuid = uuid;
    reportCreatedResource(logicalId, resourceType, uuid);
    await waitForMappingSettled(
      this.lambdaClient,
      logicalId,
      uuid,
      coerceCfnBoolean(properties['Enabled']) ?? true,
      log,
      { staleReadGracePolls: 0, notFoundGracePolls: MAPPING_STALE_READ_GRACE_POLLS }
    );

    log.debug(`Successfully created event source mapping ${logicalId}: ${uuid}`);

    return {
      physicalId: uuid,
      attributes: {
        Id: uuid,
        // `Fn::GetAtt EventSourceMappingArn` resolves only from this: the ARN cannot be built from
        // the UUID physical id.
        EventSourceMappingArn: response.EventSourceMappingArn,
      },
      ...(replayableKafka !== undefined && {
        effectiveProperties: {
          ...properties,
          SelfManagedKafkaEventSourceConfig: replayableKafka,
        },
      }),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create event source mapping ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    if (createdUuid === undefined) throw thrown;
    throw markNonRetryable(markCreatedBeforeFailure(thrown, logicalId, resourceType, createdUuid));
  }
}

/**
 * Detection only: LastModified is not creation time and a match can be another deploy's mapping,
 * so never adopt or delete one.
 */
export async function reportPossibleMappingOrphans(
  this: LambdaEventSourceMappingProvider,
  logicalId: string,
  window: AmbiguousCreateWindow,
  log: MaskedLogSinks,
  functionName: string,
  sourceArn: string | undefined
): Promise<void> {
  const aws = pasteableAwsCommand(log.mask);
  const regionArg = await orphanCommandRegionArg(this.lambdaClient, aws);
  await reportPossibleOrphans(logicalId, window, log, {
    action: 'CreateEventSourceMapping',
    service: 'Lambda',
    listAction: 'ListEventSourceMappings',
    subject: `an event source mapping from ${sourceArn !== undefined ? log.value(sourceArn) : 'a self-managed event source'} to function ${log.value(functionName)}`,
    noun: 'event source mapping(s)',
    list: () =>
      collectOrphanIds(
        async (marker) => {
          const page = await this.lambdaClient.send(
            new ListEventSourceMappingsCommand({
              FunctionName: functionName,
              ...(sourceArn !== undefined && { EventSourceArn: sourceArn }),
              ...(marker && { Marker: marker }),
            })
          );
          return { items: page.EventSourceMappings ?? [], next: page.NextMarker };
        },
        (item) =>
          item.UUID &&
          !mappingsCreatedByThisProcess.has(item.UUID) &&
          item.LastModified !== undefined &&
          item.LastModified.getTime() >= window.floorMs
            ? item.UUID
            : undefined
      ),
    inspect: (id) => aws`aws lambda get-event-source-mapping --uuid ${id}${regionArg}`.render(),
  });
}
