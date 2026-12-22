import {
  InvalidParameterException,
  ListSubscriptionsByTopicCommand,
  UnsubscribeCommand,
  type SNSClient,
} from '@aws-sdk/client-sns';
import { isAccessDeniedError } from '../../name-lookup.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { markNotGone } from '../../not-gone.js';
import { markDeleteStarted } from '../../delete-started.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import type { DeleteContext } from '../../region-check.js';
import { deadlineSleep, throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

/**
 * DeleteTopic does not remove subscriptions at once; one left over delivers to a re-created
 * same-name topic, so unsubscribe first.
 */
export async function unsubscribeTopicSubscriptions(input: {
  client: SNSClient;
  topicArn: string;
  logicalId: string;
  resourceType: string;
  warn: (message: string) => void;
  mask: (text: string) => string;
  strict: boolean;
}): Promise<number> {
  let removed = 0;
  try {
    const leftInPlace = new Set<string>();
    for (let pass = 0; ; pass++) {
      const listed = await listConfirmed(input);
      if (listed === undefined) return removed;
      const todo = listed.filter((arn) => !leftInPlace.has(arn));
      if (todo.length === 0) return removed;
      if (pass === VERIFY_PASSES) {
        throw wrapSweepError(
          input,
          `${todo.length} subscription(s) are still listed after Unsubscribe, so the topic ` +
            `was not deleted (DeleteTopic would leave them live). Retry the operation.`
        );
      }
      if (pass > 0) await sleep(VERIFY_DELAY_MS * pass);
      for (let i = 0; i < todo.length; i += UNSUBSCRIBE_CONCURRENCY) {
        throwIfDeadlineExpired();
        // allSettled, not all: a failure must not hide a sibling's removal (delete-started counts
        // it) nor leave it running.
        const outcomes = await Promise.allSettled(
          todo.slice(i, i + UNSUBSCRIBE_CONCURRENCY).map((arn) => unsubscribeOne(input, arn))
        );
        let failure: { reason: unknown } | undefined;
        for (const [j, outcome] of outcomes.entries()) {
          if (outcome.status === 'rejected') failure ??= outcome;
          else if (outcome.value === 'removed') removed++;
          else if (outcome.value === 'left') leftInPlace.add(todo[i + j]!);
        }
        if (failure !== undefined) throw failure.reason;
      }
    }
  } catch (error) {
    throw removed > 0 ? markDeleteStarted(error) : error;
  }
}

/**
 * Only stackDestroy may let an ungranted sweep warn; other deletes may re-create the name
 * (deletionPolicy presence says nothing).
 */
export function sweepIsStrict(context: DeleteContext | undefined): boolean {
  return context?.stackDestroy !== true;
}

/**
 * SNS refuses DeleteTopic on a topic with an ArchivePolicy, so sweeping it would strip
 * subscriptions from a topic that stays.
 */
export function declaresArchivePolicy(properties: Record<string, unknown> | undefined): boolean {
  const value = properties?.['ArchivePolicy'];
  if (value === undefined || value === null || value === '') return false;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return typeof value !== 'string' || value.trim() !== '{}';
}

const VERIFY_PASSES = 3;
const VERIFY_DELAY_MS = 200;
const UNSUBSCRIBE_CONCURRENCY = 8;

function sleep(ms: number): Promise<void> {
  return deadlineSleep(ms);
}

async function unsubscribeOne(
  input: Parameters<typeof unsubscribeTopicSubscriptions>[0],
  subscriptionArn: string
): Promise<'removed' | 'left' | 'gone'> {
  try {
    await input.client.send(new UnsubscribeCommand({ SubscriptionArn: subscriptionArn }));
    return 'removed';
  } catch (error) {
    if (isNotFound(error)) return 'gone';
    if (isPendingConfirmationError(error)) return 'left';
    if (!isAccessDeniedError(error)) throw error;
    const failure = describeAwsFailure(error).summary;
    if (input.strict) {
      throw markNonRetryable(
        wrapSweepError(
          input,
          `cdkd could not unsubscribe a subscription of it first (${failure}), and DeleteTopic ` +
            `leaves it live to deliver to a topic created again under the name. Grant ` +
            `sns:Unsubscribe, or unsubscribe it yourself and re-run: `,
          pasteableAwsCommand(
            input.mask
          )`aws sns unsubscribe --subscription-arn ${subscriptionArn}`.render()
        )
      );
    }
    input.warn(
      input.mask(
        `Could not unsubscribe ${subscriptionArn} before deleting SNS topic ${input.logicalId} ` +
          `(${failure}): DeleteTopic leaves it listed and live for minutes. Grant ` +
          `sns:Unsubscribe, or run: `
      ) +
        pasteableAwsCommand(
          input.mask
        )`aws sns unsubscribe --subscription-arn ${subscriptionArn}`.render()
    );
    return 'left';
  }
}

async function listConfirmed(
  input: Parameters<typeof unsubscribeTopicSubscriptions>[0]
): Promise<string[] | undefined> {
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
    if (!isAccessDeniedError(error)) throw error;
    const failure = describeAwsFailure(error).summary;
    if (input.strict) {
      throw markNonRetryable(
        wrapSweepError(
          input,
          `cdkd could not list its subscriptions to unsubscribe them first (${failure}), and ` +
            `DeleteTopic leaves them live to deliver to a topic created again under the name. ` +
            `Grant sns:ListSubscriptionsByTopic and sns:Unsubscribe, then re-run.`
        )
      );
    }
    input.warn(
      input.mask(
        `Could not list the subscriptions of SNS topic ${input.logicalId} before deleting it ` +
          `(${failure}): DeleteTopic leaves them listed and live for minutes. Grant ` +
          `sns:ListSubscriptionsByTopic and sns:Unsubscribe to have cdkd remove them first.`
      )
    );
    return undefined;
  }
  return arns;
}

/** markNotGone: the text names a logical id, which the already-deleted classifiers must not read. */
function wrapSweepError(
  input: Parameters<typeof unsubscribeTopicSubscriptions>[0],
  reason: string,
  command = ''
): ProvisioningError {
  return markNotGone(
    new ProvisioningError(
      input.mask(`Failed to delete SNS topic ${input.logicalId}: ${reason}`) + command,
      input.resourceType,
      input.logicalId,
      input.topicArn
    )
  );
}

function isNotFound(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'NotFoundException';
}

function isPendingConfirmationError(error: unknown): boolean {
  return (
    error instanceof InvalidParameterException &&
    error.message.toLowerCase().includes('pending confirmation')
  );
}
