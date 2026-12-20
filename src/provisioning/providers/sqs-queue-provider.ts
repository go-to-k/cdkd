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
 * Serialise a CFn-shape `RedrivePolicy` (object) to the string form
 * `SetQueueAttributes` / `CreateQueue` expect.
 *
 * `readCurrentState` always-emits `RedrivePolicy: {}` (empty object) on
 * queues without a DLQ — the comparator's top-level walk is
 * state-keys-only, so the placeholder is required to detect a
 * console-side DLQ attach (state `{}` vs AWS `{full obj}`).
 *
 * `cdkd drift --revert` later round-trips that placeholder back through
 * `update()` (via `buildRevertNewProperties`'s "AWS-current base" — the
 * AWS-current value is itself the same `{}` placeholder when no DLQ
 * exists). `JSON.stringify({})` produces `"{}"`, which AWS rejects:
 * `Value {} for parameter RedrivePolicy is invalid. Reason: Redrive
 * policy does not contain mandatory attribute: maxReceiveCount.`
 *
 * The SQS API accepts an empty string as the documented way to clear
 * `RedrivePolicy` on the queue, so empty-object / null / undefined
 * inputs map to `""` here. Non-empty objects serialise to their
 * canonical JSON form. This is symmetric with the placeholder
 * `readCurrentState` emits, so the round-trip is a no-op for queues
 * without a DLQ.
 */
function serializeRedrivePolicy(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object' && Object.keys(value as Record<string, unknown>).length === 0) {
    return '';
  }
  return JSON.stringify(value);
}

/**
 * Serialise a CFn-shape `RedriveAllowPolicy` to the string form
 * `SetQueueAttributes` / `CreateQueue` expect.
 *
 * In CloudFormation `RedriveAllowPolicy` is a JSON object (e.g.
 * `{ redrivePermission: 'allowAll' }`); the SQS API expects it as a JSON
 * string, exactly like `RedrivePolicy`. Unlike `serializeRedrivePolicy`,
 * this does NOT collapse an empty object to `""` — that quirk is specific
 * to `RedrivePolicy`, whose empty-object placeholder `readCurrentState`
 * always-emits and which AWS rejects when round-tripped as `"{}"`.
 * `RedriveAllowPolicy` has no such placeholder (it is emitted only when
 * AWS returns it), so an object is JSON-stringified verbatim and a string
 * passes through unchanged.
 */
function serializeRedriveAllowPolicy(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

/**
 * Reset value for a CDK-managed SQS attribute that was set on a previous
 * deploy but is ABSENT from the desired properties on an in-place UPDATE
 * (e.g. its `Fn::If` branch resolved to `AWS::NoValue`, so the resolved
 * desired properties no longer carry the key).
 *
 * cdkd's diff layer correctly classifies a property present in current
 * state but absent from the desired template as a change, but the provider
 * `update()` loop only acts on keys PRESENT in the new properties — so
 * without an explicit reset the stale value lingers on AWS (the
 * `conditions-update-2` integ exercises exactly this for `RedrivePolicy`).
 *
 * CloudFormation resets a removed property to the attribute's default,
 * except the three it keeps (listed below). We mirror that here:
 *   - The JSON policy attributes (`RedrivePolicy` / `RedriveAllowPolicy`)
 *     are cleared with the empty string the SQS API documents for removal.
 *   - `KmsMasterKeyId` is cleared with the empty string (removes a custom
 *     CMK; SQS falls back to its own default encryption behavior).
 *   - Numeric attributes reset to their documented `SetQueueAttributes`
 *     defaults (see the SQS API reference). `MaximumMessageSize` resets to
 *     1048576, the value a queue created without it gets, where
 *     CloudFormation (and the Cloud Control handler) still send the old
 *     262144 default (go-to-k/cdkd#8686).
 *   - `ContentBasedDeduplication` resets to `'false'` (the CFn default —
 *     omitting the property means disabled). FIFO-only, but the reset only
 *     fires when the PREVIOUS properties carried the key, and only a FIFO
 *     queue can ever have it set (AWS rejects it on standard queues), so the
 *     reset is always sent to a FIFO queue — no extra guard needed.
 *     Reachable via a plain deploy since issue #1237 classified
 *     `ContentBasedDeduplication` as updateable in replacement-rules.ts
 *     (CFn "Update requires: No interruption").
 *
 * Measured against real CloudFormation (go-to-k/cdkd#5004, A/B in us-east-1):
 * every attribute above RESETS on removal, as mirrored here, EXCEPT three
 * that CloudFormation KEEPS at the live value: `SqsManagedSseEnabled`,
 * `DeduplicationScope` and `FifoThroughputLimit`. Those are deliberately
 * absent from the map, so removing them from the template sends nothing and
 * leaves the live value untouched, as CloudFormation does.
 *   (`KmsDataKeyReusePeriodSeconds` is cleared together with the KMS key, so
 *   its reset is not independently observable.)
 *
 * Attributes NOT in this map:
 *   - `FifoQueue` is createOnly — flipping it requires a replacement, which
 *     the diff layer handles separately.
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
 * The value a removal resets `cdkKey` to. A rollback replay puts back the
 * `MaximumMessageSize` observed before the failed deploy instead: a queue
 * created before SQS raised the default to 1048576 holds 262144 natively, and
 * the reset would raise it (go-to-k/cdkd#8686). The snapshot is persisted
 * state, so only an integer SQS accepts is taken.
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

/**
 * CDK property name to SQS attribute name mapping
 */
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

/**
 * AWS SQS Queue Provider
 *
 * Implements resource provisioning for AWS::SQS::Queue using the SQS SDK.
 * WHY: SQS CreateQueue is synchronous - the CC API adds unnecessary polling
 * overhead (1s->2s->4s->8s) for an operation that completes immediately.
 * This SDK provider eliminates that polling and returns instantly.
 */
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

  /**
   * Create an SQS queue
   */
  /**
   * go-to-k/cdkd#4705: the name `create()` sends when the template names none.
   * The properties go to the rule: a FIFO queue's name ends with `.fifo`
   * (go-to-k/cdkd#6100).
   */
  generatedCreateName(
    _resourceType: string,
    logicalId: string,
    properties: Record<string, unknown>
  ): string | undefined {
    if (properties['QueueName']) return undefined;
    return generatedNameFor('AWS::SQS::Queue', logicalId, { properties });
  }

  /**
   * go-to-k/cdkd#6100: a `FifoQueue` the plan cannot read (an intrinsic still
   * unresolved) decides whether the name ends with `.fifo`, so the guard
   * looks the name up at the create, with the resolved properties.
   */
  lookupNeedsResolvedProperties(
    _resourceType: string,
    properties: Record<string, unknown>
  ): boolean {
    const fifo = properties['FifoQueue'];
    return fifo !== undefined && fifo !== null && coerceCfnBoolean(fifo) === undefined;
  }

  /**
   * go-to-k/cdkd#4705: the queue's `CreatedTimestamp` (seconds, as epoch ms),
   * so a kept queue licenses only a holder created no later than it was kept.
   */
  async holderCreatedAt(_resourceType: string, physicalId: string): Promise<number | undefined> {
    const resp = await this.sqsClient.send(
      new GetQueueAttributesCommand({ QueueUrl: physicalId, AttributeNames: ['CreatedTimestamp'] })
    );
    const seconds = Number(resp.Attributes?.['CreatedTimestamp']);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
  }

  /**
   * go-to-k/cdkd#4705: one exact `GetQueueUrl` per name. Never `ListQueues`:
   * its listing is eventually consistent and omitted a queue another
   * deployment had created a minute earlier, so the create adopted it (and the
   * failed deploy's rollback deleted it). Any failure but `QueueDoesNotExist`
   * throws, which refuses the create.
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
   * before deleting the old queue (`refuseCreate`, go-to-k/cdkd#7627).
   */
  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): { desiredTags: CfnTagEntry[] } {
    // go-to-k/cdkd#3994: a malformed Tags is refused before any call.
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
      // Convert CDK properties to SQS attributes
      const attributes: Record<string, string> = {};
      for (const [cdkKey, sqsKey] of Object.entries(CDK_TO_SQS_ATTRIBUTES)) {
        if (properties[cdkKey] !== undefined) {
          const value = properties[cdkKey];
          if (cdkKey === 'RedrivePolicy' && typeof value === 'object') {
            attributes[sqsKey] = serializeRedrivePolicy(value);
          } else if (cdkKey === 'RedriveAllowPolicy') {
            attributes[sqsKey] = serializeRedriveAllowPolicy(value);
          } else if (cdkKey === 'FifoQueue' && coerceCfnBoolean(value) !== undefined) {
            // go-to-k/cdkd#6100: read as the name's `.fifo` rule reads it, so
            // a `'TRUE'` that names the queue `.fifo` also makes it FIFO.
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

      // Construct ARN from account/region/queueName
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

  /**
   * Update an SQS queue
   */
  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    this.logger.debug(`Updating SQS queue ${logicalId}: ${physicalId}`);
    // go-to-k/cdkd#2613: the SQS client sends a call to the QueueUrl's host
    // (`useQueueUrlAsEndpoint`, on by default) but signs it for the client's own region, so a
    // client in another region than the state record gets an AWS signing error that names neither
    // region. Refuse before any call with both named instead; the client's region is resolved only
    // when there is one to compare with.
    assertRegionMatch(
      context?.expectedRegion ? await this.sqsClient.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    // go-to-k/cdkd#3994: a malformed desired Tags is refused before any call.
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

    try {
      // Convert CDK properties to SQS attributes
      const attributes: Record<string, string> = {};
      for (const [cdkKey, sqsKey] of Object.entries(CDK_TO_SQS_ATTRIBUTES)) {
        // Skip immutable attributes (FifoQueue cannot be changed after creation)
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
          // The property was set on a previous deploy and is now ABSENT from
          // the desired properties (e.g. `Fn::If` -> `AWS::NoValue`). cdkd's
          // diff fires a change, but the provider must explicitly reset the
          // attribute to its default — otherwise the stale value lingers on
          // AWS. (See `SQS_ATTRIBUTE_REMOVAL_RESET`.)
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

      // Apply tag diff. SQS uses TagQueueCommand({ QueueUrl, Tags: { key: value } })
      // and UntagQueueCommand({ QueueUrl, TagKeys: [...] }).
      await this.applyTagDiff(
        physicalId,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags']
      );

      // Get queue attributes for Arn
      const getResponse = await this.sqsClient.send(
        new GetQueueAttributesCommand({
          QueueUrl: physicalId,
          AttributeNames: ['QueueArn'],
        })
      );

      // go-to-k/cdkd#5064: an un-named queue's name is the one its URL
      // carries, never a re-derivation, which a v13 stack's legacy-named
      // queue (an import) would not reproduce.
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

  /**
   * The failure wrap the create, update and delete catches throw.
   *
   * An AWS-authored failure reaches `build` as its CLASS plus the `--verbose`
   * pointer (go-to-k/cdkd#2319): a thrown message is persisted to
   * `deployments/{runId}.jsonl`, and an `AccessDenied` names the caller's
   * assumed-role ARN. AWS's own text goes to `debug` through `mask`, and the
   * wrap is stamped `markRedactedCause`, so the retry classifiers read the
   * withheld text on the `cause` chain. An "already exists" is restated
   * ({@link relayedNameCollision}) so a create-first replacement still
   * recognises the collision. A non-`Error` throw is withheld the same way,
   * unstamped: it has no chain.
   *
   * A cdkd-authored or transport error keeps its text, masked, stamped exactly
   * when the mask changed it (`wrapMaskedAwsError`, issue #4244). The delete
   * tests its typed not-found before it wraps.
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

  /**
   * Delete an SQS queue
   */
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
      // The wrap names an AWS failure by its CLASS, and the delete classifiers
      // read `NotFoundException` in a message as "already deleted": only the
      // typed not-found above means this resource is gone (go-to-k/cdkd#2319).
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  /**
   * Apply a diff between old and new CFn-shape Tags arrays via SQS's
   * `TagQueue` / `UntagQueue` APIs. SQS's `TagQueue` takes a `Tags` map
   * (`{ key: value }`); `UntagQueue` takes a `TagKeys` array. cdkd state
   * holds Tags in CFn shape (`[{ Key, Value }]`). Both sides are read through
   * `planTagDiff` (go-to-k/cdkd#3994): an unreadable record untags nothing.
   */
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

  /**
   * Construct SQS queue ARN from account/region/queue name.
   *
   * The partition is derived from the region through the same closed mapping
   * `${AWS::Partition}` uses (issue #1815) rather than hardcoded to `aws` —
   * this ARN is recorded into state and served as the queue's `Arn`
   * attribute, so a commercial literal is structurally valid but wrong in
   * `aws-cn` / `aws-us-gov` and nothing downstream rejects it.
   */
  private async constructArn(queueName: string): Promise<string> {
    try {
      const identity = await this.stsClient.send(new GetCallerIdentityCommand({}));
      const accountId = identity.Account;
      // Get region from SQS client config
      const region = await this.sqsClient.config.region();
      const { partition } = derivePartitionAndUrlSuffix(region);
      return `arn:${partition}:sqs:${region}:${accountId}:${queueName}`;
    } catch {
      this.logger.warn('Failed to construct SQS ARN from STS, using placeholder');
      // The region / account segments stay the pre-existing `unknown`
      // sentinels — nothing resolved them.
      //
      // `AWS_REGION` is a BEST-EFFORT hint for the partition, not an
      // authoritative read: this arm is dominated by the STS failure above
      // (the account lookup runs first), so the client's own region is
      // usually still available — but the shared `AwsClients` sqs client may
      // equally have been built from an explicit `AwsClientConfig.region` or
      // from the SDK's own chain, so the env var is not guaranteed to be what
      // it was configured with. What it does guarantee is the direction: an
      // unset or unrecognized value derives to the commercial `aws`, so the
      // placeholder is byte-identical to the old one wherever the old one was
      // right, and a non-commercial `AWS_REGION` upgrades it rather than
      // leaving a silent commercial claim.
      const { partition } = derivePartitionAndUrlSuffix(ambientRegion() ?? '');
      return `arn:${partition}:sqs:unknown:unknown:${queueName}`;
    }
  }

  /**
   * Resolve a single `Fn::GetAtt` attribute for an existing SQS queue.
   *
   * CloudFormation's `AWS::SQS::Queue` exposes `Arn`, `QueueName` and
   * `QueueUrl`. The cdkd physicalId is the queue URL; `QueueUrl` and
   * `QueueName` are derivable from it without an AWS call, while `Arn`
   * requires `GetQueueAttributes`. See:
   * https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-properties-sqs-queues.html#aws-properties-sqs-queues-return-values
   *
   * Used by `cdkd orphan` to live-fetch attribute values that need to be
   * substituted into sibling references.
   */
  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    switch (attributeName) {
      case 'QueueUrl':
        return physicalId;
      case 'QueueName':
        // Queue URL tail is the queue name: https://sqs.<region>.amazonaws.com/<account>/<name>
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

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return QUEUE_READBACK_KEYS;
  }

  /**
   * Read the AWS-current SQS queue configuration in CFn-property shape.
   *
   * Issues `GetQueueAttributes` for every attribute that maps back to a
   * cdkd-managed CFn property. AWS returns ALL attribute values as strings;
   * we type-coerce numeric attributes back to numbers and parse
   * `RedrivePolicy` from JSON so the comparator matches cdkd state's
   * already-typed values.
   *
   * `QueueName` is derived from the URL tail (the `physicalId` is the
   * queue URL), not surfaced by `GetQueueAttributes`.
   *
   * `Tags` is surfaced via `ListQueueTags` (returns a tag-name → value map).
   * CDK's `aws:*` auto-tags are filtered out by `normalizeAwsTagsToCfn`; the
   * result key is omitted entirely when AWS reports no user tags (matches
   * `create()`'s behavior of only sending Tags when the template carries
   * them).
   *
   * Returns `RESOURCE_NOT_FOUND` when the queue is gone (`QueueDoesNotExist`).
   */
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
      // go-to-k/cdkd#4283. SQS answers `QueueDoesNotExist` for a queue URL in
      // an account the caller cannot see, too, so a queue read by the wrong
      // principal also reads as deleted. cdkd records same-account queue
      // URLs, where the name is unambiguous.
      if (err instanceof QueueDoesNotExist) return RESOURCE_NOT_FOUND;
      throw err;
    }
    if (!attributes) return undefined;

    const result: Record<string, unknown> = {};

    // Derive QueueName from URL tail.
    const tail = physicalId.substring(physicalId.lastIndexOf('/') + 1);
    if (tail) result['QueueName'] = tail;

    // Numeric attributes: cdkd state holds them as numbers; AWS returns
    // strings.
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

    // Boolean attributes: AWS returns "true" / "false" strings.
    const bool: Array<keyof typeof CDK_TO_SQS_ATTRIBUTES> = [
      'FifoQueue',
      'ContentBasedDeduplication',
      'SqsManagedSseEnabled',
    ];
    for (const key of bool) {
      const v = attributes[key];
      if (v !== undefined) result[key] = v === 'true';
    }

    // KmsMasterKeyId is valid for any queue type — emit unconditionally so a
    // console-side KMS attach surfaces as drift.
    result['KmsMasterKeyId'] = attributes['KmsMasterKeyId'] ?? '';

    // DeduplicationScope and FifoThroughputLimit are FIFO-only attributes.
    // AWS rejects `SetQueueAttributes(DeduplicationScope=...)` with
    // "You can specify the DeduplicationScope only when FifoQueue is set
    // to true" on standard queues. If we emit '' as a placeholder for
    // standard queues, `cdkd drift --revert` would push it back to AWS
    // and trigger that rejection. Type-discriminator-tagged: only emit
    // when the queue is actually FIFO.
    const isFifo = attributes['FifoQueue'] === 'true';
    if (isFifo) {
      result['DeduplicationScope'] = attributes['DeduplicationScope'] ?? '';
      result['FifoThroughputLimit'] = attributes['FifoThroughputLimit'] ?? '';
    }

    // RedrivePolicy: AWS returns as a JSON string; cdkd state typically
    // holds the parsed object (post intrinsic resolution). Always emit so
    // a console-side DLQ attach surfaces.
    if (attributes['RedrivePolicy']) {
      try {
        result['RedrivePolicy'] = JSON.parse(attributes['RedrivePolicy']) as unknown;
      } catch {
        result['RedrivePolicy'] = attributes['RedrivePolicy'];
      }
    } else {
      result['RedrivePolicy'] = {};
    }

    // RedriveAllowPolicy: AWS returns as a JSON string; cdkd state holds the
    // parsed object (post intrinsic resolution). Emit-when-present (NOT the
    // always-emit-placeholder convention): unlike RedrivePolicy there is no
    // empty-object placeholder to round-trip, so the key is surfaced only
    // when AWS actually returns it (a queue without a source-queue restriction
    // has none).
    if (attributes['RedriveAllowPolicy']) {
      try {
        result['RedriveAllowPolicy'] = JSON.parse(attributes['RedriveAllowPolicy']) as unknown;
      } catch {
        result['RedriveAllowPolicy'] = attributes['RedriveAllowPolicy'];
      }
    }

    // Tags via ListQueueTags. SQS returns Tags as a tag-name → value map.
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

  /**
   * Adopt an existing SQS queue into cdkd state.
   *
   * SQS physical IDs are queue URLs (`https://sqs.us-east-1.amazonaws.com/<account>/<name>`).
   *
   * Lookup order:
   *  1. `--resource` override (URL) → verify via `GetQueueAttributes`.
   *  2. `Properties.QueueName` → `GetQueueUrl` for direct lookup.
   */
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

    // No `aws:cdk:path` tag walk: AWS rejects `aws:`-prefixed tag writes, so
    // that tag never exists on a real resource and the walk could not match
    // (issue #1134). Auto-mode import resolves ids from CloudFormation's
    // DescribeStackResources or the template's physical-name property; a queue
    // reaching here needs an explicit `--resource` override.
    return null;
  }

  /**
   * go-to-k/cdkd#7977: whether no queue is at the URL `physicalId`
   * (`GetQueueAttributes` QueueDoesNotExist). The URL's host names its region,
   * which must be `expectedRegion`: the SDK sends to that host.
   */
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

/** go-to-k/cdkd#8234: top-level keys readCurrentState reports whenever set. */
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
