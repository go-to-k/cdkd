import type { EMRInstanceFleetConfigProvider } from '../emr-instance-fleet-config-provider.js';
import { ModifyInstanceFleetCommand, InvalidRequestException } from '@aws-sdk/client-emr';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { safeMsg } from '../../../utils/display-safe.js';

export async function deleteImpl(
  this: EMRInstanceFleetConfigProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  // EMR has no delete-fleet API: scale a TASK fleet to 0 best-effort, and never block the destroy.
  const fleetType = properties?.['InstanceFleetType'] as string | undefined;
  const clusterId = properties?.['ClusterId'] as string | undefined;

  if (fleetType === 'TASK' && clusterId && isRedactedRecordedValue(clusterId)) {
    this.logger.warn(
      safeMsg`EMR instance fleet ${logicalId}: ClusterId is redacted in state, so the ` +
        `best-effort scale-to-0 was not attempted — its instances are released when the ` +
        `parent cluster terminates`
    );
  } else if (fleetType === 'TASK' && clusterId) {
    try {
      await this.getClient().send(
        new ModifyInstanceFleetCommand({
          ClusterId: clusterId,
          InstanceFleet: {
            InstanceFleetId: physicalId,
            TargetOnDemandCapacity: 0,
            TargetSpotCapacity: 0,
          },
        })
      );
      this.logger.debug(
        `Scaled EMR TASK instance fleet ${physicalId} to 0 to release its instances (no standalone delete API exists)`
      );
    } catch (error) {
      if (error instanceof InvalidRequestException) {
        const clientRegion = await this.getClient().config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(
          `EMR instance fleet ${physicalId} scale-to-0 skipped (cluster/fleet gone): ${error.message}`
        );
      } else {
        const head = `Best-effort scale-to-0 of EMR instance fleet ${physicalId} failed: `;
        this.logger.warn(
          maskerOrIdentity(context?.maskSecrets)(
            `${head}${this.cleanupFailureText(head, error, context?.maskSecrets)} — its instances are released when the parent cluster terminates`
          )
        );
      }
    }
    return;
  }

  this.logger.debug(
    `EMR instance fleet ${physicalId} (type ${fleetType ?? 'unknown'}) has no standalone delete API; ` +
      `its instances are released when the parent cluster terminates. Removing cdkd state only.`
  );
}
