import { coerceCfnBoolean } from '../../config-shape.js';
import type { CloudTrailProvider } from '../cloudtrail-provider.js';
import {
  DeleteTrailCommand,
  StopLoggingCommand,
  TrailNotFoundException,
} from '@aws-sdk/client-cloudtrail';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { isRefusedByName, markDeleteStarted } from '../../delete-started.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { markNotGone } from '../../not-gone.js';

export async function deleteImpl(
  this: CloudTrailProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting CloudTrail Trail ${logicalId}: ${physicalId}`);
  // Once StopLogging may have landed, a refused DeleteTrail does not leave the trail intact,
  // unless its record already says it is not logging.
  const recordedIsLogging = properties?.['IsLogging'];
  const recordedStopped = coerceCfnBoolean(recordedIsLogging) === false;
  let stripped = false;

  try {
    try {
      stripped = !recordedStopped;
      await this.getClient().send(new StopLoggingCommand({ Name: physicalId }));
    } catch (stopError) {
      if (isRefusedByName(stopError)) stripped = false;
    }

    await this.getClient().send(new DeleteTrailCommand({ Name: physicalId }));
    this.logger.debug(`Successfully deleted CloudTrail Trail ${logicalId}`);
  } catch (error) {
    if (error instanceof TrailNotFoundException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`CloudTrail Trail ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const failure = this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete CloudTrail Trail ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Only the typed TrailNotFoundException means gone; a `NotFound` in another failure's message
    // must not read as deleted.
    const notGone =
      error instanceof Error && error.name.includes('NotFound') ? markNotGone(failure) : failure;
    throw stripped ? markDeleteStarted(notGone) : notGone;
  }
}
