import type { EMRInstanceGroupConfigProvider } from '../emr-instance-group-config-provider.js';
import { toSdkInstanceGroupAutoScalingPolicy } from '../../emr-configuration.js';
import {
  InvalidRequestException,
  ListInstanceGroupsCommand,
  type InstanceGroup,
} from '@aws-sdk/client-emr';
import {
  RESOURCE_NOT_FOUND,
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
} from '../../../types/resource.js';
import {
  autoScalingPolicyOf,
  configurationsOf,
  ebsConfigurationOf,
} from '../emr-cluster/readback.js';

const CLUSTER_ID = /^j-[A-Z0-9]+$/;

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
 * InvalidRequestException means more than an unknown cluster, so report drift unknown, not gone.
 * InstanceCount is the REQUESTED count.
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

export async function importImpl(
  this: EMRInstanceGroupConfigProvider,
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
  return { physicalId: id, attributes: { Id: id, InstanceGroupId: id } };
}

/**
 * EMR stores no Action.Market on instance groups; must stay idempotent and return other bags by
 * identity.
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
