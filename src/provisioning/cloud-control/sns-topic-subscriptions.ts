import type { CloudControlProvider } from '../cloud-control-provider.js';
import type { DeleteContext } from '../region-check.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { unsubscribeTopicSubscriptions } from '../providers/sns-topic/unsubscribe-before-delete.js';

/**
 * go-to-k/cdkd#8229: the Cloud Control route's half of the SNS topic
 * subscription sweep. The `AWS::SNS::Topic` handler sends only `DeleteTopic`
 * (its delete permissions are `sns:GetTopicAttributes, sns:DeleteTopic`), and
 * a topic deleted through `DeleteResource` left its subscription listed and
 * live exactly as the SDK route did (measured), so the subscriptions are
 * removed here first, through the SNS client, before `DeleteResource`.
 *
 * Every other type returns before any call. The SNS client must target the
 * region the Cloud Control client does (the topic ARN's region); one that
 * does not skips the sweep with a warning, and the delete goes ahead as
 * before.
 */
export async function unsubscribeBeforeCcTopicDelete(
  this: CloudControlProvider,
  resourceType: string,
  logicalId: string,
  physicalId: string,
  context: DeleteContext | undefined
): Promise<void> {
  if (resourceType !== 'AWS::SNS::Topic') return;
  const client = getAwsClients().sns;
  const regionOf = async (c: { config: { region: () => Promise<string> } }) => {
    try {
      return canonicalizeRegion((await c.config.region())?.trim());
    } catch {
      return undefined;
    }
  };
  const ccRegion = await regionOf(this.cloudControlClient);
  const snsRegion = await regionOf(client);
  if (ccRegion === undefined || ccRegion === '' || ccRegion !== snsRegion) {
    this.logger.warn(
      safeMsg`Not unsubscribing the subscriptions of SNS topic ${logicalId} before its delete: the SNS ` +
        safeMsg`client targets region '${snsRegion ?? 'unknown'}', the Cloud Control client '${ccRegion ?? 'unknown'}'. ` +
        `DeleteTopic leaves them listed and live for minutes; remove any left with aws sns unsubscribe.`
    );
    return;
  }
  await unsubscribeTopicSubscriptions({
    client,
    topicArn: physicalId,
    logicalId,
    resourceType,
    warn: (message) => this.logger.warn(message),
    mask: maskerOrIdentity(context?.maskSecrets),
  });
}
