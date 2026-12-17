import type { EMRInstanceFleetConfigProvider } from '../emr-instance-fleet-config-provider.js';
import {
  InvalidRequestException,
  ListInstanceFleetsCommand,
  type InstanceFleet,
} from '@aws-sdk/client-emr';
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../../../types/resource.js';
import { fleetSubSpecsOf } from '../emr-cluster/readback.js';

/** EMR's cluster id form (`j-…`), as `RunJobFlow` mints it. */
const CLUSTER_ID = /^j-[A-Z0-9]+$/;

/**
 * Read an `AWS::EMR::InstanceFleetConfig` back for `cdkd drift` and the
 * deploy-time baseline (go-to-k/cdkd#6769). The physical id is the bare fleet
 * id (`if-…`), and EMR reads a fleet only through its cluster, so the
 * record's `ClusterId` addresses it: `ListInstanceFleets` (paginated) on that
 * cluster, and the fleet whose `Id` is the physical id.
 *
 * `RESOURCE_NOT_FOUND` when the cluster lists no such fleet, or lists it
 * `TERMINATED` (a fleet ends only with its cluster). An
 * `InvalidRequestException` is `undefined` (drift unknown), as for
 * `AWS::EMR::Cluster`'s own read: EMR answers it for more than an unknown
 * cluster id, so it is no evidence the fleet is gone. Any other failure
 * throws. A record with no cluster id of EMR's form is `undefined`, with no
 * call.
 *
 * Every property the provider handles is returned in CFn shape:
 * `InstanceTypeConfigs` from `InstanceTypeSpecifications`, in the record's
 * order by `InstanceType` (extras after), each `Configurations` entry's
 * `Properties` re-keyed to `ConfigurationProperties`, and the per-volume
 * `EbsBlockDevices` folded back into `EbsConfiguration.EbsBlockDeviceConfigs`
 * (consecutive equal `VolumeSpecification`s counted as `VolumesPerInstance`).
 * `LaunchSpecifications` / `ResizeSpecifications` share the CFn member names
 * and are returned as read.
 */
export async function readCurrentState(
  this: EMRInstanceFleetConfigProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  properties: Record<string, unknown> | undefined
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::EMR::InstanceFleetConfig') return undefined;
  const clusterId = properties?.['ClusterId'];
  if (typeof clusterId !== 'string' || !CLUSTER_ID.test(clusterId)) return undefined;

  let fleet: InstanceFleet | undefined;
  try {
    let marker: string | undefined;
    do {
      const resp = await this.getClient().send(
        new ListInstanceFleetsCommand({ ClusterId: clusterId, ...(marker && { Marker: marker }) })
      );
      fleet = (resp.InstanceFleets ?? []).find((f) => f.Id === physicalId);
      marker = fleet === undefined ? resp.Marker : undefined;
    } while (marker);
  } catch (error) {
    if (error instanceof InvalidRequestException) return undefined;
    throw error;
  }
  if (fleet === undefined || fleet.Status?.State === 'TERMINATED') return RESOURCE_NOT_FOUND;

  const out: Record<string, unknown> = { ClusterId: clusterId };
  if (fleet.InstanceFleetType !== undefined) out['InstanceFleetType'] = fleet.InstanceFleetType;
  if (fleet.Name !== undefined) out['Name'] = fleet.Name;
  if (fleet.TargetOnDemandCapacity !== undefined) {
    out['TargetOnDemandCapacity'] = fleet.TargetOnDemandCapacity;
  }
  if (fleet.TargetSpotCapacity !== undefined) out['TargetSpotCapacity'] = fleet.TargetSpotCapacity;
  const sub = fleetSubSpecsOf(fleet, properties);
  if (sub['InstanceTypeConfigs'] !== undefined)
    out['InstanceTypeConfigs'] = sub['InstanceTypeConfigs'];
  if (sub['LaunchSpecifications'] !== undefined) {
    out['LaunchSpecifications'] = sub['LaunchSpecifications'];
  }
  if (sub['ResizeSpecifications'] !== undefined) {
    out['ResizeSpecifications'] = sub['ResizeSpecifications'];
  }
  return out;
}
