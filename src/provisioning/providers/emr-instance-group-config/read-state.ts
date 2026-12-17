import type { EMRInstanceGroupConfigProvider } from '../emr-instance-group-config-provider.js';
import { toSdkInstanceGroupAutoScalingPolicy } from '../../emr-configuration.js';
import {
  InvalidRequestException,
  ListInstanceGroupsCommand,
  type InstanceGroup,
} from '@aws-sdk/client-emr';
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../../../types/resource.js';
import {
  autoScalingPolicyOf,
  configurationsOf,
  ebsConfigurationOf,
} from '../emr-cluster/readback.js';

/** EMR's cluster id form (`j-…`), as `RunJobFlow` mints it. */
const CLUSTER_ID = /^j-[A-Z0-9]+$/;

/** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
export const getGroupReadbackKeys = (): readonly string[] => [
  'AutoScalingPolicy',
  'BidPrice',
  'Configurations',
  'CustomAmiId',
  'EbsConfiguration',
  'InstanceCount',
  'InstanceRole',
  'InstanceType',
  'JobFlowId',
  'Market',
  'Name',
];

/**
 * Read an `AWS::EMR::InstanceGroupConfig` back for `cdkd drift` and the
 * deploy-time baseline (go-to-k/cdkd#6769). The physical id is the bare group
 * id (`ig-…`), and EMR reads a group only through its cluster, so the record's
 * `JobFlowId` addresses it: `ListInstanceGroups` (paginated) on that cluster,
 * and the group whose `Id` is the physical id.
 *
 * `RESOURCE_NOT_FOUND` when the cluster lists no such group, or lists it
 * `TERMINATED` or `ENDED` (a group ends only with its cluster, and EMR keeps
 * listing it in that state). An
 * `InvalidRequestException` is `undefined` (drift unknown), as for
 * `AWS::EMR::Cluster`'s own read: EMR answers it for more than an unknown
 * cluster id, so it is no evidence the group is gone. Any other failure
 * throws. A record with no cluster id of EMR's form is `undefined`, with no
 * call.
 *
 * Every property the provider handles is returned in CFn shape: `InstanceRole`
 * from `InstanceGroupType`, `InstanceCount` from the REQUESTED count (a
 * mid-resize read is not drift), `Configurations` with `Properties` re-keyed
 * to `ConfigurationProperties`, the per-volume `EbsBlockDevices` folded back
 * into `EbsConfiguration.EbsBlockDeviceConfigs` (consecutive equal
 * `VolumeSpecification`s counted as `VolumesPerInstance`), and
 * `AutoScalingPolicy` as its `Constraints` and `Rules` (the read-only `Status`
 * dropped; absent when none is attached).
 */
export async function readCurrentState(
  this: EMRInstanceGroupConfigProvider,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown> | undefined
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::EMR::InstanceGroupConfig') return undefined;
  const clusterId = properties?.['JobFlowId'];
  if (typeof clusterId !== 'string' || !CLUSTER_ID.test(clusterId)) return undefined;

  let group: InstanceGroup | undefined;
  try {
    let marker: string | undefined;
    do {
      const resp = await this.getClient().send(
        new ListInstanceGroupsCommand({ ClusterId: clusterId, ...(marker && { Marker: marker }) })
      );
      group = (resp.InstanceGroups ?? []).find((g) => g.Id === physicalId);
      marker = group === undefined ? resp.Marker : undefined;
    } while (marker);
  } catch (error) {
    if (error instanceof InvalidRequestException) return undefined;
    throw error;
  }
  const state = group?.Status?.State;
  if (group === undefined || state === 'TERMINATED' || state === 'ENDED') return RESOURCE_NOT_FOUND;

  const out: Record<string, unknown> = { JobFlowId: clusterId };
  if (group.InstanceGroupType !== undefined) out['InstanceRole'] = group.InstanceGroupType;
  if (group.InstanceType !== undefined) out['InstanceType'] = group.InstanceType;
  if (group.RequestedInstanceCount !== undefined) {
    out['InstanceCount'] = group.RequestedInstanceCount;
  }
  if (group.Name !== undefined) out['Name'] = group.Name;
  if (group.Market !== undefined) out['Market'] = group.Market;
  if (group.BidPrice !== undefined) out['BidPrice'] = group.BidPrice;
  if (group.CustomAmiId !== undefined) out['CustomAmiId'] = group.CustomAmiId;
  const configurations = configurationsOf(group.Configurations);
  if (configurations !== undefined) out['Configurations'] = configurations;
  const ebs = ebsConfigurationOf(group.EbsBlockDevices, group.EbsOptimized);
  if (ebs !== undefined) out['EbsConfiguration'] = ebs;
  const policy = autoScalingPolicyOf(group.AutoScalingPolicy);
  if (policy !== undefined) out['AutoScalingPolicy'] = policy;
  return out;
}

/**
 * go-to-k/cdkd#7912: a declared rule `Action.Market` compared as sent (dropped,
 * `toSdkInstanceGroupAutoScalingPolicy`): EMR stores none on an instance group,
 * so a record whose drift baseline is its declared properties would otherwise
 * report it removed. Idempotent; any other bag is returned by identity.
 */
export function canonicalizeGroupDriftProperties(
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::EMR::InstanceGroupConfig') return properties;
  const policy = properties['AutoScalingPolicy'];
  const asSent = toSdkInstanceGroupAutoScalingPolicy(policy);
  return asSent === policy ? properties : { ...properties, AutoScalingPolicy: asSent };
}
