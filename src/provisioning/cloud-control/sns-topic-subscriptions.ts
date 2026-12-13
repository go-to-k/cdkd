import { SNSClient } from '@aws-sdk/client-sns';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import type { DeleteContext } from '../region-check.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { markNotGone } from '../not-gone.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { markDeleteStarted } from '../delete-started.js';
import {
  declaresArchivePolicy,
  sweepIsStrict,
  unsubscribeTopicSubscriptions,
} from '../providers/sns-topic/unsubscribe-before-delete.js';

/**
 * go-to-k/cdkd#8229: the Cloud Control route's half of the SNS topic
 * subscription sweep. The `AWS::SNS::Topic` handler sends only `DeleteTopic`
 * (its delete permissions are `sns:GetTopicAttributes, sns:DeleteTopic`), and
 * a topic deleted through `DeleteResource` left its subscription listed and
 * live exactly as the SDK route did (measured), so the subscriptions are
 * removed here first, through an SNS client in the Cloud Control client's
 * region (the region the recorded-region pre-flight vetted).
 *
 * Every other type, and a topic declaring an archive policy (which
 * `DeleteTopic` refuses), returns before any call. Returns a wrapper for the
 * delete that follows: once a subscription was removed, its failure is marked
 * `markDeleteStarted`, so a replacement never re-adopts the stripped topic as
 * intact. A sweep failure that is not cdkd's own refusal is reported by its
 * class, like the SDK route's (go-to-k/cdkd#2319), and `markNotGone`.
 */
export async function unsubscribeBeforeCcTopicDelete(
  this: CloudControlProvider,
  resourceType: string,
  logicalId: string,
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  context: DeleteContext | undefined
): Promise<<T>(deleted: Promise<T>) => Promise<T>> {
  const untouched = <T>(deleted: Promise<T>): Promise<T> => deleted;
  if (resourceType !== 'AWS::SNS::Topic' || declaresArchivePolicy(properties)) return untouched;
  const mask = maskerOrIdentity(context?.maskSecrets);
  const strict = sweepIsStrict(context);
  let ccRegion: string | undefined;
  try {
    ccRegion = canonicalizeRegion((await this.cloudControlClient.config.region())?.trim());
  } catch {
    ccRegion = undefined;
  }
  if (ccRegion === undefined || ccRegion === '') {
    const text = safeMsg`cdkd could not resolve the Cloud Control client's region to unsubscribe the subscriptions of SNS topic ${logicalId} first, and DeleteTopic leaves them live.`;
    if (strict) {
      throw markNonRetryable(
        markNotGone(
          new ProvisioningError(
            mask(
              `Failed to delete SNS topic ${logicalId}: ${text} Re-run with --region set to the stack's region.`
            ),
            resourceType,
            logicalId,
            physicalId
          )
        )
      );
    }
    this.logger.warn(mask(text));
    return untouched;
  }
  const ambient = getAwsClients().sns;
  let client = ambient;
  try {
    if (canonicalizeRegion((await ambient.config.region())?.trim()) !== ccRegion) {
      client = new SNSClient({ ...ambientClientDefaults(), region: ccRegion });
    }
  } catch {
    client = new SNSClient({ ...ambientClientDefaults(), region: ccRegion });
  }
  let unsubscribed: number;
  try {
    unsubscribed = await unsubscribeTopicSubscriptions({
      client,
      topicArn: physicalId,
      logicalId,
      resourceType,
      warn: (message) => this.logger.warn(message),
      mask,
      strict,
    });
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const thrown = markNotGone(
      new ProvisioningError(
        mask(
          `Failed to delete SNS topic ${logicalId}: unsubscribing its subscriptions first failed ` +
            `(${describeAwsFailure(error).summary})`
        ),
        resourceType,
        logicalId,
        physicalId,
        error instanceof Error ? error : undefined
      )
    );
    // A sweep that removed a subscription marked `error`: the cause carries it.
    throw thrown;
  } finally {
    if (client !== ambient) client.destroy();
  }
  if (unsubscribed === 0) return untouched;
  return <T>(deleted: Promise<T>): Promise<T> =>
    deleted.catch((error: unknown) => {
      throw markDeleteStarted(error);
    });
}
