import type { EMRInstanceFleetConfigProvider } from '../emr-instance-fleet-config-provider.js';
import {
  InvalidRequestException,
  ListInstanceFleetsCommand,
  type InstanceFleet,
} from '@aws-sdk/client-emr';
import {
  RESOURCE_NOT_FOUND,
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
} from '../../../types/resource.js';
import { fleetSubSpecsOf } from '../emr-cluster/readback.js';

const CLUSTER_ID = /^j-[A-Z0-9]+$/;

/** `InvalidRequestException` is drift-unknown, not gone: EMR uses it for more than an unknown id. */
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

export async function importImpl(
  this: EMRInstanceFleetConfigProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const id = input.knownPhysicalId;
  if (!id) return null;
  const live = await this.readCurrentState(
    id,
    input.logicalId,
    input.resourceType,
    input.properties
  );
  if (live === undefined || live === RESOURCE_NOT_FOUND) return null;
  return { physicalId: id, attributes: { Id: id, InstanceFleetId: id } };
}
