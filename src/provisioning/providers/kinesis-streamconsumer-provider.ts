import {
  KinesisClient,
  RegisterStreamConsumerCommand,
  DeregisterStreamConsumerCommand,
  DescribeStreamConsumerCommand,
  ListTagsForResourceCommand,
  TagResourceCommand,
  UntagResourceCommand,
  ResourceNotFoundException,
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

/**
 * Poll cadence and cap for the post-delete gone-wait (issue #7420). The
 * DELETING window measured 3-4 s (us-east-1), so the cap is headroom, well
 * under the 30-min per-resource deadline.
 */
const CONSUMER_DELETE_POLL_INTERVAL_MS = 1_000;
const CONSUMER_DELETE_MAX_WAIT_MS = 5 * 60 * 1000;

/**
 * The stream ARN and consumer name a consumer ARN carries
 * (`<stream ARN>/consumer/<ConsumerName>:<creation timestamp>`), or
 * `undefined` for any other shape. The LAST marker: a consumer name cannot
 * hold a `/`, while a stream may itself be named `consumer`.
 */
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

/**
 * SDK Provider for AWS::Kinesis::StreamConsumer.
 *
 * The CC API fallback covered basic CRUD for this type, but per
 * `feedback_dedicated_provider_over_special_case.md` consistent
 * coverage is achieved via dedicated SDK providers — not CC-API
 * special-cases.
 *
 * StreamConsumer is **immutable**: both `ConsumerName` and `StreamARN`
 * lock at registration. Any property change triggers replacement; the
 * provider's `update()` therefore throws `ResourceUpdateNotSupportedError`
 * (the deploy engine's replacement-detection layer handles real changes
 * by issuing DELETE + CREATE).
 *
 * Tags are mutable via the generic `TagResource` / `UntagResource` /
 * `ListTagsForResource` APIs (which accept any Kinesis resource ARN
 * including a consumer ARN). They are surfaced in `readCurrentState`
 * with the always-emit `[]` placeholder pattern (PR #145) so the v3
 * `observedProperties` baseline catches console-side tag additions on a
 * previously-untagged consumer. The CFn schema for
 * `AWS::Kinesis::StreamConsumer` does not currently model `Tags` as a
 * top-level property, but cdkd surfaces it defensively in case future
 * CFn schema revisions add it.
 *
 * physicalId for this provider is the consumer's `ConsumerARN`
 * (stable, AWS-assigned, returned by `RegisterStreamConsumer`).
 */
export class KinesisStreamConsumerProvider implements ResourceProvider {
  private client: KinesisClient | undefined;
  private createClient: KinesisClient | undefined;
  private readonly providerRegion = ambientRegion();
  private logger = getLogger().child('KinesisStreamConsumerProvider');

  /**
   * The failure wrap this provider's create, update and delete catches throw.
   *
   * An AWS-authored failure reaches `build` as its CLASS plus the `--verbose`
   * pointer (go-to-k/cdkd#2319): a thrown message is persisted to
   * `deployments/{runId}.jsonl`, and an `AccessDenied` names the caller's
   * assumed-role ARN. AWS's own text goes to `debug` through the operation's
   * masker, and the wrap is stamped `markRedactedCause`, so the retry
   * classifiers read the withheld text on the `cause` chain. An "already
   * exists" is restated ({@link relayedNameCollision}), so a create-first
   * replacement still recognises the collision. A cdkd-authored or transport
   * error keeps its text, masked, stamped only when the mask changed it
   * (`wrapMaskedAwsError`, issue #4244); a non-`Error` throw is withheld like
   * an AWS one, unstamped (it has no chain). A delete catch tests not-found
   * before it wraps.
   *
   * `build` must thread `error` as `cause`, and runs twice, so it must stay a
   * side-effect-free constructor call.
   */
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
   * The client `RegisterStreamConsumer` goes through: SDK retries on, except a 5xx
   * (`withoutServerErrorRetries`, issue #4639). Separate so every other call
   * keeps the full SDK retry; built in {@link getClient}'s step, so both
   * capture the region and identity active at that ONE call.
   *
   * `RegisterStreamConsumer` carries no idempotency token, and a consumer name
   * is unique per stream, so the SDK's own replay of a 5xx whose request had
   * succeeded collides with what the first send made, and that "already
   * exists" surfaced from the engine's FIRST attempt as a name somebody else
   * holds. Refused here, the 5xx reaches the deploy engine's retry, which
   * marks the create as possibly replayed (`withRetry`, #3978). Nothing is
   * adopted on that collision: a name is not attribution
   * (`docs/provider-rules.md`, "Adopt only on EXACT attribution").
   */
  private getCreateClient(): KinesisClient {
    this.getClient();
    return this.createClient as KinesisClient;
  }

  /**
   * Register a Kinesis stream consumer.
   *
   * Polls `DescribeStreamConsumer` until ConsumerStatus flips from
   * `CREATING` to `ACTIVE` (matches CFn behavior). 1s polling interval
   * is faster than the CC API exponential backoff used to be.
   */
  /** `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627). */
  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties, context);
  }

  /**
   * `create()`'s pre-flight: every check it makes on the bag before any AWS
   * call. It makes no call, so a destroy-then-create replacement runs it
   * before deregistering the old consumer (`refuseCreate`, go-to-k/cdkd#7627).
   */
  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): { tagList: CfnTagEntry[]; consumerName: string; streamArn: string } {
    // go-to-k/cdkd#3994: a malformed Tags is refused before any call.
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

      // Poll until ACTIVE.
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
          // CFn `Id` for StreamConsumer is the ConsumerARN (matches the
          // CFn return-values doc).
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
      // go-to-k/cdkd#4583: the consumer exists once RegisterStreamConsumer
      // returned its ARN (the id delete() takes); name it for --revert-failed.
      if (createdArn) markCreatedBeforeFailure(thrown, logicalId, resourceType, createdArn);
      throw thrown;
    }
  }

  /**
   * Update is a no-op for the immutable `ConsumerName` / `StreamARN`
   * fields (the deploy engine's replacement-detection layer triggers
   * DELETE + CREATE for those changes). Tags ARE mutable via
   * `TagResource` / `UntagResource` so the diff is applied here.
   *
   * If a non-Tags property changes, throw `ResourceUpdateNotSupportedError`
   * — `cdkd drift --revert` will surface that to the user with the
   * "use cdkd deploy --replace" suggestion.
   */
  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    // go-to-k/cdkd#3994: a malformed desired Tags is refused before any call.
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
    // The consumer ARN carries the consumer name and the stream ARN, either of
    // which can be secret-derived. Paired with the RECORDED values
    // (go-to-k/cdkd#4339): after a secret rotation the ARN names the
    // PRE-rotation value, which this deploy's masker never resolved, and a
    // previous side still spelling `{{resolve:` makes it a needle.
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
      // Pass through every cdkd-typed error untouched: ResourceUpdateNotSupportedError
      // is control flow the deploy engine matches BY CLASS, and an inner
      // ProvisioningError already carries better context than a re-wrap.
      if (error instanceof CdkdError) throw error;
      const cause = error instanceof Error ? error : undefined;
      // AWS echoes the consumer ARN.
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
    // Only Tags are mutable. Reject any non-Tags diff with
    // ResourceUpdateNotSupportedError so the user gets a clear hint.
    const newConsumerName = properties['ConsumerName'];
    const oldConsumerName = previousProperties['ConsumerName'];
    const newStreamArn = properties['StreamARN'];
    const oldStreamArn = previousProperties['StreamARN'];

    // A secret-derived value is recorded as its `{{resolve:...}}` reference
    // and handed here resolved, which is no change: the consumer ARN carries
    // both the stream ARN and the consumer name, and decides instead
    // (go-to-k/cdkd#4275).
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

    // Apply Tags diff via TagResource / UntagResource.
    await this.applyTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags'],
      maskSecrets
    );

    // Re-fetch attributes for the result. Left undefined when the read fails:
    // a returned map REPLACES the record, so `{}` would erase every attribute
    // create recorded (go-to-k/cdkd#7009).
    let attrs: Record<string, unknown> | undefined;
    try {
      const resp = await this.getClient().send(
        new DescribeStreamConsumerCommand({ ConsumerARN: physicalId })
      );
      const desc = resp.ConsumerDescription;
      if (desc) {
        attrs = {
          ConsumerARN: desc.ConsumerARN,
          ConsumerName: desc.ConsumerName,
          ConsumerStatus: desc.ConsumerStatus,
          ConsumerCreationTimestamp: desc.ConsumerCreationTimestamp?.toISOString() ?? undefined,
          Id: desc.ConsumerARN,
          StreamARN: desc.StreamARN,
        };
      }
    } catch (err) {
      // Best-effort attribute refresh — do not fail the update path on
      // a transient read error. Masked: the consumer ARN carries the consumer
      // name, which can be secret-derived.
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

  /**
   * Deregister a Kinesis stream consumer.
   *
   * The consumer stays `DELETING` for 3-4 s after `DeregisterStreamConsumer`
   * returns and keeps its NAME on the stream meanwhile: a register of that
   * name is refused with the `already exists` text a live consumer gets.
   * CloudFormation reports the delete complete only once it is gone, so
   * cdkd waits too (issue #7420). `ResourceNotFoundException` is treated as
   * idempotent success (subject to the standard region verification for
   * delete idempotency).
   */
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
      // The wrap names an AWS failure by its CLASS, and the delete classifiers
      // read `NotFoundException` in a message as "already deleted": only the
      // typed not-found above means this resource is gone (go-to-k/cdkd#2319).
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }

    // Outside the try: with no `failedStatus` passed, the wait never throws.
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

  /** The consumer's status for the gone-wait, or `undefined` once it is gone. */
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
      // physicalId IS the ConsumerARN.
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

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return STREAM_CONSUMER_READBACK_KEYS;
  }

  /**
   * Read the AWS-current StreamConsumer configuration in CFn-property shape.
   *
   * Surfaces `ConsumerName` + `StreamARN` (the only user-controllable
   * top-level CFn properties). AWS-managed read-only fields
   * (`ConsumerARN`, `ConsumerCreationTimestamp`, `ConsumerStatus`) are
   * omitted — they are not in `handledProperties` and surface only as
   * `getAttribute` results.
   *
   * `Tags` are surfaced via `ListTagsForResource(ResourceARN=ConsumerARN)`
   * with `aws:*` filtered out and the always-emit `[]` placeholder
   * pattern (PR #145). The CFn schema for `AWS::Kinesis::StreamConsumer`
   * does not currently model Tags as a top-level property, but cdkd
   * surfaces it defensively so future schema revisions or custom
   * property overrides can round-trip cleanly.
   *
   * Returns `RESOURCE_NOT_FOUND` when the consumer is gone
   * (`ResourceNotFoundException`).
   */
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

    // Tags via ListTagsForResource(ResourceARN=consumerArn). Always-emit
    // `[]` placeholder so a console-side tag add fires drift on the v3
    // observed-properties baseline. A failed read throws rather than emitting
    // that `[]` (go-to-k/cdkd#6759): "could not read" must not read as "has
    // no tags", so the run reports the consumer not compared.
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

  /**
   * Apply a diff between old and new CFn-shape Tags arrays via Kinesis's
   * generic `TagResource` (TagMap shape) / `UntagResource` (TagKeys list)
   * APIs. Mirrors `KinesisStreamProvider.applyTagDiff`, except the
   * Kinesis service splits the per-resource-type tag APIs vs the generic
   * tag APIs — StreamConsumer uses the generic ones (which accept any
   * Kinesis resource ARN). Both sides are read through `planTagDiff`
   * (go-to-k/cdkd#3994): an unreadable record untags nothing.
   */
  private async applyTagDiff(
    consumerArn: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown,
    // The consumer ARN carries the consumer name, which can be secret-derived.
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

  /**
   * Poll DescribeStreamConsumer until the consumer reaches `ACTIVE`.
   *
   * Uses 1s polling intervals — consumer registration is typically
   * sub-second, but AWS can take up to ~30s under load. Caps at 60
   * attempts (1 minute total) which is bounded above by the per-resource
   * `--resource-timeout` deadline.
   */
  private async waitForConsumerActive(consumerArn: string, ownMaxAttempts = 60): Promise<void> {
    // go-to-k/cdkd#8731: an explicit larger --resource-timeout raises it.
    const maxAttempts = sdkWaitPolls('AWS::Kinesis::StreamConsumer', ownMaxAttempts, 1000);
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const resp = await this.getClient().send(
        new DescribeStreamConsumerCommand({ ConsumerARN: consumerArn })
      );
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
      `Consumer ${consumerArn} did not reach ACTIVE status within ${maxAttempts} seconds`
    );
  }
}

/**
 * Convert a CFn-shape Tags array to the Kinesis SDK TagMap shape
 * (`{ "<key>": "<value>" }`). Returns `undefined` when the input is
 * empty / missing so callers can skip the SDK Tags field entirely
 * (rather than passing an empty map that some AWS APIs treat as
 * "remove all").
 */
function tagListToMap(tags: CfnTagEntry[]): Record<string, string> | undefined {
  if (tags.length === 0) return undefined;
  return Object.fromEntries(tags.map((t) => [t.Key, t.Value]));
}

/** go-to-k/cdkd#8234: top-level keys readCurrentState reports whenever set. */
const STREAM_CONSUMER_READBACK_KEYS = ['ConsumerName', 'StreamARN', 'Tags'] as const;
