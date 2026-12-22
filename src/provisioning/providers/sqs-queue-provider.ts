import {
  SQSClient,
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  ListQueueTagsCommand,
  SetQueueAttributesCommand,
  TagQueueCommand,
  UntagQueueCommand,
  QueueDoesNotExist,
} from '@aws-sdk/client-sqs';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { getLogger } from '../../utils/logger.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { stringifyValue } from '../../utils/stringify.js';
import { derivePartitionAndUrlSuffix } from '../../utils/aws-partition.js';
import { sqsQueueUrlInRegion } from './orphan-absence-ids.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { generatedNameFor } from '../resource-name.js';
import { coerceCfnBoolean } from '../config-shape.js';
import { lookupEachName } from '../name-lookup.js';
import { normalizeAwsTagsToCfn, resolveExplicitPhysicalId } from '../import-helpers.js';
import {
  planTagDiff,
  tagPlanWarning,
  refuseMalformedDesiredTags,
  type CfnTagEntry,
} from '../tag-list.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  CreateContext,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { markNotGone } from '../not-gone.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';

/**
 * SQS rejects "{}" for RedrivePolicy and clears it with ''; readCurrentState emits {} for no DLQ
 * and drift --revert replays it.
 */
function serializeRedrivePolicy(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object' && Object.keys(value as Record<string, unknown>).length === 0) {
    return '';
  }
  return JSON.stringify(value);
}

function serializeRedriveAllowPolicy(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

/**
 * CloudFormation keeps SqsManagedSseEnabled, DeduplicationScope and FifoThroughputLimit on
 * removal, so they are deliberately absent.
 */
const SQS_ATTRIBUTE_REMOVAL_RESET: Record<string, string> = {
  RedrivePolicy: '',
  RedriveAllowPolicy: '',
  KmsMasterKeyId: '',
  VisibilityTimeout: '30',
  MaximumMessageSize: '1048576',
  MessageRetentionPeriod: '345600',
  DelaySeconds: '0',
  ReceiveMessageWaitTimeSeconds: '0',
  KmsDataKeyReusePeriodSeconds: '300',
  ContentBasedDeduplication: 'false',
};

/**
 * Queues created before SQS's 1048576 default hold 262144, so a rollback replay restores the
 * observed size, not the default.
 */
function removalResetValue(cdkKey: string, context: UpdateContext | undefined): string {
  if (cdkKey === 'MaximumMessageSize' && context?.replayingState === true) {
    const raw = context.restoredObservedProperties?.['MaximumMessageSize'];
    const observed =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && /^\d+$/.test(raw)
          ? Number(raw)
          : NaN;
    if (Number.isInteger(observed) && observed >= 1024 && observed <= 1048576) {
      return String(observed);
    }
  }
  return SQS_ATTRIBUTE_REMOVAL_RESET[cdkKey]!;
}

const CDK_TO_SQS_ATTRIBUTES: Record<string, string> = {
  VisibilityTimeout: 'VisibilityTimeout',
  MaximumMessageSize: 'MaximumMessageSize',
  MessageRetentionPeriod: 'MessageRetentionPeriod',
  DelaySeconds: 'DelaySeconds',
  ReceiveMessageWaitTimeSeconds: 'ReceiveMessageWaitTimeSeconds',
  RedrivePolicy: 'RedrivePolicy',
  RedriveAllowPolicy: 'RedriveAllowPolicy',
  FifoQueue: 'FifoQueue',
  ContentBasedDeduplication: 'ContentBasedDeduplication',
  KmsMasterKeyId: 'KmsMasterKeyId',
  KmsDataKeyReusePeriodSeconds: 'KmsDataKeyReusePeriodSeconds',
  SqsManagedSseEnabled: 'SqsManagedSseEnabled',
  DeduplicationScope: 'DeduplicationScope',
  FifoThroughputLimit: 'FifoThroughputLimit',
};

export class SQSQueueProvider implements ResourceProvider {
  private sqsClient: SQSClient;
  private stsClient: STSClient;
  private logger = getLogger().child('SQSQueueProvider');
  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::SQS::Queue',
      new Set([
        'QueueName',
        'VisibilityTimeout',
        'MaximumMessageSize',
        'MessageRetentionPeriod',
        'DelaySeconds',
        'ReceiveMessageWaitTimeSeconds',
        'RedrivePolicy',
        'RedriveAllowPolicy',
        'FifoQueue',
        'ContentBasedDeduplication',
        'KmsMasterKeyId',
        'KmsDataKeyReusePeriodSeconds',
        'SqsManagedSseEnabled',
        'DeduplicationScope',
        'FifoThroughputLimit',
        'Tags',
      ]),
    ],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.sqsClient = awsClients.sqs;
    this.stsClient = awsClients.sts;
  }

  generatedCreateName(
    _resourceType: string,
    logicalId: string,
    properties: Record<string, unknown>
  ): string | undefined {
    if (properties['QueueName']) return undefined;
    return generatedNameFor('AWS::SQS::Queue', logicalId, { properties });
  }

  lookupNeedsResolvedProperties(
    _resourceType: string,
    properties: Record<string, unknown>
  ): boolean {
    const fifo = properties['FifoQueue'];
    return fifo !== undefined && fifo !== null && coerceCfnBoolean(fifo) === undefined;
  }

  async holderCreatedAt(_resourceType: string, physicalId: string): Promise<number | undefined> {
    const resp = await this.sqsClient.send(
      new GetQueueAttributesCommand({ QueueUrl: physicalId, AttributeNames: ['CreatedTimestamp'] })
    );
    const seconds = Number(resp.Attributes?.['CreatedTimestamp']);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
  }

  /**
   * Never use ListQueues: it is eventually consistent, and a missed queue gets adopted and later
   * deleted by rollback.
   */
  async lookupNames(_resourceType: string, names: readonly string[]): Promise<Map<string, string>> {
    return lookupEachName(names, 'sqs:GetQueueUrl', 10, async (name) => {
      try {
        const resp = await this.sqsClient.send(new GetQueueUrlCommand({ QueueName: name }));
        return resp.QueueUrl;
      } catch (err) {
        if (err instanceof QueueDoesNotExist) return undefined;
        throw err;
      }
    });
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties, context);
  }

  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): { desiredTags: CfnTagEntry[] } {
    const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
    return { desiredTags };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Creating SQS queue ${logicalId}`);
    const { desiredTags } = this.createPreflight(logicalId, resourceType, properties, context);

    const queueName =
      (properties['QueueName'] as string | undefined) ||
      (this.generatedCreateName(resourceType, logicalId, properties) as string);

    try {
      const attributes: Record<string, string> = {};
      for (const [cdkKey, sqsKey] of Object.entries(CDK_TO_SQS_ATTRIBUTES)) {
        if (properties[cdkKey] !== undefined) {
          const value = properties[cdkKey];
          if (cdkKey === 'RedrivePolicy' && typeof value === 'object') {
            attributes[sqsKey] = serializeRedrivePolicy(value);
          } else if (cdkKey === 'RedriveAllowPolicy') {
            attributes[sqsKey] = serializeRedriveAllowPolicy(value);
          } else if (cdkKey === 'FifoQueue' && coerceCfnBoolean(value) !== undefined) {
            attributes[sqsKey] = String(coerceCfnBoolean(value));
          } else {
            attributes[sqsKey] = stringifyValue(value);
          }
        }
      }

      const tags: Record<string, string> = {};
      for (const tag of desiredTags) {
        tags[tag.Key] = tag.Value;
      }

      const response = await this.sqsClient.send(
        new CreateQueueCommand({
          QueueName: queueName,
          ...(Object.keys(attributes).length > 0 && { Attributes: attributes }),
          ...(Object.keys(tags).length > 0 && { tags }),
        })
      );

      const queueUrl = response.QueueUrl;
      if (!queueUrl) {
        throw new Error('CreateQueue did not return QueueUrl');
      }

      this.logger.debug(`Successfully created SQS queue ${logicalId}: ${queueUrl}`);

      const arn = await this.constructArn(queueName);

      return {
        physicalId: queueUrl,
        attributes: {
          Arn: arn,
          QueueUrl: queueUrl,
          QueueName: queueName,
        },
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create SQS queue ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            queueName,
            cause
          )
      );
    }
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    this.logger.debug(`Updating SQS queue ${logicalId}: ${physicalId}`);
    // The SQS client sends to the QueueUrl's host but signs for its own region, so check the
    // region before any call.
    assertRegionMatch(
      context?.expectedRegion ? await this.sqsClient.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

    try {
      const attributes: Record<string, string> = {};
      for (const [cdkKey, sqsKey] of Object.entries(CDK_TO_SQS_ATTRIBUTES)) {
        if (cdkKey === 'FifoQueue') continue;

        if (properties[cdkKey] !== undefined) {
          const value = properties[cdkKey];
          if (cdkKey === 'RedrivePolicy' && typeof value === 'object') {
            attributes[sqsKey] = serializeRedrivePolicy(value);
          } else if (cdkKey === 'RedriveAllowPolicy') {
            attributes[sqsKey] = serializeRedriveAllowPolicy(value);
          } else {
            attributes[sqsKey] = stringifyValue(value);
          }
        } else if (
          previousProperties[cdkKey] !== undefined &&
          cdkKey in SQS_ATTRIBUTE_REMOVAL_RESET
        ) {
          attributes[sqsKey] = removalResetValue(cdkKey, context);
        }
      }

      if (Object.keys(attributes).length > 0) {
        await this.sqsClient.send(
          new SetQueueAttributesCommand({
            QueueUrl: physicalId,
            Attributes: attributes,
          })
        );
        this.logger.debug(`Updated attributes for SQS queue ${physicalId}`);
      }

      await this.applyTagDiff(
        physicalId,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags']
      );

      const getResponse = await this.sqsClient.send(
        new GetQueueAttributesCommand({
          QueueUrl: physicalId,
          AttributeNames: ['QueueArn'],
        })
      );

      // For a queue with no QueueName, take the name from its URL before re-deriving it: an
      // imported legacy-named queue would not match a re-derived name.
      const queueName =
        (properties['QueueName'] as string | undefined) ||
        physicalId.split('/').pop() ||
        generatedNameFor('AWS::SQS::Queue', logicalId, { properties });

      return {
        physicalId,
        wasReplaced: false,
        attributes: {
          Arn: getResponse.Attributes?.QueueArn,
          QueueUrl: physicalId,
          QueueName: queueName,
        },
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update SQS queue ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  /** build must pass error as cause and runs twice, so keep it a side-effect-free constructor call. */
  private wrapCaughtError(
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

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(`Deleting SQS queue ${logicalId}: ${physicalId}`);

    try {
      await this.sqsClient.send(new DeleteQueueCommand({ QueueUrl: physicalId }));
      this.logger.debug(`Successfully deleted SQS queue ${logicalId}`);
    } catch (error) {
      if (error instanceof QueueDoesNotExist) {
        const clientRegion = await this.sqsClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(`SQS queue ${physicalId} does not exist, skipping deletion`);
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete SQS queue ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      // Delete classifiers read 'NotFoundException' in a message as already deleted; only the
      // typed not-found means gone.
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  private async applyTagDiff(
    queueUrl: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown
  ): Promise<void> {
    const plan = planTagDiff(oldTagsRaw, newTagsRaw);
    const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
    if (tagWarning !== undefined) {
      this.logger.warn(tagWarning);
    }
    const tagsToAdd = Object.fromEntries(plan.set);
    const tagsToRemove = plan.remove;

    if (tagsToRemove.length > 0) {
      await this.sqsClient.send(
        new UntagQueueCommand({ QueueUrl: queueUrl, TagKeys: tagsToRemove })
      );
      this.logger.debug(`Removed ${tagsToRemove.length} tag(s) from SQS queue ${queueUrl}`);
    }
    if (Object.keys(tagsToAdd).length > 0) {
      await this.sqsClient.send(new TagQueueCommand({ QueueUrl: queueUrl, Tags: tagsToAdd }));
      this.logger.debug(
        `Added/updated ${Object.keys(tagsToAdd).length} tag(s) on SQS queue ${queueUrl}`
      );
    }
  }

  private async constructArn(queueName: string): Promise<string> {
    try {
      const identity = await this.stsClient.send(new GetCallerIdentityCommand({}));
      const accountId = identity.Account;
      const region = await this.sqsClient.config.region();
      const { partition } = derivePartitionAndUrlSuffix(region);
      return `arn:${partition}:sqs:${region}:${accountId}:${queueName}`;
    } catch {
      this.logger.warn('Failed to construct SQS ARN from STS, using placeholder');
      const { partition } = derivePartitionAndUrlSuffix(ambientRegion() ?? '');
      return `arn:${partition}:sqs:unknown:unknown:${queueName}`;
    }
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    switch (attributeName) {
      case 'QueueUrl':
        return physicalId;
      case 'QueueName':
        return physicalId.substring(physicalId.lastIndexOf('/') + 1);
      case 'Arn': {
        try {
          const resp = await this.sqsClient.send(
            new GetQueueAttributesCommand({
              QueueUrl: physicalId,
              AttributeNames: ['QueueArn'],
            })
          );
          return resp.Attributes?.['QueueArn'];
        } catch (err) {
          if (err instanceof QueueDoesNotExist) return undefined;
          throw err;
        }
      }
      default:
        return undefined;
    }
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return QUEUE_READBACK_KEYS;
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    let attributes: Record<string, string> | undefined;
    try {
      const resp = await this.sqsClient.send(
        new GetQueueAttributesCommand({
          QueueUrl: physicalId,
          AttributeNames: ['All'],
        })
      );
      attributes = resp.Attributes;
    } catch (err) {
      // SQS also answers QueueDoesNotExist for a queue in an account the caller cannot see; cdkd
      // records same-account URLs, so here it is read as gone.
      if (err instanceof QueueDoesNotExist) return RESOURCE_NOT_FOUND;
      throw err;
    }
    if (!attributes) return undefined;

    const result: Record<string, unknown> = {};

    const tail = physicalId.substring(physicalId.lastIndexOf('/') + 1);
    if (tail) result['QueueName'] = tail;

    const numeric: Array<keyof typeof CDK_TO_SQS_ATTRIBUTES> = [
      'VisibilityTimeout',
      'MaximumMessageSize',
      'MessageRetentionPeriod',
      'DelaySeconds',
      'ReceiveMessageWaitTimeSeconds',
      'KmsDataKeyReusePeriodSeconds',
    ];
    for (const key of numeric) {
      const v = attributes[key];
      if (v !== undefined) {
        const n = Number(v);
        if (!Number.isNaN(n)) result[key] = n;
      }
    }

    const bool: Array<keyof typeof CDK_TO_SQS_ATTRIBUTES> = [
      'FifoQueue',
      'ContentBasedDeduplication',
      'SqsManagedSseEnabled',
    ];
    for (const key of bool) {
      const v = attributes[key];
      if (v !== undefined) result[key] = v === 'true';
    }

    result['KmsMasterKeyId'] = attributes['KmsMasterKeyId'] ?? '';

    // Emit these only for FIFO queues: SQS rejects them on standard queues, so drift --revert
    // would fail on a '' placeholder.
    const isFifo = attributes['FifoQueue'] === 'true';
    if (isFifo) {
      result['DeduplicationScope'] = attributes['DeduplicationScope'] ?? '';
      result['FifoThroughputLimit'] = attributes['FifoThroughputLimit'] ?? '';
    }

    if (attributes['RedrivePolicy']) {
      try {
        result['RedrivePolicy'] = JSON.parse(attributes['RedrivePolicy']) as unknown;
      } catch {
        result['RedrivePolicy'] = attributes['RedrivePolicy'];
      }
    } else {
      result['RedrivePolicy'] = {};
    }

    if (attributes['RedriveAllowPolicy']) {
      try {
        result['RedriveAllowPolicy'] = JSON.parse(attributes['RedriveAllowPolicy']) as unknown;
      } catch {
        result['RedriveAllowPolicy'] = attributes['RedriveAllowPolicy'];
      }
    }

    try {
      const tagsResp = await this.sqsClient.send(
        new ListQueueTagsCommand({ QueueUrl: physicalId })
      );
      const tags = normalizeAwsTagsToCfn(tagsResp.Tags);
      result['Tags'] = tags;
    } catch (err) {
      if (err instanceof QueueDoesNotExist) return RESOURCE_NOT_FOUND;
      throw err;
    }

    return result;
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.knownPhysicalId) {
      try {
        await this.sqsClient.send(
          new GetQueueAttributesCommand({
            QueueUrl: input.knownPhysicalId,
            AttributeNames: ['QueueArn'],
          })
        );
        return { physicalId: input.knownPhysicalId, attributes: {} };
      } catch (err) {
        if (err instanceof QueueDoesNotExist) return null;
        throw err;
      }
    }

    const explicitName = resolveExplicitPhysicalId(input, 'QueueName');
    if (explicitName && !input.knownPhysicalId) {
      try {
        const resp = await this.sqsClient.send(new GetQueueUrlCommand({ QueueName: explicitName }));
        if (resp.QueueUrl) return { physicalId: resp.QueueUrl, attributes: {} };
        return null;
      } catch (err) {
        if (err instanceof QueueDoesNotExist) return null;
        throw err;
      }
    }

    // No aws:cdk:path tag walk: AWS rejects aws:-prefixed tag writes, so the tag never exists.
    return null;
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::SQS::Queue') return undefined;
    if (!sqsQueueUrlInRegion(physicalId, context.expectedRegion)) return undefined;
    return readAbsenceInRegion(
      this.sqsClient,
      context.expectedRegion,
      async () => {
        await this.sqsClient.send(
          new GetQueueAttributesCommand({
            QueueUrl: physicalId,
            AttributeNames: ['QueueArn'],
          })
        );
        return false;
      },
      (error) => errorNamed(error, 'QueueDoesNotExist', 'AWS.SimpleQueueService.NonExistentQueue')
    );
  }
}

const QUEUE_READBACK_KEYS = [
  'ContentBasedDeduplication',
  'DeduplicationScope',
  'DelaySeconds',
  'FifoQueue',
  'FifoThroughputLimit',
  'KmsDataKeyReusePeriodSeconds',
  'KmsMasterKeyId',
  'MaximumMessageSize',
  'MessageRetentionPeriod',
  'QueueName',
  'ReceiveMessageWaitTimeSeconds',
  'RedriveAllowPolicy',
  'RedrivePolicy',
  'SqsManagedSseEnabled',
  'Tags',
  'VisibilityTimeout',
] as const;
