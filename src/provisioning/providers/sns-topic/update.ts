import type { SNSTopicProvider } from '../sns-topic-provider.js';
import {
  ListSubscriptionsByTopicCommand,
  SetTopicAttributesCommand,
  SubscribeCommand,
  UnsubscribeCommand,
  TagResourceCommand,
  UntagResourceCommand,
  type SubscribeCommandInput,
} from '@aws-sdk/client-sns';
import { CdkdError, ProvisioningError } from '../../../utils/error-handler.js';
import { stringifyValue } from '../../../utils/stringify.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { survivingHolderOfPhysicalId } from '../../surviving-holders.js';
import { planTagDiff, tagPlanWarning, refuseMalformedDesiredTags } from '../../tag-list.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { refuseMalformedInlineSubscription } from './shared.js';
import type { ResourceUpdateResult, UpdateContext, SecretMasker } from '../../../types/resource.js';
import {
  SNS_MAXIMUM_MESSAGE_SIZE_DEFAULT,
  SNS_SIGNATURE_VERSION_DEFAULT,
  SNS_TRACING_CONFIG_DEFAULT,
  buildSubscriptionAttributes,
  buildDeliveryStatusAttributeMap,
  deliveryStatusRemovalResetValue,
} from './shared.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

export async function update(
  this: SNSTopicProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  try {
    return await this.applyUpdate(
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context?.maskSecrets
    );
  } catch (error) {
    // Rethrow cdkd errors untouched: the deploy engine matches ResourceUpdateNotSupportedError by
    // class.
    if (error instanceof CdkdError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update SNS topic ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function applyUpdate(
  this: SNSTopicProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  maskSecrets?: SecretMasker
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating SNS topic ${logicalId}: ${physicalId}`);

  // A removed or '' attribute that SNS refuses as '' needs its service default sent;
  // FifoThroughputScope cannot be unset.
  // cfn-verdict: sns-fifo-throughput-scope-removal (dated in scripts/cfn-verdicts.ts, #8006)
  const mutableAttributes: Array<{
    name: string;
    prop: string;
    serialize?: boolean;
    resetValue?: string;
  }> = [
    { name: 'DisplayName', prop: 'DisplayName' },
    { name: 'KmsMasterKeyId', prop: 'KmsMasterKeyId' },
    {
      name: 'ContentBasedDeduplication',
      prop: 'ContentBasedDeduplication',
      resetValue: 'false',
    },
    { name: 'TracingConfig', prop: 'TracingConfig', resetValue: SNS_TRACING_CONFIG_DEFAULT },
    {
      name: 'SignatureVersion',
      prop: 'SignatureVersion',
      resetValue: SNS_SIGNATURE_VERSION_DEFAULT,
    },
    { name: 'FifoThroughputScope', prop: 'FifoThroughputScope' },
    { name: 'ArchivePolicy', prop: 'ArchivePolicy', serialize: true, resetValue: '{}' },
    { name: 'DataProtectionPolicy', prop: 'DataProtectionPolicy', serialize: true },
    {
      name: 'MaximumMessageSize',
      prop: 'MaximumMessageSize',
      resetValue: SNS_MAXIMUM_MESSAGE_SIZE_DEFAULT,
    },
  ];

  for (const attr of mutableAttributes) {
    const newVal = properties[attr.prop];
    const oldVal = previousProperties[attr.prop];
    if (JSON.stringify(newVal) !== JSON.stringify(oldVal)) {
      let value: string;
      if (
        newVal === undefined ||
        newVal === null ||
        (newVal === '' && attr.resetValue !== undefined)
      ) {
        value = attr.resetValue ?? '';
      } else if (attr.serialize && typeof newVal !== 'string') {
        value = JSON.stringify(newVal);
      } else {
        value = stringifyValue(newVal);
      }
      throwIfDeadlineExpired();
      await this.snsClient.send(
        new SetTopicAttributesCommand({
          TopicArn: physicalId,
          AttributeName: attr.name,
          AttributeValue: value,
        })
      );
      this.logger.debug(`Updated ${attr.name} for topic ${physicalId}`);
    }
  }

  if (
    JSON.stringify(properties['DeliveryStatusLogging']) !==
    JSON.stringify(previousProperties['DeliveryStatusLogging'])
  ) {
    const desiredAttributes = buildDeliveryStatusAttributeMap(
      properties['DeliveryStatusLogging'],
      logicalId,
      'warn',
      maskSecrets
    );
    const previousAttributes = buildDeliveryStatusAttributeMap(
      previousProperties['DeliveryStatusLogging'],
      logicalId,
      'skip'
    );
    for (const [attributeName, attributeValue] of desiredAttributes) {
      throwIfDeadlineExpired();
      if (previousAttributes.get(attributeName) === attributeValue) continue;
      await this.snsClient.send(
        new SetTopicAttributesCommand({
          TopicArn: physicalId,
          AttributeName: attributeName,
          AttributeValue: attributeValue,
        })
      );
    }
    for (const attributeName of previousAttributes.keys()) {
      throwIfDeadlineExpired();
      if (desiredAttributes.has(attributeName)) continue;
      await this.snsClient.send(
        new SetTopicAttributesCommand({
          TopicArn: physicalId,
          AttributeName: attributeName,
          AttributeValue: deliveryStatusRemovalResetValue(attributeName),
        })
      );
      this.logger.debug(
        `Reset removed delivery status attribute ${attributeName} for topic ${physicalId}`
      );
    }
  }

  if (
    JSON.stringify(properties['Subscription']) !==
    JSON.stringify(previousProperties['Subscription'])
  ) {
    await this.reconcileInlineSubscriptions(
      physicalId,
      (previousProperties['Subscription'] as Array<Record<string, unknown>>) || [],
      (properties['Subscription'] as Array<Record<string, unknown>>) || [],
      logicalId,
      maskerOrIdentity(maskSecrets)
    );
  }

  const tagPlan = planTagDiff(previousProperties['Tags'], properties['Tags']);
  const tagWarning = tagPlanWarning(tagPlan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  if (tagPlan.remove.length > 0) {
    await this.snsClient.send(
      new UntagResourceCommand({
        ResourceArn: physicalId,
        TagKeys: tagPlan.remove,
      })
    );
  }
  if (tagPlan.set.size > 0) {
    await this.snsClient.send(
      new TagResourceCommand({
        ResourceArn: physicalId,
        Tags: [...tagPlan.set].map(([Key, Value]) => ({ Key, Value })),
      })
    );
  }
  if (tagPlan.remove.length > 0 || tagPlan.set.size > 0) {
    this.logger.debug(`Updated tags for topic ${physicalId}`);
  }

  const topicName = physicalId.split(':').pop() || logicalId;

  return {
    physicalId,
    wasReplaced: false,
    attributes: {
      TopicArn: physicalId,
      TopicName: topicName,
    },
  };
}

export async function subscribeInline(
  this: SNSTopicProvider,
  topicArn: string,
  sub: Record<string, unknown>,
  logicalId: string,
  mask: MaskerFn
): Promise<void> {
  const { protocol, endpoint } = refuseMalformedInlineSubscription(sub, logicalId, mask);

  const attributes = buildSubscriptionAttributes(sub);
  const input: SubscribeCommandInput = {
    TopicArn: topicArn,
    Protocol: protocol,
    Endpoint: endpoint,
    ReturnSubscriptionArn: true,
    ...(Object.keys(attributes).length > 0 && { Attributes: attributes }),
  };
  await this.snsClient.send(new SubscribeCommand(input));
  this.logger.debug(`Subscribed ${protocol}:${endpoint} to topic ${topicArn} for ${logicalId}`);
}

export async function reconcileInlineSubscriptions(
  this: SNSTopicProvider,
  topicArn: string,
  oldSubs: Array<Record<string, unknown>>,
  newSubs: Array<Record<string, unknown>>,
  logicalId: string,
  mask: MaskerFn
): Promise<void> {
  const key = (protocol: unknown, endpoint: unknown): string =>
    `${String(protocol)}${String(endpoint)}`;

  const oldKeys = new Set(oldSubs.map((s) => key(s['Protocol'], s['Endpoint'])));
  const newKeys = new Set(newSubs.map((s) => key(s['Protocol'], s['Endpoint'])));

  for (const sub of newSubs) {
    if (!oldKeys.has(key(sub['Protocol'], sub['Endpoint']))) {
      throwIfDeadlineExpired();
      await this.subscribeInline(topicArn, sub, logicalId, mask);
    }
  }

  const removed = oldSubs.filter((s) => !newKeys.has(key(s['Protocol'], s['Endpoint'])));
  if (removed.length === 0) return;

  const arnByKey = new Map<string, string>();
  let nextToken: string | undefined;
  do {
    const resp = await this.snsClient.send(
      new ListSubscriptionsByTopicCommand({
        TopicArn: topicArn,
        ...(nextToken && { NextToken: nextToken }),
      })
    );
    for (const s of resp.Subscriptions ?? []) {
      if (!s.SubscriptionArn || s.SubscriptionArn === 'PendingConfirmation') continue;
      arnByKey.set(key(s.Protocol, s.Endpoint), s.SubscriptionArn);
    }
    nextToken = resp.NextToken;
  } while (nextToken);

  for (const sub of removed) {
    throwIfDeadlineExpired();
    const arn = arnByKey.get(key(sub['Protocol'], sub['Endpoint']));
    if (!arn) {
      this.logger.debug(
        `No confirmed SubscriptionArn for ${String(sub['Protocol'])}:${String(sub['Endpoint'])} on topic ${topicArn} — skipping unsubscribe`
      );
      continue;
    }
    const holder = survivingHolderOfPhysicalId('AWS::SNS::Subscription', logicalId, arn);
    if (holder !== undefined) {
      this.logger.info(
        safeMsg`SNS topic ${logicalId}: ${holder[0]} of this stack holds a subscription dropped from it, so it was left in place`
      );
      continue;
    }
    throwIfDeadlineExpired();
    await this.snsClient.send(new UnsubscribeCommand({ SubscriptionArn: arn }));
    this.logger.debug(`Unsubscribed ${arn} from topic ${topicArn} for ${logicalId}`);
  }
}
