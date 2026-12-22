import { GetSubscriptionAttributesCommand, type SNSClient } from '@aws-sdk/client-sns';
import { errorNamed, readAbsenceInRegion } from '../../resource-absence.js';
import { arnInRegion } from '../orphan-absence-ids.js';

/**
 * Must not match the `PendingConfirmation` placeholder or create's `<topicArn>:<logicalId>`
 * fallback.
 */
const SUBSCRIPTION_ARN_REST =
  /^[\w.-]+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function readSubscriptionAbsence(
  client: SNSClient,
  physicalId: string,
  resourceType: string,
  expectedRegion: string
): Promise<boolean | undefined> {
  if (resourceType !== 'AWS::SNS::Subscription') return undefined;
  if (!arnInRegion(physicalId, 'sns', expectedRegion, SUBSCRIPTION_ARN_REST)) return undefined;
  return readAbsenceInRegion(
    client,
    expectedRegion,
    async () => {
      const { Attributes } = await client.send(
        new GetSubscriptionAttributesCommand({ SubscriptionArn: physicalId })
      );
      const arn = Attributes?.['SubscriptionArn'];
      return arn === undefined || arn === physicalId ? false : undefined;
    },
    (error) => errorNamed(error, 'NotFoundException')
  );
}
