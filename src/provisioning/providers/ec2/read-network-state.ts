import {
  DescribeInternetGatewaysCommand,
  DescribeNatGatewaysCommand,
  DescribeNetworkAclsCommand,
  DescribeRouteTablesCommand,
  type NatGatewayAddress,
  type Tag,
} from '@aws-sdk/client-ec2';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import type { ResourceNotFound } from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { inDeclaredOrder } from '../../declared-order.js';
import { readNatZoneAddresses, readbackNatZoneAddresses } from './nat-support.js';
import { ownWriteTagCapture, type OwnWriteTagNote } from '../../own-write-tags.js';
import type { EC2Provider } from '../ec2-provider.js';

/** Omit Tags when AWS has only `aws:` ones, so an untagged resource is not compared against `[]`. */
export function readbackEc2Tags(
  awsTags: readonly Tag[] | undefined,
  properties: Record<string, unknown> | undefined,
  ownWrite: OwnWriteTagNote | undefined
): unknown[] | undefined {
  return ownWriteTagCapture(normalizeAwsTagsToCfn(awsTags), properties?.['Tags'], ownWrite);
}

export async function readInternetGatewayCurrentState(
  this: EC2Provider,
  physicalId: string,
  properties?: Record<string, unknown>,
  ownWrite?: OwnWriteTagNote
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const resp = await this.ec2Client.send(
    new DescribeInternetGatewaysCommand({ InternetGatewayIds: [physicalId] })
  );
  const igw = resp.InternetGateways?.[0];
  if (!igw) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  const tags = readbackEc2Tags(igw.Tags, properties, ownWrite);
  if (tags !== undefined) result['Tags'] = tags;
  return result;
}

export async function readNatGatewayCurrentState(
  this: EC2Provider,
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  ownWrite?: OwnWriteTagNote
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const resp = await this.ec2Client.send(
    new DescribeNatGatewaysCommand({ NatGatewayIds: [physicalId] })
  );
  const gw = resp.NatGateways?.find((g) => g.State !== 'deleted' && g.State !== 'deleting');
  if (!gw) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (gw.SubnetId !== undefined) result['SubnetId'] = gw.SubnetId;
  if (gw.ConnectivityType !== undefined) result['ConnectivityType'] = gw.ConnectivityType;

  // Regional addresses move between zones: report these only if declared, or --revert sends
  // create-only keys.
  const regional = gw.AvailabilityMode === 'regional';
  const primary =
    gw.NatGatewayAddresses?.find((a) => a.IsPrimary === true) ?? gw.NatGatewayAddresses?.[0];
  if (primary?.AllocationId !== undefined && (!regional || properties?.['AllocationId'] != null)) {
    result['AllocationId'] = primary.AllocationId;
  }
  if (primary?.PrivateIp !== undefined && (!regional || properties?.['PrivateIpAddress'] != null)) {
    result['PrivateIpAddress'] = primary.PrivateIp;
  }
  if (!regional) {
    Object.assign(result, natSecondaryAddresses(gw.NatGatewayAddresses ?? [], primary, properties));
  }

  if (gw.AvailabilityMode !== undefined) result['AvailabilityMode'] = gw.AvailabilityMode;
  if (gw.VpcId !== undefined) result['VpcId'] = gw.VpcId;
  if (gw.AvailabilityMode === 'regional' && gw.AutoProvisionZones === 'disabled') {
    const recorded = readNatZoneAddresses(properties?.['AvailabilityZoneAddresses']);
    result['AvailabilityZoneAddresses'] = readbackNatZoneAddresses(
      gw.NatGatewayAddresses ?? [],
      recorded.kind === 'usable' ? recorded.entries : []
    );
  }

  const tags = readbackEc2Tags(gw.Tags, properties, ownWrite);
  if (tags !== undefined) result['Tags'] = tags;
  return result;
}

const LEAVING_ADDRESS_STATUSES: ReadonlySet<string> = new Set([
  'unassigning',
  'disassociating',
  'failed',
]);

/**
 * Read only declared keys (they exclude each other; AWS picks some addresses), emitting `[]` / `0`
 * so removal is drift.
 */
function natSecondaryAddresses(
  addresses: readonly NatGatewayAddress[],
  primary: NatGatewayAddress | undefined,
  properties: Record<string, unknown> | undefined
): Record<string, unknown> {
  const secondary = addresses.filter(
    (a) => a !== primary && !LEAVING_ADDRESS_STATUSES.has(a.Status ?? '')
  );
  const declared = (key: string): readonly unknown[] | undefined => {
    const value = properties?.[key];
    return Array.isArray(value) ? value : undefined;
  };
  const out: Record<string, unknown> = {};
  if (properties?.['SecondaryAllocationIds'] != null) {
    out['SecondaryAllocationIds'] = inDeclaredOrder(
      secondary.flatMap((a) => (a.AllocationId !== undefined ? [a.AllocationId] : [])),
      (id) => id,
      declared('SecondaryAllocationIds')
    );
  }
  if (properties?.['SecondaryPrivateIpAddresses'] != null) {
    out['SecondaryPrivateIpAddresses'] = inDeclaredOrder(
      secondary.flatMap((a) => (a.PrivateIp !== undefined ? [a.PrivateIp] : [])),
      (ip) => ip,
      declared('SecondaryPrivateIpAddresses')
    );
  }
  if (properties?.['SecondaryPrivateIpAddressCount'] != null) {
    out['SecondaryPrivateIpAddressCount'] = secondary.filter(
      (a) => a.PrivateIp !== undefined
    ).length;
  }
  return out;
}

export async function readRouteTableCurrentState(
  this: EC2Provider,
  physicalId: string,
  properties?: Record<string, unknown>,
  ownWrite?: OwnWriteTagNote
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const resp = await this.ec2Client.send(
    new DescribeRouteTablesCommand({ RouteTableIds: [physicalId] })
  );
  const rt = resp.RouteTables?.[0];
  if (!rt) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (rt.VpcId !== undefined) result['VpcId'] = rt.VpcId;
  const tags = readbackEc2Tags(rt.Tags, properties, ownWrite);
  if (tags !== undefined) result['Tags'] = tags;
  return result;
}

export async function readNetworkAclCurrentState(
  this: EC2Provider,
  physicalId: string,
  properties?: Record<string, unknown>,
  ownWrite?: OwnWriteTagNote
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const resp = await this.ec2Client.send(
    new DescribeNetworkAclsCommand({ NetworkAclIds: [physicalId] })
  );
  const acl = resp.NetworkAcls?.[0];
  if (!acl) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (acl.VpcId !== undefined) result['VpcId'] = acl.VpcId;
  const tags = readbackEc2Tags(acl.Tags, properties, ownWrite);
  if (tags !== undefined) result['Tags'] = tags;
  return result;
}

export const readNetworkStateMethods = {
  readInternetGatewayCurrentState,
  readNatGatewayCurrentState,
  readRouteTableCurrentState,
  readNetworkAclCurrentState,
};
