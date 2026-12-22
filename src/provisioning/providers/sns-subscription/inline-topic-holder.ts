import { GetSubscriptionAttributesCommand, type SNSClient } from '@aws-sdk/client-sns';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { inlineParentHold, leftToInlineParent } from '../../inline-parent-holders.js';

const TYPE = 'AWS::SNS::Subscription';

/**
 * State redacts an endpoint that comes from a secret, while a topic updated by this run still holds
 * its plaintext, so a redacted endpoint is read from the live subscription.
 */
export async function leftToInlineTopic(input: {
  client: SNSClient;
  logicalId: string;
  subscriptionArn: string;
  properties: Record<string, unknown> | undefined;
  recreatedAs: Readonly<Record<string, unknown>> | undefined;
  logger: {
    debug(message: string): void;
    info(message: string): void;
    warn(message: string): void;
  };
}): Promise<boolean> {
  const { client, logicalId, recreatedAs, logger } = input;
  let properties = input.properties;
  if (inlineParentHold(TYPE, logicalId, properties, recreatedAs).kind === 'unreadable') {
    try {
      const { Attributes: live } = await client.send(
        new GetSubscriptionAttributesCommand({ SubscriptionArn: input.subscriptionArn })
      );
      if (live?.['Protocol'] !== undefined && live['Endpoint'] !== undefined) {
        properties = { ...properties, Protocol: live['Protocol'], Endpoint: live['Endpoint'] };
      }
    } catch (error) {
      if ((error as { name?: string } | null)?.name === 'NotFoundException') return false;
      logger.debug(
        safeMsg`${logicalId}: reading its live endpoint failed: ${describeAwsFailure(error).summary}`
      );
    }
  }
  return leftToInlineParent(TYPE, logicalId, properties, recreatedAs, logger);
}
