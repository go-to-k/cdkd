import {
  ListSubscriptionsByTopicCommand,
  UnsubscribeCommand,
  type SNSClient,
} from '@aws-sdk/client-sns';
import { isAccessDeniedError } from '../../name-lookup.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';

/**
 * go-to-k/cdkd#8229: unsubscribe every subscription of a topic BEFORE its
 * `DeleteTopic`, on both delete routes (the SDK provider and Cloud Control).
 *
 * `DeleteTopic` does not remove a topic's subscriptions at once, whatever the
 * SNS API reference says ("deletes a topic and all its subscriptions").
 * Measured on real AWS (SDK and Cloud Control route alike): after the delete,
 * `ListSubscriptionsByTopic` refuses the gone topic, but the account-wide
 * `ListSubscriptions` still lists each subscription for over five minutes,
 * `GetSubscriptionAttributes` still reads it, and `Unsubscribe` still removes
 * it. When the same name is created again in that window (a
 * `--recreate-via-*` re-create, the update-failure fallback, `--replace`), the
 * old subscription delivers to the new topic beside the one cdkd re-creates,
 * and no later delete of the topic removes it. Unsubscribing first leaves
 * nothing behind (measured), so a same-name re-create starts clean and a
 * destroy leaves no subscription the topic held, inline `Subscription`
 * entries and out-of-stack ones included -- the ones `DeleteTopic` was meant
 * to remove anyway.
 *
 * A pending-confirmation subscription is skipped: SNS refuses to unsubscribe
 * it, it delivers nothing, and it expires on its own. A NotFound listing means
 * the topic is gone already, which the caller's `DeleteTopic` handles. A
 * listing or unsubscribe the caller is not granted (the CloudFormation handler
 * needs only `sns:DeleteTopic`) warns and lets the delete go ahead, so a
 * least-privilege destroy still succeeds. Any subscription still listed after
 * the unsubscribes fails the delete before `DeleteTopic`, so a retry sweeps it
 * again rather than leaving it behind.
 *
 * Only the topic-delete path calls this: an ordinary deploy that deletes no
 * topic makes no call.
 */
export async function unsubscribeTopicSubscriptions(input: {
  client: SNSClient;
  topicArn: string;
  logicalId: string;
  resourceType: string;
  warn: (message: string) => void;
  mask: (text: string) => string;
}): Promise<void> {
  const { client, topicArn, logicalId, resourceType } = input;
  const listed = await listConfirmed(input);
  if (listed === undefined || listed.length === 0) return;
  // Left in place on purpose (pending confirmation, or not granted): the
  // verification below does not count them.
  const leftInPlace = new Set<string>();
  for (const subscriptionArn of listed) {
    try {
      await client.send(new UnsubscribeCommand({ SubscriptionArn: subscriptionArn }));
    } catch (error) {
      if (isNotFound(error)) continue;
      if (isPendingConfirmationRefusal(error)) {
        leftInPlace.add(subscriptionArn);
        continue;
      }
      if (isAccessDeniedError(error)) {
        leftInPlace.add(subscriptionArn);
        input.warn(
          input.mask(
            `Could not unsubscribe ${subscriptionArn} before deleting SNS topic ${logicalId} ` +
              `(${describeAwsFailure(error).summary}): DeleteTopic leaves it listed and live for ` +
              `minutes, and a topic re-created under the same name receives its deliveries. ` +
              `Grant sns:Unsubscribe, or run: `
          ) +
            pasteableAwsCommand(
              input.mask
            )`aws sns unsubscribe --subscription-arn ${subscriptionArn}`.render()
        );
        continue;
      }
      throw error;
    }
  }
  // Verify, rather than trust the Unsubscribe answers. A subscription added
  // between the two listings is not this delete's to judge.
  const remaining = await listConfirmed(input);
  const unremoved = (remaining ?? []).filter(
    (arn) => listed.includes(arn) && !leftInPlace.has(arn)
  );
  if (unremoved.length === 0) return;
  throw new ProvisioningError(
    input.mask(
      `Failed to delete SNS topic ${logicalId}: ${unremoved.length} subscription(s) are still ` +
        `listed after Unsubscribe, so the topic was not deleted (DeleteTopic would leave them ` +
        `live). Retry the operation.`
    ),
    resourceType,
    logicalId,
    topicArn
  );
}

/**
 * The topic's subscription ARNs a delete can remove (pending-confirmation
 * entries, whose ARN SNS lists as `PendingConfirmation`, left out), or
 * `undefined` when the topic is gone or the listing is not granted.
 */
async function listConfirmed(input: {
  client: SNSClient;
  topicArn: string;
  logicalId: string;
  warn: (message: string) => void;
  mask: (text: string) => string;
}): Promise<string[] | undefined> {
  const arns: string[] = [];
  let nextToken: string | undefined;
  try {
    do {
      const page = await input.client.send(
        new ListSubscriptionsByTopicCommand({
          TopicArn: input.topicArn,
          ...(nextToken !== undefined && { NextToken: nextToken }),
        })
      );
      for (const sub of page?.Subscriptions ?? []) {
        const arn = sub.SubscriptionArn;
        if (typeof arn === 'string' && arn.startsWith('arn:')) arns.push(arn);
      }
      nextToken = page?.NextToken;
    } while (nextToken !== undefined && nextToken !== '');
  } catch (error) {
    if (isNotFound(error)) return undefined;
    if (isAccessDeniedError(error)) {
      input.warn(
        input.mask(
          `Could not list the subscriptions of SNS topic ${input.logicalId} before deleting it ` +
            `(${describeAwsFailure(error).summary}): DeleteTopic leaves them listed and live for minutes, ` +
            `and a topic re-created under the same name receives their deliveries. Grant ` +
            `sns:ListSubscriptionsByTopic and sns:Unsubscribe to have cdkd remove them first.`
        )
      );
      return undefined;
    }
    throw error;
  }
  return arns;
}

/** SNS's typed not-found (the SDK names its `NotFound` code `NotFoundException`). */
function isNotFound(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'NotFoundException';
}

/** SNS refuses `Unsubscribe` on a subscription still pending confirmation. */
function isPendingConfirmationRefusal(error: unknown): boolean {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' && /pending confirmation/i.test(message);
}
