import {
  SNSClient,
  SubscribeCommand,
  UnsubscribeCommand,
  GetSubscriptionAttributesCommand,
  SetSubscriptionAttributesCommand,
  InvalidParameterException,
  NotFoundException,
} from '@aws-sdk/client-sns';
import { getLogger } from '../../utils/logger.js';
import { describeAwsFailure, safeStringify } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import {
  markNonRetryable,
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { stringifyValue } from '../../utils/stringify.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { definedAttributes } from '../attribute-map.js';
import { holderShown, otherSurvivingRecordsOfType } from '../surviving-holders.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import {
  planSubscriptionAttributes,
  wireAttributeValue,
} from './sns-subscription/attribute-plan.js';
import { confirmTopicMembership } from './sns-subscription/topic-membership.js';
import { readSubscriptionAbsence } from './sns-subscription/absence.js';
import { childLeftToInlineParent } from '../inline-parent-child-delete.js';
import { SNS_SUBSCRIPTION_READBACK_KEYS } from './sns-subscription/readback-keys.js';
import { isDriftRevert, revertReplacementRefusal } from '../revert-no-replace.js';
import { answeredOnFirstAttempt, deleteOldFirst } from '../old-delete-first.js';
import type {
  CreateContext,
  UpdateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ReadCurrentStateContext,
} from '../../types/resource.js';
import { CFN_UPDATES_IN_PLACE, RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { sendAttributePlan } from './sns-subscription/filter-policy-swap.js';

/**
 * Fixed wording, no interpolation: retry classifiers match substrings, which AWS error text can
 * carry.
 */
export const SNS_SUBSCRIPTION_DELETE_THREW_REASON =
  'the Unsubscribe call did not complete, so the old subscription is unproven';

export const CREATE_ONLY_FIELDS = ['TopicArn', 'Protocol', 'Endpoint'] as const;

/** `old`: where the subscription a replacement re-creates stands against the copy. */
interface PlannedReplacement {
  replace: string;
  old: 'absent' | 'elsewhere' | 'same-endpoint' | 'unknown';
}

export class SNSSubscriptionProvider implements ResourceProvider {
  private snsClient: SNSClient;
  private logger = getLogger().child('SNSSubscriptionProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::SNS::Subscription',
      new Set([
        'TopicArn',
        'Protocol',
        'Endpoint',
        'FilterPolicy',
        'FilterPolicyScope',
        'RawMessageDelivery',
        'RedrivePolicy',
        'DeliveryPolicy',
        'ReplayPolicy',
        'SubscriptionRoleArn',
      ]),
    ],
  ]);

  unhandledByDesign = new Map<string, ReadonlyMap<string, string>>([
    [
      'AWS::SNS::Subscription',
      new Map<string, string>([
        [
          'Region',
          'CFn-only cross-region subscription hint; cdkd uses the SDK client region directly and has no per-resource region override',
        ],
      ]),
    ],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.snsClient = awsClients.sns;
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties, context);
  }

  /** Must make no AWS call: a replacement runs this before deleting the old subscription. */
  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): { topicArn: string; protocol: string; endpoint: string } {
    const topicArn = properties['TopicArn'] as string | undefined;
    const protocol = properties['Protocol'] as string | undefined;
    const endpoint = properties['Endpoint'] as string | undefined;

    if (!topicArn) {
      throw new ProvisioningError(
        `TopicArn is required for SNS subscription ${logicalId}`,
        resourceType,
        logicalId
      );
    }

    if (!protocol) {
      throw new ProvisioningError(
        `Protocol is required for SNS subscription ${logicalId}`,
        resourceType,
        logicalId
      );
    }

    if (!endpoint) {
      throw new ProvisioningError(
        `Endpoint is required for SNS subscription ${logicalId}`,
        resourceType,
        logicalId
      );
    }
    return { topicArn, protocol, endpoint };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Creating SNS subscription ${logicalId}`);

    const { topicArn, protocol, endpoint } = this.createPreflight(
      logicalId,
      resourceType,
      properties,
      context
    );

    try {
      const attributes: Record<string, string> = {};

      // `!== undefined`, not truthiness: an empty FilterPolicy must reach Subscribe, which is how
      // AWS clears it.
      const filterPolicy = properties['FilterPolicy'];
      if (filterPolicy !== undefined) {
        attributes['FilterPolicy'] =
          typeof filterPolicy === 'string' ? filterPolicy : JSON.stringify(filterPolicy);
      }

      const filterPolicyScope = properties['FilterPolicyScope'];
      if (filterPolicyScope !== undefined) {
        attributes['FilterPolicyScope'] = stringifyValue(filterPolicyScope);
      }

      const rawMessageDelivery = properties['RawMessageDelivery'];
      if (rawMessageDelivery !== undefined) {
        attributes['RawMessageDelivery'] = stringifyValue(rawMessageDelivery);
      }

      const redrivePolicy = properties['RedrivePolicy'];
      if (redrivePolicy !== undefined) {
        attributes['RedrivePolicy'] =
          typeof redrivePolicy === 'string' ? redrivePolicy : JSON.stringify(redrivePolicy);
      }

      const deliveryPolicy = properties['DeliveryPolicy'];
      if (deliveryPolicy !== undefined) {
        attributes['DeliveryPolicy'] =
          typeof deliveryPolicy === 'string' ? deliveryPolicy : JSON.stringify(deliveryPolicy);
      }

      const replayPolicy = properties['ReplayPolicy'];
      if (replayPolicy !== undefined) {
        attributes['ReplayPolicy'] =
          typeof replayPolicy === 'string' ? replayPolicy : JSON.stringify(replayPolicy);
      }

      const subscriptionRoleArn = properties['SubscriptionRoleArn'];
      if (subscriptionRoleArn !== undefined) {
        attributes['SubscriptionRoleArn'] = stringifyValue(subscriptionRoleArn);
      }

      const response = await this.snsClient.send(
        new SubscribeCommand({
          TopicArn: topicArn,
          Protocol: protocol,
          Endpoint: endpoint,
          ReturnSubscriptionArn: true,
          ...(Object.keys(attributes).length > 0 && { Attributes: attributes }),
        })
      );

      const subscriptionArn = response.SubscriptionArn || `${topicArn}:${logicalId}`;

      this.logger.debug(`Successfully created SNS subscription ${logicalId}: ${subscriptionArn}`);

      return {
        physicalId: subscriptionArn,
        // Cache only a real ARN from the response, never the constructed fallback or Subscribe's
        // `pending confirmation` literal.
        attributes: definedAttributes({
          Arn: response.SubscriptionArn?.startsWith('arn:') ? response.SubscriptionArn : undefined,
        }),
      };
    } catch (error) {
      throw this.wrapMaskedAwsCallError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        `Failed to create SNS subscription ${logicalId}`,
        resourceType,
        logicalId,
        undefined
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
    this.logger.debug(`Updating SNS subscription ${logicalId}: ${physicalId}`);
    const plan = await this.planInPlaceUpdate(
      logicalId,
      physicalId,
      resourceType,
      properties,
      context
    );
    if (!Array.isArray(plan)) {
      if (isDriftRevert(context)) {
        throw revertReplacementRefusal(resourceType, logicalId, plan.replace);
      }
      return this.replace(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        plan,
        context
      );
    }
    const mask = maskerOrIdentity(context?.maskSecrets);
    const sendOne = async ([name, value]: (typeof plan)[number]): Promise<void> => {
      try {
        await this.snsClient.send(
          new SetSubscriptionAttributesCommand({
            SubscriptionArn: physicalId,
            AttributeName: name,
            AttributeValue: wireAttributeValue(name, value),
          })
        );
      } catch (error) {
        throw this.wrapMaskedAwsCallError(
          mask,
          error,
          `Failed to update SNS subscription ${logicalId} (attribute ${name})`,
          resourceType,
          logicalId,
          physicalId
        );
      }
    };
    await sendAttributePlan(plan, sendOne, logicalId, (message) => this.logger.warn(message));
    const changed = plan.map(([name]) => name).join(', ') || 'no attribute differed';
    this.logger.debug(safeMsg`Updated SNS subscription ${logicalId} in place: ${changed}`);
    return {
      physicalId,
      wasReplaced: false,
      attributes: definedAttributes({
        Arn: physicalId.startsWith('arn:') ? physicalId : undefined,
      }),
    };
  }

  /**
   * Plan against what AWS holds, not previousProperties: a drift revert passes the record as both
   * bags, and recorded values can be masks.
   */
  private async planInPlaceUpdate(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context: UpdateContext | undefined
  ): Promise<Array<[string, string]> | PlannedReplacement> {
    if (physicalId === 'PendingConfirmation' || physicalId === 'pending confirmation') {
      return {
        replace: 'its record names the PendingConfirmation placeholder, not a subscription',
        old: 'absent',
      };
    }
    let current: Record<string, string> | undefined;
    try {
      const response = await this.snsClient.send(
        new GetSubscriptionAttributesCommand({ SubscriptionArn: physicalId })
      );
      current = response?.Attributes;
    } catch (error) {
      if (error instanceof NotFoundException) {
        return { replace: 'AWS no longer has the subscription', old: 'absent' };
      }
      throw this.wrapMaskedAwsCallError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        `Failed to update SNS subscription ${logicalId}: could not read its attributes`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    if (current === undefined) {
      return { replace: 'AWS returned no attributes for it', old: 'unknown' };
    }
    for (const field of CREATE_ONLY_FIELDS) {
      const desired = properties[field];
      if (desired !== undefined && stringifyValue(desired) !== current[field]) {
        return { replace: `its ${field} differs from the live subscription's`, old: 'elsewhere' };
      }
    }
    const pendingConfirmation = current['PendingConfirmation'] === 'true';
    const planned = planSubscriptionAttributes(current, properties, { pendingConfirmation });
    if (planned.kind === 'replace' && pendingConfirmation && !isDriftRevert(context)) {
      throw markNonRetryable(
        new ProvisioningError(
          `Cannot update SNS subscription ${logicalId}: ${planned.reason}, so it must be ` +
            `re-created, and SNS can neither unsubscribe a subscription still pending ` +
            `confirmation nor subscribe the same endpoint again with different attributes. ` +
            `Confirm the subscription, or wait for SNS to expire it (about 3 days), and re-run.`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
    return planned.kind === 'replace'
      ? { replace: planned.reason, old: 'same-endpoint' }
      : planned.calls;
  }

  /**
   * Thrown messages are persisted and AWS text can name the caller's ARN or secrets: throw the
   * class only, log masked text at debug.
   */
  private wrapMaskedAwsCallError(
    mask: (text: string) => string,
    error: unknown,
    prefix: string,
    resourceType: string,
    logicalId: string,
    physicalId: string | undefined
  ): ProvisioningError {
    const build = (text: string): ProvisioningError =>
      new ProvisioningError(
        `${prefix}: ${text}`,
        resourceType,
        logicalId,
        physicalId,
        error instanceof Error ? error : undefined
      );
    const failure = describeAwsFailure(error);
    if (!(error instanceof Error)) return build(mask(failure.detail));
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    return markRedactedCause(
      build(`${mask(failure.summary)}${relayedNameCollision(failure.detail)}`)
    );
  }

  /**
   * CloudFormation replaces a subscription only on a create-only change, so only then does
   * `retainOldOnReplace` keep the old one; any other re-create is how cdkd applies an update.
   * SNS keys a subscription on its topic, protocol and endpoint: a kept one's copy cannot share
   * them.
   */
  private async replace(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    plan: PlannedReplacement,
    context: UpdateContext | undefined
  ): Promise<ResourceUpdateResult> {
    const retain = context?.retainOldOnReplace === true;
    const keepOld =
      retain &&
      CREATE_ONLY_FIELDS.some(
        (field) => stringifyValue(previousProperties[field]) !== stringifyValue(properties[field])
      );
    if (keepOld && (plan.old === 'same-endpoint' || plan.old === 'unknown')) {
      throw markNonRetryable(
        new ProvisioningError(
          `Cannot replace SNS subscription ${logicalId}: ${plan.replace}, so it must be ` +
            `re-created, and UpdateReplacePolicy: Retain keeps the old subscription, beside which ` +
            `SNS will not subscribe the same endpoint again. Nothing was changed. Remove ` +
            `UpdateReplacePolicy: Retain to let cdkd unsubscribe and subscribe again, or ` +
            `unsubscribe the old subscription yourself and re-run.`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
    if (!retain) await context?.beforeReplace?.('delete-first');
    else if (!keepOld) await context?.beforeReplace?.('delete-first', CFN_UPDATES_IN_PLACE);
    else await context?.beforeReplace?.('create-first');
    if (!keepOld) {
      let deleteResult: void | ResourceDeleteResult = undefined;
      let deleteThrew = false;
      try {
        deleteResult = await deleteOldFirst(context, (reporting) => {
          // The plan's read already found the subscription gone: no later answer can undo that.
          const absent = plan.old === 'absent';
          if (absent) reporting.onNothingRemoved?.();
          return this.delete(logicalId, physicalId, resourceType, undefined, {
            ...reporting,
            ...(absent && { onMayHaveRemoved: undefined }),
            expectedRegion: context?.expectedRegion,
            ...(context?.maskSecrets && { maskSecrets: context.maskSecrets }),
          });
        });
      } catch (error) {
        deleteThrew = true;
        this.logger.warn(
          `Failed to delete old subscription ${physicalId} during update: ${safeStringify(error)}`
        );
      }

      const notDeletedReason = deleteThrew
        ? SNS_SUBSCRIPTION_DELETE_THREW_REASON
        : deleteResult?.outcome === 'skipped'
          ? deleteResult.reason
          : undefined;
      if (notDeletedReason !== undefined) {
        this.logger.warn(
          `Cannot replace SNS subscription ${logicalId}: the old subscription ${physicalId} was not deleted — ` +
            `${notDeletedReason}`
        );
        throw markNonRetryable(
          new ProvisioningError(
            `Cannot replace SNS subscription ${logicalId}: cdkd could not delete the old subscription, and ` +
              `creating the replacement would leave both subscribed to the topic and deliver every message ` +
              `twice. See the warning naming ${logicalId} for the recorded physical id and the cause. ` +
              `Usually the Unsubscribe itself failed (a throttle, a denied sns:Unsubscribe) and the ` +
              `state record is FINE — clear that cause and re-run, or remove the old subscription in ` +
              `AWS by hand. Repair the state record only when the warning says the recorded physical ` +
              `id is malformed, which is the latent skip arm rather than this one.`,
            resourceType,
            logicalId,
            physicalId
          )
        );
      }
    }

    const createResult = await this.create(
      logicalId,
      resourceType,
      properties,
      context?.maskSecrets === undefined ? undefined : { maskSecrets: context.maskSecrets }
    );

    return {
      physicalId: createResult.physicalId,
      wasReplaced: true,
      // The old one is gone too when absent: a rollback re-subscribing it must delete the copy first.
      ...(keepOld && plan.old !== 'absent'
        ? { oldRetained: true as const }
        : { oldDeletedBeforeCreate: true as const }),
      ...(keepOld && plan.old === 'absent' && { nothingRetained: true as const }),
      attributes: createResult.attributes ?? {},
    };
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    const mask = maskerOrIdentity(context?.maskSecrets);
    this.logger.debug(mask(`Deleting SNS subscription ${logicalId}: ${mask(physicalId)}`));

    if (physicalId === 'PendingConfirmation' || physicalId === 'pending confirmation') {
      this.logPendingConfirmationSkip(logicalId, physicalId);
      context?.onNothingRemoved?.();
      return;
    }

    // Subscribe returns an existing subscription, so two records (a renamed construct) can share
    // one ARN.
    const holder = otherSurvivingRecordsOfType(resourceType, logicalId).find(
      ([, record]) => record.physicalId === physicalId
    );
    if (holder !== undefined) {
      this.logger.info(
        mask(
          safeMsg`SNS subscription ${logicalId}: ${mask(physicalId)} is also held by ${holderShown(holder[0])}, so it was left in place`
        )
      );
      context?.onNothingRemoved?.();
      return;
    }
    const handedOver = await childLeftToInlineParent(
      {
        resourceType,
        logicalId,
        physicalId,
        clients: { sns: (use) => use(this.snsClient), ec2: async () => getAwsClients().ec2 },
        logger: this.logger,
      },
      properties,
      context?.recreatedAs
    );
    if (handedOver !== undefined) return handedOver;

    try {
      await this.snsClient.send(
        new UnsubscribeCommand({
          SubscriptionArn: physicalId,
        })
      );

      this.logger.debug(`Successfully deleted SNS subscription ${logicalId}`);
    } catch (error) {
      if (error instanceof NotFoundException) {
        const clientRegion = await this.snsClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(
          mask(`Subscription ${mask(physicalId)} does not exist, skipping deletion`)
        );
        if (answeredOnFirstAttempt(error)) context?.onNothingRemoved?.();
        else context?.onMayHaveRemoved?.();
        return;
      }

      // SNS cannot unsubscribe a pending subscription (it expires): treat as deleted. The error
      // proves the region, so no region check.
      if (isPendingConfirmationError(error)) {
        this.logPendingConfirmationSkip(logicalId, mask(physicalId));
        context?.onNothingRemoved?.();
        return;
      }

      throw this.wrapMaskedAwsCallError(
        mask,
        error,
        mask(`Failed to delete SNS subscription ${logicalId}`),
        resourceType,
        logicalId,
        physicalId
      );
    }
  }

  /**
   * Never report this as `skipped`: update() aborts a replacement on a skip, so it would fail
   * permanently.
   */
  private logPendingConfirmationSkip(logicalId: string, physicalId: string): void {
    this.logger.warn(
      `SNS subscription ${logicalId} (${physicalId}) is pending confirmation and cannot be unsubscribed; ` +
        `skipping deletion to match CloudFormation behavior (the pending record expires automatically within 3 days)`
    );
  }

  getDriftReadbackKeys = (): readonly string[] => SNS_SUBSCRIPTION_READBACK_KEYS;

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    _properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    // GetSubscriptionAttributes throws InvalidParameterException, not NotFound, on the placeholder
    // id.
    if (physicalId === 'PendingConfirmation' || physicalId === 'pending confirmation') {
      return undefined;
    }

    let attributes: Record<string, string> | undefined;
    try {
      const resp = await this.snsClient.send(
        new GetSubscriptionAttributesCommand({ SubscriptionArn: physicalId })
      );
      attributes = resp.Attributes;
    } catch (err) {
      if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
      throw err;
    }
    if (!attributes) return undefined;

    const topicArn = attributes['TopicArn'];
    if (context?.afterOwnWrite !== true && topicArn) {
      const membership = await confirmTopicMembership(
        this.snsClient,
        topicArn,
        physicalId,
        attributes
      );
      if (membership === 'gone') return RESOURCE_NOT_FOUND;
    }

    const result: Record<string, unknown> = {};
    if (attributes['TopicArn'] !== undefined) result['TopicArn'] = attributes['TopicArn'];
    if (attributes['Protocol'] !== undefined) result['Protocol'] = attributes['Protocol'];
    if (attributes['Endpoint'] !== undefined) result['Endpoint'] = attributes['Endpoint'];

    if (attributes['RawMessageDelivery'] !== undefined) {
      result['RawMessageDelivery'] = attributes['RawMessageDelivery'] === 'true';
    }

    if (attributes['FilterPolicy']) {
      try {
        result['FilterPolicy'] = JSON.parse(attributes['FilterPolicy']) as unknown;
      } catch {
        result['FilterPolicy'] = attributes['FilterPolicy'];
      }
    }

    if (attributes['FilterPolicyScope'] !== undefined) {
      result['FilterPolicyScope'] = attributes['FilterPolicyScope'];
    }
    if (attributes['SubscriptionRoleArn'] !== undefined) {
      result['SubscriptionRoleArn'] = attributes['SubscriptionRoleArn'];
    }

    // Emit only when present: AWS rejects a `{}` placeholder for these policies.
    for (const key of ['RedrivePolicy', 'DeliveryPolicy', 'ReplayPolicy']) {
      const raw = attributes[key];
      if (raw) {
        try {
          result[key] = JSON.parse(raw) as unknown;
        } catch {
          result[key] = raw;
        }
      }
    }

    return result;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- explicit-override-only intentionally has no AWS calls
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.knownPhysicalId) {
      // No `Arn` attribute: the id can be `PendingConfirmation`, and a cached non-ARN would be
      // served silently.
      return { physicalId: input.knownPhysicalId, attributes: {} };
    }
    return null;
  }

  readResourceAbsence(
    id: string,
    type: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    return readSubscriptionAbsence(this.snsClient, id, type, context.expectedRegion);
  }
}

function isPendingConfirmationError(error: unknown): boolean {
  return (
    error instanceof InvalidParameterException &&
    error.message.toLowerCase().includes('pending confirmation')
  );
}
