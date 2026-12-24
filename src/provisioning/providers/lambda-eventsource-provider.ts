import { GetEventSourceMappingCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import type { DeleteContext } from '../region-check.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  UpdateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { lambdaFunctionNameForMask } from '../../utils/lambda-function-name.js';
import {
  createMaskedLogSinks,
  withDerivedNameMasks,
  type MaskedLogSinks,
  type MaskerFn,
} from '../masked-retry-logger.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries, type AmbiguousCreateWindow } from './ambiguous-create.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  create,
  createPreflight,
  reportPossibleMappingOrphans,
} from './lambda-eventsource/create.js';
import { update, applyUpdate, applyTagDiff } from './lambda-eventsource/update.js';
import type { MappingReplay } from './lambda-eventsource/kms-restore.js';
import { deleteImpl } from './lambda-eventsource/delete.js';
import {
  readCurrentState,
  canonicalizeDriftPair,
  importImpl,
} from './lambda-eventsource/read-state.js';
import { readAbsenceInRegion } from '../resource-absence.js';
import { isResourceNotFound } from './orphan-absence-ids.js';

export {
  classifyEventSource,
  resetEventSourceMappingCreateRetryStateForTests,
} from './lambda-eventsource/shared.js';

// FilterCriteria is excluded: an undecryptable filter is dropped from the read, so absence proves
// nothing.
const LAMBDA_ESM_READBACK_KEYS: readonly string[] = [
  'AmazonManagedKafkaEventSourceConfig',
  'BatchSize',
  'BisectBatchOnFunctionError',
  'DestinationConfig',
  'DocumentDBEventSourceConfig',
  'Enabled',
  'EventSourceArn',
  'FunctionName',
  'FunctionResponseTypes',
  'KmsKeyArn',
  'LoggingConfig',
  'MaximumBatchingWindowInSeconds',
  'MaximumRecordAgeInSeconds',
  'MaximumRetryAttempts',
  'MetricsConfig',
  'ParallelizationFactor',
  'ProvisionedPollerConfig',
  'Queues',
  'ScalingConfig',
  'SelfManagedEventSource',
  'SelfManagedKafkaEventSourceConfig',
  'SourceAccessConfigurations',
  'StartingPosition',
  'StartingPositionTimestamp',
  'Tags',
  'Topics',
  'TumblingWindowInSeconds',
];

export class LambdaEventSourceMappingProvider implements ResourceProvider {
  lambdaClient: LambdaClient;
  createClient: Promise<LambdaClient> | undefined;
  logger: ConsoleLogger = getLogger().child('LambdaEventSourceMappingProvider');
  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Lambda::EventSourceMapping',
      new Set([
        'FunctionName',
        'EventSourceArn',
        'BatchSize',
        'StartingPosition',
        'Enabled',
        'MaximumBatchingWindowInSeconds',
        'MaximumRetryAttempts',
        'BisectBatchOnFunctionError',
        'MaximumRecordAgeInSeconds',
        'ParallelizationFactor',
        'FilterCriteria',
        'DestinationConfig',
        'TumblingWindowInSeconds',
        'FunctionResponseTypes',
        'SourceAccessConfigurations',
        'SelfManagedEventSource',
        'SelfManagedKafkaEventSourceConfig',
        'AmazonManagedKafkaEventSourceConfig',
        'DocumentDBEventSourceConfig',
        'ScalingConfig',
        'Tags',
        // Queues / Topics are not createOnly in the schema, yet CloudFormation refuses a changed
        // Topics value, so update() refuses a change of either.
        // cfn-verdict: lambda-esm-queues-topics-change-keys (dated in scripts/cfn-verdicts.ts, #8006)
        'KmsKeyArn',
        'LoggingConfig',
        'MetricsConfig',
        'ProvisionedPollerConfig',
        'Queues',
        'Topics',
        'StartingPositionTimestamp',
      ]),
    ],
  ]);

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Lambda::EventSourceMapping',
      new Set([
        'FunctionName',
        'EventSourceArn',
        'SelfManagedEventSource',
        'StartingPosition',
        'StartingPositionTimestamp',
        'Queues',
        'Topics',
        'Tags',
        'SelfManagedKafkaEventSourceConfig',
        'AmazonManagedKafkaEventSourceConfig',
        'Enabled',
        'FilterCriteria',
        'ScalingConfig',
        'DestinationConfig',
        'MetricsConfig',
        'KmsKeyArn',
        'BatchSize',
        'MaximumBatchingWindowInSeconds',
        'MaximumRetryAttempts',
        'MaximumRecordAgeInSeconds',
        'ParallelizationFactor',
        'TumblingWindowInSeconds',
        'BisectBatchOnFunctionError',
        'FunctionResponseTypes',
        'SourceAccessConfigurations',
        'LoggingConfig',
        'ProvisionedPollerConfig',
        'DocumentDBEventSourceConfig',
      ]),
    ],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.lambdaClient = awsClients.lambda;
  }

  getCreateClient(): Promise<LambdaClient> {
    this.createClient ??= this.lambdaClient.config.region().then(
      (region) =>
        withoutServerErrorRetries(new LambdaClient({ ...ambientClientDefaults(), region })),
      (error: unknown) => {
        this.createClient = undefined;
        throw error;
      }
    );
    return this.createClient;
  }

  operationSinks(
    maskSecrets: MaskerFn | undefined,
    properties: Record<string, unknown>,
    previousProperties?: Record<string, unknown>
  ): MaskedLogSinks {
    const pairs: Array<readonly [unknown, string | undefined]> = [];
    for (const raw of [properties['FunctionName'], previousProperties?.['FunctionName']]) {
      if (typeof raw !== 'string') continue;
      pairs.push([raw, raw], [raw, lambdaFunctionNameForMask(raw)]);
    }
    return withDerivedNameMasks(this.logger, createMaskedLogSinks(this.logger, maskSecrets), pairs);
  }

  /**
   * AWS error text is persisted and can quote request values, so only its class reaches `build`,
   * which runs twice: keep it side-effect free and pass `cause`.
   */
  wrapMaskedError(
    log: MaskedLogSinks,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!(error instanceof Error)) return build(log.mask(failure.detail));
    if (!failure.redacted) return wrapMaskedAwsError(log.mask, error, build);
    log.debug(build(log.mask(failure.detail)).message);
    return markRedactedCause(
      build(`${log.mask(failure.summary)}${relayedNameCollision(failure.detail)}`)
    );
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): ReturnType<typeof createPreflight> {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  reportPossibleMappingOrphans(
    logicalId: string,
    window: AmbiguousCreateWindow,
    log: MaskedLogSinks,
    functionName: string,
    sourceArn: string | undefined
  ): Promise<void> {
    return reportPossibleMappingOrphans.call(this, logicalId, window, log, functionName, sourceArn);
  }

  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return update.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  applyUpdate(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    log: MaskedLogSinks,
    restoring: boolean,
    replay?: MappingReplay
  ): Promise<ResourceUpdateResult> {
    return applyUpdate.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      log,
      restoring,
      replay
    );
  }

  applyTagDiff(
    arn: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown,
    log: MaskedLogSinks
  ): Promise<void> {
    return applyTagDiff.call(this, arn, resourceType, logicalId, oldTagsRaw, newTagsRaw, log);
  }

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, properties, context);
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return LAMBDA_ESM_READBACK_KEYS;
  }

  readCurrentState(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, logicalId, resourceType, properties);
  }

  canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties?: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    return canonicalizeDriftPair.call(this, resourceType, baseline, aws, properties);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::Lambda::EventSourceMapping') return undefined;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(physicalId)) {
      return undefined;
    }
    return readAbsenceInRegion(
      this.lambdaClient,
      context.expectedRegion,
      async () => {
        const resp = await this.lambdaClient.send(
          new GetEventSourceMappingCommand({ UUID: physicalId })
        );
        return resp.UUID === physicalId ? false : undefined;
      },
      isResourceNotFound
    );
  }
}
