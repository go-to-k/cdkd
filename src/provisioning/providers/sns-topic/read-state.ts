import type { SNSTopicProvider } from '../sns-topic-provider.js';
import {
  GetTopicAttributesCommand,
  ListTopicsCommand,
  ListTagsForResourceCommand,
  ListSubscriptionsByTopicCommand,
  NotFoundException,
} from '@aws-sdk/client-sns';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import type {
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import {
  SNS_MAXIMUM_MESSAGE_SIZE_DEFAULT,
  snsTopicAttributes,
  stateProtocolCaseMap,
  mapDeliveryStatusLogging,
} from './shared.js';

export async function readCurrentState(
  this: SNSTopicProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let attrs: Record<string, string> | undefined;
  try {
    const resp = await this.snsClient.send(new GetTopicAttributesCommand({ TopicArn: physicalId }));
    attrs = resp.Attributes;
  } catch (err) {
    if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!attrs) return undefined;

  const result: Record<string, unknown> = {};

  const tail = physicalId.substring(physicalId.lastIndexOf(':') + 1);
  if (tail) result['TopicName'] = tail;

  const bool: string[] = ['FifoTopic', 'ContentBasedDeduplication'];
  for (const key of bool) {
    const v = attrs[key];
    if (v !== undefined) result[key] = v === 'true';
  }

  const str: string[] = ['DisplayName', 'KmsMasterKeyId', 'TracingConfig', 'SignatureVersion'];
  for (const key of str) {
    result[key] = attrs[key] ?? '';
  }

  // FIFO-only: a '' placeholder on a standard topic would be pushed back by drift revert and
  // rejected.
  const isFifo = attrs['FifoTopic'] === 'true';
  if (isFifo) {
    result['FifoThroughputScope'] = attrs['FifoThroughputScope'] ?? '';
  }

  // Always emit, folding absent to the default, or console changes never surface as drift. `||`
  // since `Number('')` is 0.
  const liveMaxSize = attrs['MaximumMessageSize'] || SNS_MAXIMUM_MESSAGE_SIZE_DEFAULT;
  const maxSizeNumber = Number(liveMaxSize);
  result['MaximumMessageSize'] = Number.isFinite(maxSizeNumber) ? maxSizeNumber : liveMaxSize;

  for (const key of ['ArchivePolicy', 'DataProtectionPolicy']) {
    const v = attrs[key];
    if (v) {
      try {
        result[key] = JSON.parse(v) as unknown;
      } catch {
        result[key] = v;
      }
    }
  }

  // Emit `Protocol` in state's casing (CDK uses lowercase, AWS prefixes PascalCase) to avoid false
  // drift.
  result['DeliveryStatusLogging'] = mapDeliveryStatusLogging(
    attrs,
    stateProtocolCaseMap(properties?.['DeliveryStatusLogging'])
  );

  try {
    const tagsResp = await this.snsClient.send(
      new ListTagsForResourceCommand({ ResourceArn: physicalId })
    );
    const tags = normalizeAwsTagsToCfn(tagsResp.Tags);
    result['Tags'] = tags;
  } catch (err) {
    if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }

  // Surface Subscription only if state has it inline; otherwise sibling Subscription resources
  // would show as false drift.
  if (Array.isArray(properties?.['Subscription'])) {
    const subs: Array<Record<string, unknown>> = [];
    let nextToken: string | undefined;
    do {
      const resp = await this.snsClient.send(
        new ListSubscriptionsByTopicCommand({
          TopicArn: physicalId,
          ...(nextToken && { NextToken: nextToken }),
        })
      );
      for (const s of resp.Subscriptions ?? []) {
        if (!s.Protocol || !s.Endpoint) continue;
        subs.push({ Protocol: s.Protocol, Endpoint: s.Endpoint });
      }
      nextToken = resp.NextToken;
    } while (nextToken);
    subs.sort((a, b) =>
      `${String(a['Protocol'])} ${String(a['Endpoint'])}`.localeCompare(
        `${String(b['Protocol'])} ${String(b['Endpoint'])}`
      )
    );
    result['Subscription'] = subs;
  }

  return result;
}

export async function importImpl(
  this: SNSTopicProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    try {
      await this.snsClient.send(new GetTopicAttributesCommand({ TopicArn: input.knownPhysicalId }));
      // The resolver reads the physical id as a name, but it is the ARN: record TopicArn /
      // TopicName attributes.
      return {
        physicalId: input.knownPhysicalId,
        attributes: snsTopicAttributes(input.knownPhysicalId),
      };
    } catch (err) {
      if (err instanceof NotFoundException) return null;
      throw err;
    }
  }

  const desiredName =
    typeof input.properties?.['TopicName'] === 'string' ? input.properties['TopicName'] : undefined;
  if (!desiredName) return null;

  let marker: string | undefined;
  do {
    const list = await this.snsClient.send(
      new ListTopicsCommand({ ...(marker && { NextToken: marker }) })
    );
    for (const t of list.Topics ?? []) {
      if (!t.TopicArn) continue;
      const arnTail = t.TopicArn.substring(t.TopicArn.lastIndexOf(':') + 1);
      if (arnTail === desiredName) {
        return { physicalId: t.TopicArn, attributes: snsTopicAttributes(t.TopicArn) };
      }
    }
    marker = list.NextToken;
  } while (marker);
  return null;
}
