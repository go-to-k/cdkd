import {
  KinesisClient,
  RegisterStreamConsumerCommand,
  DeregisterStreamConsumerCommand,
  DescribeStreamConsumerCommand,
  ListTagsForResourceCommand,
  TagResourceCommand,
  UntagResourceCommand,
  ResourceNotFoundException,
  type ConsumerDescription,
} from '@aws-sdk/client-kinesis';
import { halfTimeoutWaitCapMs, sdkWaitPolls } from '../resource-timeout-registry.js';
import { getLogger } from '../../utils/logger.js';
import { deployReplaceCommand } from '../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  CdkdError,
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { normalizeAwsTagsToCfn } from '../import-helpers.js';
import {
  planTagDiff,
  tagPlanWarning,
  refuseMalformedDesiredTags,
  type CfnTagEntry,
} from '../tag-list.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { unchangedBehindSecretReference } from '../secret-reference-immutable.js';
import {
  createMaskedLogSinks,
  maskerOrIdentity,
  withDerivedNameMasks,
  type MaskerFn,
} from '../masked-retry-logger.js';
import { markNotGone } from '../not-gone.js';
import { waitForGoneAfterDelete } from '../delete-gone-wait.js';
import {
  wrapMaskedAwsError,
  markRedactedCause,
  relayedNameCollision,
} from '../../deployment/retryable-errors.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { reportCreatedResource } from '../created-resource-sink.js';
import { deadlineSleep } from '../../deployment/resource-deadline.js';
import { waitReads } from '../status-read-again.js';

const CONSUMER_DELETE_POLL_INTERVAL_MS = 1_000;
const CONSUMER_DELETE_MAX_WAIT_MS = 5 * 60 * 1000;

/** Split at the LAST `/consumer/`: a stream may itself be named `consumer`. */
function consumerArnParts(
  consumerArn: string
): { streamArn: string; consumerName: string } | undefined {
  const marker = '/consumer/';
  const at = consumerArn.lastIndexOf(marker);
  if (at <= 0) return undefined;
  const rest = consumerArn.slice(at + marker.length);
  const colon = rest.lastIndexOf(':');
  if (colon <= 0) return undefined;
  return { streamArn: consumerArn.slice(0, at), consumerName: rest.slice(0, colon) };
}

export class KinesisStreamConsumerProvider implements ResourceProvider {
  private client: KinesisClient | undefined;
  private createClient: KinesisClient | undefined;
  private readonly providerRegion = ambientRegion();
  private logger = getLogger().child('KinesisStreamConsumerProvider');

  /** `build` runs twice: it must be a side-effect-free constructor call, with `error` as `cause`. */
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

  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::Kinesis::StreamConsumer', new Set(['ConsumerName', 'StreamARN', 'Tags'])],
  ]);

  private getClient(): KinesisClient {
    if (!this.client) {
      this.client = new KinesisClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
      this.createClient = withoutServerErrorRetries(
        new KinesisClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        })
      );
    }
    return this.client;
  }

  /**
   * No 5xx SDK retry: `RegisterStreamConsumer` has no idempotency token, so a replay collides with
   * its own successful send.
   */
  private getCreateClient(): KinesisClient {
    this.getClient();
    return this.createClient as KinesisClient;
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
  ): { tagList: CfnTagEntry[]; consumerName: string; streamArn: string } {
    const tagList = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
    const consumerName = properties['ConsumerName'] as string | undefined;
    const streamArn = properties['StreamARN'] as string | undefined;

    if (!consumerName) {
      throw new ProvisioningError(
        'AWS::Kinesis::StreamConsumer requires ConsumerName',
        resourceType,
        logicalId
      );
    }
    if (!streamArn) {
      throw new ProvisioningError(
        'AWS::Kinesis::StreamConsumer requires StreamARN',
        resourceType,
        logicalId
      );
    }
    return { tagList, consumerName, streamArn };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const { tagList, consumerName, streamArn } = this.createPreflight(
      logicalId,
      resourceType,
      properties,
      context
    );

    this.logger.debug(`Registering Kinesis stream consumer ${logicalId}: ${consumerName}`);

    const tagMap = tagListToMap(tagList);

    let createdArn: string | undefined;
    try {
      const resp = await this.getCreateClient().send(
        new RegisterStreamConsumerCommand({
          StreamARN: streamArn,
          ConsumerName: consumerName,
          ...(tagMap && Object.keys(tagMap).length > 0 ? { Tags: tagMap } : {}),
        })
      );

      const consumer = resp.Consumer;
      if (!consumer?.ConsumerARN || !consumer.ConsumerName) {
        throw new ProvisioningError(
          'RegisterStreamConsumer did not return ConsumerARN/ConsumerName',
          resourceType,
          logicalId
        );
      }

      const consumerArn = consumer.ConsumerARN;
      createdArn = consumerArn;
      reportCreatedResource(logicalId, resourceType, consumerArn);
      await this.waitForConsumerActive(consumerArn);

      this.logger.debug(`Successfully registered Kinesis stream consumer ${logicalId}`);

      return {
        physicalId: consumerArn,
        attributes: {
          ConsumerARN: consumerArn,
          ConsumerName: consumer.ConsumerName,
          ConsumerStatus: consumer.ConsumerStatus,
          ConsumerCreationTimestamp: consumer.ConsumerCreationTimestamp?.toISOString() ?? undefined,
          Id: consumerArn,
          StreamARN: streamArn,
        },
      };
    } catch (error) {
      const thrown =
        error instanceof ProvisioningError
          ? error
          : this.wrapCaughtError(
              maskerOrIdentity(context?.maskSecrets),
              error,
              (text) =>
                new ProvisioningError(
                  `Failed to register Kinesis stream consumer ${logicalId}: ${text}`,
                  resourceType,
                  logicalId,
                  consumerName,
                  error instanceof Error ? error : undefined
                )
            );
      if (createdArn) markCreatedBeforeFailure(thrown, logicalId, resourceType, createdArn);
      throw thrown;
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
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
    const fromArn = consumerArnParts(physicalId);
    const { mask } = withDerivedNameMasks(
      this.logger,
      createMaskedLogSinks(this.logger, context?.maskSecrets),
      [
        [previousProperties['ConsumerName'], fromArn?.consumerName],
        [previousProperties['StreamARN'], fromArn?.streamArn],
      ]
    );
    try {
      return await this.applyUpdate(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        mask
      );
    } catch (error) {
      if (error instanceof CdkdError) throw error;
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update Kinesis stream consumer ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  private async applyUpdate(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    maskSecrets: MaskerFn | undefined
  ): Promise<ResourceUpdateResult> {
    const newConsumerName = properties['ConsumerName'];
    const oldConsumerName = previousProperties['ConsumerName'];
    const newStreamArn = properties['StreamARN'];
    const oldStreamArn = previousProperties['StreamARN'];

    // Secrets are recorded as references but arrive resolved; the consumer ARN decides whether
    // they changed.
    const fromArn = consumerArnParts(physicalId);
    const unchanged = async (
      key: string,
      desired: unknown,
      previous: unknown,
      fromId?: string
    ): Promise<boolean> =>
      desired === previous ||
      unchangedBehindSecretReference({
        resourceType,
        key,
        desired,
        previous,
        physicalName: fromId,
      });
    if (
      !(await unchanged('ConsumerName', newConsumerName, oldConsumerName, fromArn?.consumerName)) ||
      !(await unchanged('StreamARN', newStreamArn, oldStreamArn, fromArn?.streamArn))
    ) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `AWS::Kinesis::StreamConsumer ConsumerName / StreamARN are immutable on AWS — there is no UpdateStreamConsumer API; every change registers a new consumer (RegisterStreamConsumer). Re-deploy with ${deployReplaceCommand()}, or destroy + redeploy.`
      );
    }

    await this.applyTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags'],
      maskSecrets
    );

    // Leave undefined on a failed read: a returned map replaces the record, so `{}` erases
    // create's attributes.
    let attrs: Record<string, unknown> | undefined;
    try {
      const resp = await this.getClient().send(
        new DescribeStreamConsumerCommand({ ConsumerARN: physicalId })
      );
      const desc = resp.ConsumerDescription;
      if (desc) {
        attrs = consumerAttributes(desc);
      }
    } catch (err) {
      this.logger.debug(
        maskerOrIdentity(maskSecrets)(
          `DescribeStreamConsumer(${physicalId}) failed: ${describeAwsFailure(err).detail}`
        )
      );
    }

    return {
      physicalId,
      wasReplaced: false,
      ...(attrs !== undefined && { attributes: attrs }),
    };
  }

  /** A DELETING consumer still holds its name, so delete must wait until it is gone. */
  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(`Deregistering Kinesis stream consumer ${logicalId}: ${physicalId}`);
    try {
      await this.getClient().send(new DeregisterStreamConsumerCommand({ ConsumerARN: physicalId }));
    } catch (error) {
      if (error instanceof ResourceNotFoundException) {
        const clientRegion = await this.getClient().config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(`Kinesis stream consumer ${physicalId} not found, skipping`);
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to deregister Kinesis stream consumer ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      // Delete classifiers read `NotFoundException` in a message as already deleted; only the
      // typed not-found means gone.
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }

    await waitForGoneAfterDelete({
      what: `Kinesis stream consumer ${physicalId}`,
      resourceType,
      describe: () => this.readConsumerStatusForDelete(physicalId),
      logger: this.logger,
      pollIntervalMs: CONSUMER_DELETE_POLL_INTERVAL_MS,
      maxWaitMs: halfTimeoutWaitCapMs(resourceType, CONSUMER_DELETE_MAX_WAIT_MS),
    });
    this.logger.debug(`Successfully deregistered Kinesis stream consumer ${logicalId}`);
  }

  private async readConsumerStatusForDelete(consumerArn: string): Promise<string | undefined> {
    try {
      const response = await this.getClient().send(
        new DescribeStreamConsumerCommand({ ConsumerARN: consumerArn })
      );
      return response.ConsumerDescription?.ConsumerStatus ?? 'UNKNOWN';
    } catch (error) {
      if (error instanceof ResourceNotFoundException) return undefined;
      throw error;
    }
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    if (attributeName === 'ConsumerARN' || attributeName === 'Id') {
      return physicalId;
    }
    const resp = await this.getClient().send(
      new DescribeStreamConsumerCommand({ ConsumerARN: physicalId })
    );
    const desc = resp.ConsumerDescription;
    if (!desc) return undefined;
    switch (attributeName) {
      case 'ConsumerName':
        return desc.ConsumerName;
      case 'ConsumerStatus':
        return desc.ConsumerStatus;
      case 'ConsumerCreationTimestamp':
        return desc.ConsumerCreationTimestamp?.toISOString() ?? undefined;
      case 'StreamARN':
        return desc.StreamARN;
      default:
        return undefined;
    }
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return STREAM_CONSUMER_READBACK_KEYS;
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    if (resourceType !== 'AWS::Kinesis::StreamConsumer') return undefined;

    let desc;
    try {
      const resp = await this.getClient().send(
        new DescribeStreamConsumerCommand({ ConsumerARN: physicalId })
      );
      desc = resp.ConsumerDescription;
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
      throw err;
    }
    if (!desc) return undefined;

    const result: Record<string, unknown> = {};
    if (desc.ConsumerName !== undefined) result['ConsumerName'] = desc.ConsumerName;
    if (desc.StreamARN !== undefined) result['StreamARN'] = desc.StreamARN;

    // A failed tag read must throw, not report `[]`.
    try {
      const tagsResp = await this.getClient().send(
        new ListTagsForResourceCommand({ ResourceARN: physicalId })
      );
      result['Tags'] = normalizeAwsTagsToCfn(tagsResp.Tags);
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
      throw err;
    }

    return result;
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const { ConsumerName: consumerName, StreamARN: streamArn } = input.properties;
    const known = input.knownPhysicalId;
    if (known === undefined && !(isNonEmptyString(consumerName) && isNonEmptyString(streamArn)))
      return null;
    try {
      const resp = await this.getClient().send(
        new DescribeStreamConsumerCommand(
          known !== undefined
            ? { ConsumerARN: known }
            : { ConsumerName: consumerName as string, StreamARN: streamArn as string }
        )
      );
      const desc = resp.ConsumerDescription;
      if (!desc?.ConsumerARN || desc.ConsumerStatus === 'DELETING') return null;
      return { physicalId: desc.ConsumerARN, attributes: consumerAttributes(desc) };
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return null;
      throw err;
    }
  }

  private async applyTagDiff(
    consumerArn: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown,
    maskSecrets?: MaskerFn
  ): Promise<void> {
    const mask = maskerOrIdentity(maskSecrets);
    const plan = planTagDiff(oldTagsRaw, newTagsRaw);
    const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
    if (tagWarning !== undefined) {
      this.logger.warn(tagWarning);
    }
    const tagsToAdd: Record<string, string> = Object.fromEntries(plan.set);
    const tagsToRemove = plan.remove;

    if (tagsToRemove.length > 0) {
      await this.getClient().send(
        new UntagResourceCommand({ ResourceARN: consumerArn, TagKeys: tagsToRemove })
      );
      this.logger.debug(
        mask(`Removed ${tagsToRemove.length} tag(s) from Kinesis stream consumer ${consumerArn}`)
      );
    }
    if (Object.keys(tagsToAdd).length > 0) {
      await this.getClient().send(
        new TagResourceCommand({ ResourceARN: consumerArn, Tags: tagsToAdd })
      );
      this.logger.debug(
        mask(
          `Added/updated ${Object.keys(tagsToAdd).length} tag(s) on Kinesis stream consumer ${consumerArn}`
        )
      );
    }
  }

  private async waitForConsumerActive(consumerArn: string, ownMaxAttempts = 60): Promise<void> {
    const maxAttempts = sdkWaitPolls('AWS::Kinesis::StreamConsumer', ownMaxAttempts, 1000);
    const reads = waitReads(this.logger, `Consumer ${consumerArn}`, 'ends-on-interrupt');
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const resp = await reads.next(() =>
        this.getClient().send(new DescribeStreamConsumerCommand({ ConsumerARN: consumerArn }))
      );
      if (resp === undefined) {
        await deadlineSleep(1000);
        continue;
      }
      const status = resp.ConsumerDescription?.ConsumerStatus;
      this.logger.debug(
        `Consumer ${consumerArn} status: ${status} (attempt ${attempt}/${maxAttempts})`
      );
      if (status === 'ACTIVE') return;
      if (status !== 'CREATING') {
        throw new Error(`Unexpected consumer status: ${status}`);
      }
      await deadlineSleep(1000);
    }
    throw new Error(
      `Consumer ${consumerArn} did not reach ACTIVE status within ${maxAttempts} seconds${reads.note()}`
    );
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function consumerAttributes(desc: ConsumerDescription): Record<string, unknown> {
  return {
    ConsumerARN: desc.ConsumerARN,
    ConsumerName: desc.ConsumerName,
    ConsumerStatus: desc.ConsumerStatus,
    ConsumerCreationTimestamp: desc.ConsumerCreationTimestamp?.toISOString() ?? undefined,
    Id: desc.ConsumerARN,
    StreamARN: desc.StreamARN,
  };
}

function tagListToMap(tags: CfnTagEntry[]): Record<string, string> | undefined {
  if (tags.length === 0) return undefined;
  return Object.fromEntries(tags.map((t) => [t.Key, t.Value]));
}

const STREAM_CONSUMER_READBACK_KEYS = ['ConsumerName', 'StreamARN', 'Tags'] as const;
