import { SNSClient, GetTopicAttributesCommand, NotFoundException } from '@aws-sdk/client-sns';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import { generatedNameFor } from '../resource-name.js';
import { coerceCfnBoolean } from '../config-shape.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  UpdateContext,
  SecretMasker,
  ResourceNotFound,
} from '../../types/resource.js';
import { isAuxiliaryFailure } from '../auxiliary-failure.js';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { hasErrorName, nameHeldBefore, type NameHeldBefore } from './create-ownership.js';
import { create, createPreflight } from './sns-topic/create.js';
import {
  update,
  applyUpdate,
  subscribeInline,
  reconcileInlineSubscriptions,
} from './sns-topic/update.js';
import { deleteImpl } from './sns-topic/delete.js';
import { readCurrentState, importImpl } from './sns-topic/read-state.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { arnInRegion } from './orphan-absence-ids.js';
import { SNS_TOPIC_DRIFT_DEFAULT_FOLDS } from './sns-topic/shared.js';

export {
  SNS_MAXIMUM_MESSAGE_SIZE_DEFAULT,
  buildSubscriptionAttributes,
  buildDeliveryStatusAttributeMap,
  normalizeDeliveryStatusProtocol,
} from './sns-topic/shared.js';

const TOPIC_KEYS: readonly string[] = [
  'ArchivePolicy',
  'ContentBasedDeduplication',
  'DataProtectionPolicy',
  'DeliveryStatusLogging',
  'DisplayName',
  'FifoThroughputScope',
  'FifoTopic',
  'KmsMasterKeyId',
  'MaximumMessageSize',
  'SignatureVersion',
  'Tags',
  'TopicName',
  'TracingConfig',
];

export class SNSTopicProvider implements ResourceProvider {
  readonly resumingCreateTypes: ReadonlySet<string> = new Set(['AWS::SNS::Topic']);
  snsClient: SNSClient;
  logger: ConsoleLogger = getLogger().child('SNSTopicProvider');
  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::SNS::Topic',
      new Set([
        'TopicName',
        'FifoTopic',
        'ContentBasedDeduplication',
        'DisplayName',
        'KmsMasterKeyId',
        'Tags',
        'TracingConfig',
        'SignatureVersion',
        'ArchivePolicy',
        'DataProtectionPolicy',
        'DeliveryStatusLogging',
        'Subscription',
        'FifoThroughputScope',
        'MaximumMessageSize',
      ]),
    ],
  ]);

  callerIdentity: { account: string; partition: string } | undefined;

  constructor() {
    const awsClients = getAwsClients();
    this.snsClient = awsClients.sns;
  }

  async callerAccount(): Promise<{ account: string; partition: string }> {
    if (this.callerIdentity !== undefined) return this.callerIdentity;
    const identity = await getAwsClients().sts.send(new GetCallerIdentityCommand({}));
    const partition = identity.Arn?.split(':')[1];
    if (typeof identity.Account !== 'string' || !/^\d{12}$/.test(identity.Account) || !partition) {
      throw new Error('STS did not report a usable account and partition');
    }
    this.callerIdentity = { account: identity.Account, partition };
    return this.callerIdentity;
  }

  async topicHeldBefore(topicName: string): Promise<NameHeldBefore> {
    return nameHeldBefore(
      async () => {
        const region = await this.snsClient.config.region();
        const { account, partition } = await this.callerAccount();
        if (!region) throw new Error('the SNS client reported no region');
        await this.snsClient.send(
          new GetTopicAttributesCommand({
            TopicArn: `arn:${partition}:sns:${region}:${account}:${topicName}`,
          })
        );
        return true;
      },
      (error) => error instanceof NotFoundException || hasErrorName(error, ['NotFoundException'])
    );
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): ReturnType<typeof createPreflight> {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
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
    maskSecrets?: SecretMasker
  ): Promise<ResourceUpdateResult> {
    return applyUpdate.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      maskSecrets
    );
  }

  subscribeInline(
    topicArn: string,
    sub: Record<string, unknown>,
    logicalId: string,
    mask: MaskerFn
  ): Promise<void> {
    return subscribeInline.call(this, topicArn, sub, logicalId, mask);
  }

  reconcileInlineSubscriptions(
    topicArn: string,
    oldSubs: Array<Record<string, unknown>>,
    newSubs: Array<Record<string, unknown>>,
    logicalId: string,
    mask: MaskerFn
  ): Promise<void> {
    return reconcileInlineSubscriptions.call(this, topicArn, oldSubs, newSubs, logicalId, mask);
  }

  /** `build` must pass `error` as `cause` and be side-effect free: it runs twice. */
  wrapCaughtError(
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

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, properties, context);
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- consistent async signature with other providers
  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    switch (attributeName) {
      case 'TopicArn':
        return physicalId;
      case 'TopicName':
        return physicalId.split(':').pop();
      default:
        return undefined;
    }
  }

  readCurrentState(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, logicalId, resourceType, properties);
  }

  getDriftReadbackKeys(resourceType: string): readonly string[] {
    return resourceType === 'AWS::SNS::Topic' ? TOPIC_KEYS : [];
  }

  getDriftUnknownPaths(): string[] {
    return [];
  }

  /**
   * An unset TracingConfig / SignatureVersion reads '', but a reset writes the default; fold both
   * or it drifts forever.
   */
  canonicalizeDriftProperties(
    _resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    const out = { ...properties };
    let folded = false;
    for (const [key, unset] of SNS_TOPIC_DRIFT_DEFAULT_FOLDS) {
      if (out[key] !== undefined && String(out[key]) === unset) {
        out[key] = '';
        folded = true;
      }
    }
    return folded ? out : properties;
  }

  generatedCreateName(
    _resourceType: string,
    logicalId: string,
    properties: Record<string, unknown>
  ): string | undefined {
    if (properties['TopicName']) return undefined;
    return generatedNameFor('AWS::SNS::Topic', logicalId, { properties });
  }

  lookupNeedsResolvedProperties(
    _resourceType: string,
    properties: Record<string, unknown>
  ): boolean {
    const fifo = properties['FifoTopic'];
    return fifo !== undefined && fifo !== null && coerceCfnBoolean(fifo) === undefined;
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::SNS::Topic') return undefined;
    if (!arnInRegion(physicalId, 'sns', context.expectedRegion, /^[\w.-]+$/)) return undefined;
    return readAbsenceInRegion(
      this.snsClient,
      context.expectedRegion,
      async () => {
        const { Attributes } = await this.snsClient.send(
          new GetTopicAttributesCommand({ TopicArn: physicalId })
        );
        const arn = Attributes?.['TopicArn'];
        return arn === undefined || arn === physicalId ? false : undefined;
      },
      (error) => errorNamed(error, 'NotFoundException')
    );
  }
}
