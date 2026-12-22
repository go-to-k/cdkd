import type { KinesisStreamProvider } from '../kinesis-provider.js';
import { halfTimeoutWaitCapMs } from '../../resource-timeout-registry.js';
import { DeleteStreamCommand, ResourceNotFoundException } from '@aws-sdk/client-kinesis';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNotGone } from '../../not-gone.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { waitForGoneAfterDelete } from '../../delete-gone-wait.js';
import { KINESIS_DELETE_POLL_INTERVAL_MS, KINESIS_DELETE_MAX_WAIT_MS } from './shared.js';

export async function deleteImpl(
  this: KinesisStreamProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting Kinesis stream ${logicalId}: ${physicalId}`);

  try {
    await this.getClient().send(
      new DeleteStreamCommand({
        StreamName: physicalId,
        EnforceConsumerDeletion: true,
      })
    );
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      if (context?.failedCreateOrphan === true) {
        this.logger.info(
          safeMsg`  Kinesis stream ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
        );
      } else {
        this.logger.debug(`Kinesis stream ${physicalId} does not exist, skipping deletion`);
      }
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete Kinesis stream ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Delete classifiers read `NotFoundException` in a message as already deleted; only the typed
    // not-found means gone.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }

  // A DELETING stream still holds its name, so delete must wait until it is gone.
  await waitForGoneAfterDelete({
    what: `Kinesis stream ${physicalId}`,
    resourceType,
    describe: () => this.readStreamStatusForDelete(physicalId),
    logger: this.logger,
    pollIntervalMs: KINESIS_DELETE_POLL_INTERVAL_MS,
    maxWaitMs: halfTimeoutWaitCapMs(resourceType, KINESIS_DELETE_MAX_WAIT_MS),
  });
  this.logger.debug(`Successfully deleted Kinesis stream ${logicalId}`);
}
