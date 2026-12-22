import {
  AuthorizationErrorException,
  ListSubscriptionsByTopicCommand,
  NotFoundException,
  type SNSClient,
} from '@aws-sdk/client-sns';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';

export const membershipTiming = { absentRecheckMs: 2000 };

/**
 * Re-read before `gone`: the listing can lag a fresh Subscribe. A cross-account topic may refuse
 * the list call (`unconfirmable`).
 */
export async function confirmTopicMembership(
  client: SNSClient,
  topicArn: string,
  subscriptionArn: string,
  attributes: Readonly<Record<string, string>>
): Promise<'listed' | 'gone' | 'unconfirmable'> {
  const pending =
    attributes['PendingConfirmation'] === 'true'
      ? { protocol: attributes['Protocol'], endpoint: attributes['Endpoint'] }
      : undefined;
  const read = async (): Promise<'listed' | 'absent' | 'topic-gone' | 'unconfirmable'> => {
    try {
      return await readTopicMembership(client, topicArn, subscriptionArn, pending);
    } catch (err) {
      const topicAccount = topicArn.split(':')[4];
      const owner = attributes['Owner'];
      if (
        err instanceof AuthorizationErrorException &&
        owner !== undefined &&
        topicAccount !== undefined &&
        owner !== topicAccount
      ) {
        return 'unconfirmable';
      }
      throw err;
    }
  };
  let verdict = await read();
  if (verdict === 'absent') {
    await deadlineSleep(membershipTiming.absentRecheckMs);
    verdict = await read();
  }
  if (verdict === 'listed' || verdict === 'unconfirmable') return verdict;
  return 'gone';
}

/**
 * SNS answers GetSubscriptionAttributes even after the topic is deleted; a pending subscription is
 * listed as `PendingConfirmation`, not its ARN.
 */
export async function readTopicMembership(
  client: SNSClient,
  topicArn: string,
  subscriptionArn: string,
  pending: { protocol: string | undefined; endpoint: string | undefined } | undefined
): Promise<'listed' | 'absent' | 'topic-gone'> {
  let nextToken: string | undefined;
  do {
    let resp;
    try {
      resp = await client.send(
        new ListSubscriptionsByTopicCommand({
          TopicArn: topicArn,
          ...(nextToken && { NextToken: nextToken }),
        })
      );
    } catch (err) {
      if (err instanceof NotFoundException) return 'topic-gone';
      throw err;
    }
    for (const s of resp?.Subscriptions ?? []) {
      if (s.SubscriptionArn === subscriptionArn) return 'listed';
      if (
        pending !== undefined &&
        s.SubscriptionArn === 'PendingConfirmation' &&
        s.Protocol === pending.protocol &&
        s.Endpoint !== undefined &&
        pending.endpoint !== undefined &&
        maskUrlPassword(s.Endpoint) === maskUrlPassword(pending.endpoint)
      ) {
        return 'listed';
      }
    }
    nextToken = resp?.NextToken;
  } while (nextToken);
  return 'absent';
}

/**
 * ListSubscriptionsByTopic masks a basic-auth password as `****`; GetSubscriptionAttributes
 * returns it in the clear.
 */
function maskUrlPassword(endpoint: string): string {
  return endpoint.replace(/^(https?:\/\/[^:/?#@]*:)[^/?#@]*@/i, '$1****@');
}
