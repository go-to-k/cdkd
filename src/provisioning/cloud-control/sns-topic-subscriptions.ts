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

type WithCcClient = Pick<CloudControlProvider, 'cloudControlClient'>;

async function ccRegionOf(cc: WithCcClient): Promise<string | undefined> {
  try {
    const region = canonicalizeRegion((await cc.cloudControlClient.config.region())?.trim());
    return region === '' ? undefined : region;
  } catch {
    return undefined;
  }
}

async function withSnsClientIn<T>(
  region: string | undefined,
  use: (client: SNSClient) => Promise<T>
): Promise<T> {
  const ambient = getAwsClients().sns;
  let sameRegion = region === undefined;
  try {
    sameRegion ||= canonicalizeRegion((await ambient.config.region())?.trim()) === region;
  } catch {
    // A client whose region cannot be read is not used.
  }
  if (sameRegion || region === undefined) return use(ambient);
  const client = new SNSClient({ ...ambientClientDefaults(), region });
  try {
    return await use(client);
  } finally {
    client.destroy();
  }
}

/** The SNS client of the Cloud Control client's region. */
export async function withSnsClientInCcRegion<T>(
  cc: WithCcClient,
  use: (client: SNSClient) => Promise<T>
): Promise<T> {
  return withSnsClientIn(await ccRegionOf(cc), use);
}

/**
 * The CC handler only calls DeleteTopic, which leaves subscriptions live. DeleteTopic refuses a
 * topic with an archive policy, so skip those.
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
  const ccRegion = await ccRegionOf(this);
  if (ccRegion === undefined) {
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
  let unsubscribed: number;
  try {
    unsubscribed = await withSnsClientIn(ccRegion, (client) =>
      unsubscribeTopicSubscriptions({
        client,
        topicArn: physicalId,
        logicalId,
        resourceType,
        warn: (message) => this.logger.warn(message),
        mask,
        strict,
      })
    );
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
    throw thrown;
  }
  if (unsubscribed === 0) return untouched;
  return <T>(deleted: Promise<T>): Promise<T> =>
    deleted.catch((error: unknown) => {
      throw markDeleteStarted(error);
    });
}
