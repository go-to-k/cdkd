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
 * go-to-k/cdkd#8229: unsubscribe every subscription of a topic BEFORE its
 * `DeleteTopic`, on both delete routes (the SDK provider and Cloud Control)
 * and in the SDK create's failed-wiring cleanup.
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
 * nothing behind (measured). The topic's own delete would end every one of
 * them, out-of-stack and other accounts' included, so the sweep removes no
 * more than the delete was documented to.
 *
 * - A pending-confirmation subscription is left: SNS refuses to unsubscribe
 *   it, it delivers nothing, and it expires on its own.
 * - The listing is read again after the unsubscribes, a few times with a short
 *   delay, and anything still listed (one first listed there included: the
 *   topic's delete would end it too) is unsubscribed again; one still listed
 *   at the end refuses the delete, so a retry sweeps it.
 * - A listing or unsubscribe the caller is not granted (the CloudFormation
 *   handler needs only `sns:DeleteTopic`) warns and lets the delete go ahead
 *   on a destroy ({@link sweepIsStrict}); on any other delete it refuses,
 *   since the old subscription would deliver to the topic created next.
 * - The sweep and the delete are two steps. Any failure after a subscription
 *   was removed is marked `markDeleteStarted`, so a replacement never
 *   re-adopts the stripped topic as intact; every refusal is `markNotGone`.
 *
 * Only a topic delete calls this: an ordinary deploy makes no call.
 */
export async function unsubscribeTopicSubscriptions(input: {
  client: SNSClient;
  topicArn: string;
  logicalId: string;
  resourceType: string;
  warn: (message: string) => void;
  mask: (text: string) => string;
  /** Refuse, rather than warn, when the sweep is not granted. */
  strict: boolean;
}): Promise<number> {
  let removed = 0;
  try {
    // Pending, or (on a lenient delete) not granted: left on purpose.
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
        // Settled, not `Promise.all`: a failure must not hide a sibling's
        // removal (the delete-started mark counts it) nor leave it running.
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
 * Only a destroy (`stackDestroy`, set by `cdkd destroy` / `cdkd state
 * destroy` alone) may let an ungranted sweep warn and go ahead. Every other
 * delete refuses it: a replacement, a `--recreate-via-*` re-create, the
 * update-failure fallback and a rollback create the name again at once (and
 * they carry a `deletionPolicy` too, from `replacementDeleteContext`, so its
 * presence says nothing), and a template removal can be followed by a deploy
 * adding the topic back while the old subscriptions are still live.
 */
export function sweepIsStrict(context: DeleteContext | undefined): boolean {
  return context?.stackDestroy !== true;
}

/**
 * Does the recorded topic declare an archive policy? SNS refuses
 * `DeleteTopic` on such a topic (`InvalidState: Cannot delete a topic with an
 * ArchivePolicy`, measured), as CloudFormation's delete does, so the sweep
 * would strip the subscriptions of a topic that then stays.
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

/**
 * The topic's subscription ARNs a delete can remove (pending-confirmation
 * entries, whose ARN SNS lists as `PendingConfirmation`, left out), or
 * `undefined` when the topic is gone or (on a lenient delete) the listing is
 * not granted.
 */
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

/**
 * The delete's refusal, naming the topic. `markNotGone`: its text names a
 * template logical id, which the already-deleted classifiers must not read.
 */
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

/** SNS's typed not-found (the SDK names its `NotFound` code `NotFoundException`). */
function isNotFound(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'NotFoundException';
}

/** SNS refuses `Unsubscribe` on a subscription still pending confirmation. */
function isPendingConfirmationError(error: unknown): boolean {
  return (
    error instanceof InvalidParameterException &&
    error.message.toLowerCase().includes('pending confirmation')
  );
}
