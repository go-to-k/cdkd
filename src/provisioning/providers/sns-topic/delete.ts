import type { SNSTopicProvider } from '../sns-topic-provider.js';
import { DeleteTopicCommand, NotFoundException } from '@aws-sdk/client-sns';
import { markNotGone } from '../../not-gone.js';
import { markDeleteStarted } from '../../delete-started.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import {
  declaresArchivePolicy,
  sweepIsStrict,
  unsubscribeTopicSubscriptions,
} from './unsubscribe-before-delete.js';

/**
 * Delete an SNS topic
 */
export async function deleteImpl(
  this: SNSTopicProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  const mask = maskerOrIdentity(context?.maskSecrets);
  this.logger.debug(mask(`Deleting SNS topic ${logicalId}: ${physicalId}`));
  // A recorded region that differs from the client's refuses before the
  // sweep reads anything, as it would on the delete's not-found.
  if (context?.expectedRegion) {
    const clientRegion = await this.snsClient.config.region();
    assertRegionMatch(clientRegion, context.expectedRegion, resourceType, logicalId, physicalId);
  }
  let unsubscribed = 0;

  try {
    // go-to-k/cdkd#8229: DeleteTopic leaves the subscriptions live for minutes.
    // A topic with an archive policy is refused by DeleteTopic: nothing is swept.
    if (!declaresArchivePolicy(properties)) {
      unsubscribed = await unsubscribeTopicSubscriptions({
        client: this.snsClient,
        topicArn: physicalId,
        logicalId,
        resourceType,
        warn: (message) => this.logger.warn(message),
        mask,
        strict: sweepIsStrict(context),
      });
    }
    await this.snsClient.send(new DeleteTopicCommand({ TopicArn: physicalId }));
    this.logger.debug(`Successfully deleted SNS topic ${logicalId}`);
  } catch (error) {
    if (error instanceof NotFoundException) {
      const clientRegion = await this.snsClient.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(mask(`SNS topic ${physicalId} does not exist, skipping deletion`));
      return;
    }
    // The topic is no longer as recorded once a subscription went: a
    // replacement must not re-adopt it as intact (go-to-k/cdkd#4946).
    // A sweep failing after a removal marked `error` itself, which the
    // wrap below keeps as its cause (`isDeleteStarted` reads the chain).
    const started = unsubscribed > 0;
    // The sweep's own refusal is already worded for this topic.
    if (error instanceof ProvisioningError) throw started ? markDeleteStarted(error) : error;
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete SNS topic ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // The wrap names an AWS failure by its CLASS, and the delete classifiers
    // read `NotFoundException` in a message as "already deleted": only the
    // typed not-found above means this resource is gone (go-to-k/cdkd#2319).
    const marked =
      error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
    throw started ? markDeleteStarted(marked) : marked;
  }
}
