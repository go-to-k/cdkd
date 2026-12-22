import { GetHostedZoneCommand, type Route53Client } from '@aws-sdk/client-route-53';
import { isoTimestampAttribute } from '../../attribute-timestamp.js';

export const HOSTED_ZONE_CHANGE_HISTORY_ATTRIBUTE = 'HostedZoneFeatures.ChangeHistory';

/**
 * CloudFormation serves only the whole struct, not dotted members. Read live: it changes after
 * create.
 */
export async function readHostedZoneChangeHistory(
  client: Route53Client,
  hostedZoneId: string
): Promise<{ Status?: string; RetentionStartsAt?: string } | undefined> {
  const response = await client.send(new GetHostedZoneCommand({ Id: hostedZoneId }));
  const history = response.HostedZone?.Features?.ChangeHistory;
  if (!history) return undefined;
  const retentionStartsAt = isoTimestampAttribute(history.RetentionStartsAt);
  return {
    ...(history.Status !== undefined && { Status: history.Status }),
    ...(retentionStartsAt !== undefined && { RetentionStartsAt: retentionStartsAt }),
  };
}
