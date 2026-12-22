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
  // Check the region before the subscription sweep reads anything.
  if (context?.expectedRegion) {
    const clientRegion = await this.snsClient.config.region();
    assertRegionMatch(clientRegion, context.expectedRegion, resourceType, logicalId, physicalId);
  }
  let unsubscribed = 0;

  try {
    // DeleteTopic leaves subscriptions live for minutes, so unsubscribe first, unless an archive
    // policy makes DeleteTopic refuse.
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
    // Once a subscription is removed, mark delete-started so a replacement does not re-adopt the
    // topic as intact.
    const started = unsubscribed > 0;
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
    // Delete classifiers read `NotFound` in a message as already deleted; only the typed not-found
    // above means that.
    const marked =
      error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
    throw started ? markDeleteStarted(marked) : marked;
  }
}
