import type { FirehoseProvider } from '../firehose-provider.js';
import { halfTimeoutWaitCapMs } from '../../resource-timeout-registry.js';
import {
  DeleteDeliveryStreamCommand,
  DescribeDeliveryStreamCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-firehose';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { markNotGone } from '../../not-gone.js';
import { CdkdError, ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { waitForGoneAfterDelete } from '../../delete-gone-wait.js';
import { FIREHOSE_DELETE_POLL_INTERVAL_MS, FIREHOSE_DELETE_MAX_WAIT_MS } from './shared.js';

export async function deleteImpl(
  this: FirehoseProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting Firehose delivery stream ${logicalId}: ${physicalId}`);

  try {
    await this.sendWhenSettled(
      logicalId,
      physicalId,
      resourceType,
      maskerOrIdentity(context?.maskSecrets),
      async () => {
        await this.getClient().send(
          new DeleteDeliveryStreamCommand({
            DeliveryStreamName: physicalId,
          })
        );
      }
    );
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`Firehose delivery stream ${physicalId} does not exist, skipping deletion`);
      return;
    }
    if (error instanceof CdkdError) throw error;
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete Firehose delivery stream ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Delete classifiers read `NotFoundException` in a message as already deleted; only the typed
    // not-found above is.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }

  // A DELETING stream still holds its name, so wait until gone; kept outside the try so the wait's
  // error is not re-wrapped.
  await waitForGoneAfterDelete({
    what: `Firehose delivery stream ${physicalId}`,
    resourceType,
    describe: () => this.readDeliveryStreamStatusForDelete(physicalId),
    // DELETING_FAILED must throw: returning would drop the state record of a live stream.
    failedStatus: (status) =>
      status === 'DELETING_FAILED'
        ? new ProvisioningError(
            `Firehose delivery stream ${logicalId} entered DELETING_FAILED after the delete ` +
              `was accepted, so AWS will not finish it on its own (commonly a customer-managed ` +
              `KMS key the stream can no longer use). Fix the key and re-run, or delete the ` +
              `stream outside cdkd with AllowForceDelete (cdkd never sends it); the state ` +
              `record is kept.`,
            resourceType,
            logicalId,
            physicalId
          )
        : undefined,
    logger: this.logger,
    pollIntervalMs: FIREHOSE_DELETE_POLL_INTERVAL_MS,
    maxWaitMs: halfTimeoutWaitCapMs(resourceType, FIREHOSE_DELETE_MAX_WAIT_MS),
  });
  this.logger.debug(`Successfully deleted Firehose delivery stream ${logicalId}`);
}

export async function readDeliveryStreamStatusForDelete(
  this: FirehoseProvider,
  streamName: string
): Promise<string | undefined> {
  try {
    const response = await this.getClient().send(
      new DescribeDeliveryStreamCommand({ DeliveryStreamName: streamName })
    );
    return response.DeliveryStreamDescription?.DeliveryStreamStatus ?? 'UNKNOWN';
  } catch (error) {
    if (error instanceof ResourceNotFoundException) return undefined;
    throw error;
  }
}
