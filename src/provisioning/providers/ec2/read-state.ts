import { withoutUndecidedSiblingSgRules } from '../../sibling-owned-members/redacted-siblings.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import {
  DescribeVpcAttributeCommand,
  DescribeVpcsCommand,
  DescribeInternetGatewaysCommand,
  DescribeRouteTablesCommand,
  DescribeVpnGatewaysCommand,
  DescribeAddressesCommand,
  DescribeSubnetsCommand,
  DescribeSecurityGroupsCommand,
  DescribeSecurityGroupRulesCommand,
  DescribeNetworkAclsCommand,
  type SecurityGroup,
  type SecurityGroupRule,
} from '@aws-sdk/client-ec2';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import type { ResourceNotFound, ReadCurrentStateContext } from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { VPC_ENCRYPTION_CONTROL_EXCLUSIONS, isEc2NotFoundCode } from './common.js';
import { readbackEc2Tags } from './read-network-state.js';
import {
  ownWriteTagCapture,
  ownWriteTagNoteOf,
  type OwnWriteTagNote,
} from '../../own-write-tags.js';
import { findResourceRoute } from './cidr-spelling.js';
import {
  type CfnSgRule,
  cfnIngressPortValue,
  descriptionKey,
  flattenIpPermissions,
  reconcileSgRules,
  recordedSgRuleId,
  securityGroupRuleMatchesCfnIngress,
  withRecordedCidrSpelling,
  sgProtocolKey,
  sgRuleKey,
  sharedIngressRuleDescriptions,
} from './sg-support.js';
import { SUBNET_PRIVATE_DNS_MEMBERS, cidrPrefixLength } from './subnet-support.js';
import {
  siblingOwnedSgRuleIdentities,
  withoutSiblingOwnedSgRules,
} from '../../sg-sibling-rules.js';
import type { EC2Provider } from '../ec2-provider.js';
import {
  type SiblingIdOwnership,
  readSgIngressById,
  siblingIdOwnedSgRules,
} from './sg-rule-by-id.js';
import { OWN_WRITE_REREAD_DELAYS_MS, warnUnsettledMember } from '../../settle-after-own-write.js';
import { type OwnWriteMember, settleOwnWriteMembers } from '../../settle-own-write-members.js';
import { sgRuleListMember } from '../../sg-own-write-rules.js';
import type { OwnWriteRemovals } from '../../own-write-removals.js';

export async function readVpcCurrentState(
  this: EC2Provider,
  physicalId: string,
  properties?: Record<string, unknown>,
  ownWrite?: OwnWriteTagNote
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const resp = await this.ec2Client.send(new DescribeVpcsCommand({ VpcIds: [physicalId] }));
  const vpc = resp.Vpcs?.[0];
  if (!vpc) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (vpc.CidrBlock !== undefined) {
    result['CidrBlock'] = vpc.CidrBlock;
    const prefix = /\/(\d+)$/.exec(vpc.CidrBlock)?.[1];
    if (prefix !== undefined && properties?.['Ipv4NetmaskLength'] !== undefined) {
      result['Ipv4NetmaskLength'] = Number(prefix);
    }
  }
  if (vpc.InstanceTenancy !== undefined) result['InstanceTenancy'] = vpc.InstanceTenancy;
  const control = vpc.EncryptionControl;
  if (control?.Mode !== undefined) {
    const out: Record<string, unknown> = { Mode: control.Mode };
    const exclusions = control.ResourceExclusions as
      | Record<string, { State?: string } | undefined>
      | undefined;
    for (const key of VPC_ENCRYPTION_CONTROL_EXCLUSIONS) {
      const state = exclusions?.[key.slice(0, -'Exclusion'.length)]?.State;
      if (state === 'enabled' || state === 'enabling') out[key] = 'enable';
      else if (state === 'disabled' || state === 'disabling') out[key] = 'disable';
    }
    result['VpcEncryptionControl'] = out;
  }
  const tags = readbackEc2Tags(vpc.Tags, properties, ownWrite);
  if (tags !== undefined) result['Tags'] = tags;

  try {
    const dnsHost = await this.ec2Client.send(
      new DescribeVpcAttributeCommand({ VpcId: physicalId, Attribute: 'enableDnsHostnames' })
    );
    if (dnsHost.EnableDnsHostnames?.Value !== undefined) {
      result['EnableDnsHostnames'] = dnsHost.EnableDnsHostnames.Value;
    }
  } catch (err) {
    if (!this.isNotFoundError(err)) throw err;
  }
  try {
    const dnsSupp = await this.ec2Client.send(
      new DescribeVpcAttributeCommand({ VpcId: physicalId, Attribute: 'enableDnsSupport' })
    );
    if (dnsSupp.EnableDnsSupport?.Value !== undefined) {
      result['EnableDnsSupport'] = dnsSupp.EnableDnsSupport.Value;
    }
  } catch (err) {
    if (!this.isNotFoundError(err)) throw err;
  }

  return result;
}

export async function readSubnetCurrentState(
  this: EC2Provider,
  physicalId: string,
  unsettledNames?: ReadonlySet<string>,
  properties?: Record<string, unknown>,
  ownWrite?: OwnWriteTagNote
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const resp = await this.ec2Client.send(new DescribeSubnetsCommand({ SubnetIds: [physicalId] }));
  const subnet = resp.Subnets?.[0];
  if (!subnet) return RESOURCE_NOT_FOUND;
  if (unsettledNames?.has('Ipv6CidrBlock') && this.subnetIpv6InTransition(subnet)) {
    throw new Error('Subnet IPv6 association is still in transition; retry after it has settled');
  }
  if (unsettledNames?.has('EnableDns64') && typeof subnet.EnableDns64 !== 'boolean') {
    throw new Error('DescribeSubnets did not return EnableDns64; retry the subnet read');
  }

  const result: Record<string, unknown> = {};
  if (subnet.VpcId !== undefined) result['VpcId'] = subnet.VpcId;
  if (subnet.CidrBlock !== undefined) result['CidrBlock'] = subnet.CidrBlock;
  if (subnet.AvailabilityZone !== undefined) {
    result['AvailabilityZone'] = subnet.AvailabilityZone;
  }
  if (subnet.AvailabilityZoneId !== undefined) {
    result['AvailabilityZoneId'] = subnet.AvailabilityZoneId;
  }
  if (subnet.MapPublicIpOnLaunch !== undefined) {
    result['MapPublicIpOnLaunch'] = subnet.MapPublicIpOnLaunch;
  }
  if (subnet.EnableDns64 !== undefined) result['EnableDns64'] = subnet.EnableDns64;
  const ipv6 = subnet.Ipv6CidrBlockAssociationSet?.find(
    (association) => association.Ipv6CidrBlockState?.State === 'associated'
  );
  if (ipv6?.Ipv6CidrBlock !== undefined) result['Ipv6CidrBlock'] = ipv6.Ipv6CidrBlock;
  const ipv4Netmask = cidrPrefixLength(subnet.CidrBlock);
  if (ipv4Netmask !== undefined && properties?.['Ipv4NetmaskLength'] !== undefined) {
    result['Ipv4NetmaskLength'] = ipv4Netmask;
  }
  const ipv6Netmask = cidrPrefixLength(ipv6?.Ipv6CidrBlock);
  if (ipv6Netmask !== undefined && properties?.['Ipv6NetmaskLength'] !== undefined) {
    result['Ipv6NetmaskLength'] = ipv6Netmask;
  }
  if (subnet.AssignIpv6AddressOnCreation !== undefined) {
    result['AssignIpv6AddressOnCreation'] = subnet.AssignIpv6AddressOnCreation;
  }
  if (subnet.Ipv6Native !== undefined) result['Ipv6Native'] = subnet.Ipv6Native;
  const dns = subnet.PrivateDnsNameOptionsOnLaunch;
  if (dns !== undefined) {
    const block: Record<string, unknown> = {};
    for (const { member } of SUBNET_PRIVATE_DNS_MEMBERS) {
      if (dns[member] !== undefined) block[member] = dns[member];
    }
    result['PrivateDnsNameOptionsOnLaunch'] = block;
  }
  const tags = readbackEc2Tags(subnet.Tags, properties, ownWrite);
  if (tags !== undefined) result['Tags'] = tags;

  return result;
}

/**
 * Emit InstanceId only if declared: else --revert could re-associate an address owned by an
 * EIPAssociation.
 */
export async function readEipCurrentState(
  this: EC2Provider,
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  ownWrite: OwnWriteTagNote | undefined
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const { allocationId, publicIp } = this.parseEipPhysicalId(physicalId);
  if (!allocationId && !publicIp) return undefined;
  const resp = await this.ec2Client.send(
    new DescribeAddressesCommand(
      allocationId ? { AllocationIds: [allocationId] } : { PublicIps: [publicIp!] }
    )
  );
  const addr = resp.Addresses?.find((a) =>
    allocationId ? a.AllocationId === allocationId : a.PublicIp === publicIp
  );
  if (!addr) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (addr.Domain !== undefined) result['Domain'] = addr.Domain;
  if (addr.InstanceId !== undefined && properties?.['InstanceId'] != null) {
    result['InstanceId'] = addr.InstanceId;
  }
  if (addr.NetworkBorderGroup !== undefined) {
    result['NetworkBorderGroup'] = addr.NetworkBorderGroup;
  }
  if (addr.PublicIpv4Pool !== undefined) result['PublicIpv4Pool'] = addr.PublicIpv4Pool;
  const tags = readbackEc2Tags(addr.Tags, properties, ownWrite);
  if (tags !== undefined) result['Tags'] = tags;
  return result;
}

export async function readSecurityGroupCurrentState(
  this: EC2Provider,
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined,
  held: { removed: OwnWriteRemovals | undefined } | undefined
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  // Use the caller's `held` notes, taken before its first await, so every re-read settles on the
  // same ones.
  const removed = held?.removed;
  const resp = await this.ec2Client.send(
    new DescribeSecurityGroupsCommand({ GroupIds: [physicalId] })
  );
  const sg = resp.SecurityGroups?.[0];
  if (!sg) return RESOURCE_NOT_FOUND;
  const idOwned = await siblingIdOwnedSgRules(this, physicalId, sg, properties, context);

  const result: Record<string, unknown> = {};
  if (sg.GroupName !== undefined) result['GroupName'] = sg.GroupName;
  if (sg.Description !== undefined) result['GroupDescription'] = sg.Description;
  if (sg.VpcId !== undefined) result['VpcId'] = sg.VpcId;
  if (sg.MaxRules !== undefined) result['MaxRules'] = sg.MaxRules;

  const tags = ownWriteTagCapture(
    normalizeAwsTagsToCfn(sg.Tags),
    properties?.['Tags'],
    context?.afterOwnWrite === true ? ownWriteTagNoteOf(removed, context) : undefined
  );
  if (tags !== undefined) result['Tags'] = tags;

  Object.assign(result, sgRuleLists(sg, physicalId, properties, context, idOwned));

  if (context?.afterOwnWrite === true && properties !== undefined) {
    const members: OwnWriteMember<unknown>[] = [];
    for (const [key, direction] of [
      ['SecurityGroupIngress', 'ingress'],
      ['SecurityGroupEgress', 'egress'],
    ] as const) {
      const listed = properties[key];
      const revoked = removed?.get(key);
      if (!Array.isArray(listed) && (revoked?.size ?? 0) === 0) continue;
      const declared: unknown[] = Array.isArray(listed) ? listed : [];
      members.push(
        sgRuleListMember(
          key,
          direction,
          declared,
          revoked,
          (rules) =>
            reconcileSgRules(
              rules as CfnSgRule[],
              declared as Array<Record<string, unknown>>,
              direction
            ),
          async () => {
            const reread = await this.ec2Client.send(
              new DescribeSecurityGroupsCommand({ GroupIds: [physicalId] })
            );
            const group = reread.SecurityGroups?.[0];
            return group
              ? { value: sgRuleLists(group, physicalId, properties, context, idOwned)[key] }
              : 'failed';
          }
        )
      );
    }
    await settleOwnWriteMembers(result, members, OWN_WRITE_REREAD_DELAYS_MS, (key) =>
      warnUnsettledMember(this.logger, physicalId, 'AWS::EC2::SecurityGroup', key)
    );
  }
  return result;
}

/**
 * Do not filter out AWS's default allow-all egress rule: its out-of-band revocation must read as
 * drift.
 */
function sgRuleLists(
  sg: SecurityGroup,
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined,
  idOwned: SiblingIdOwnership | undefined
): { SecurityGroupIngress: CfnSgRule[]; SecurityGroupEgress: CfnSgRule[] } {
  const owned = (direction: 'ingress' | 'egress'): Set<string> => {
    if (idOwned === undefined) {
      return siblingOwnedSgRuleIdentities(physicalId, direction, properties, context);
    }
    const out = siblingOwnedSgRuleIdentities(physicalId, direction, properties, context, (lid) =>
      idOwned.decided.has(lid)
    );
    for (const identity of idOwned.owned[direction]) out.add(identity);
    return out;
  };
  const stateIngress = Array.isArray(properties?.['SecurityGroupIngress'])
    ? (properties['SecurityGroupIngress'] as Array<Record<string, unknown>>)
    : undefined;
  const decidable = (
    key: 'SecurityGroupIngress' | 'SecurityGroupEgress',
    direction: 'ingress' | 'egress',
    listed: CfnSgRule[]
  ): CfnSgRule[] =>
    withoutUndecidedSiblingSgRules(
      key,
      withoutSiblingOwnedSgRules(listed, owned(direction), direction),
      physicalId,
      sg.GroupName,
      properties,
      context,
      idOwned?.decided ?? new Set()
    );
  const ingressRules = decidable(
    'SecurityGroupIngress',
    'ingress',
    flattenIpPermissions(sg.IpPermissions ?? [], 'ingress')
  );
  const stateEgress = Array.isArray(properties?.['SecurityGroupEgress'])
    ? (properties['SecurityGroupEgress'] as Array<Record<string, unknown>>)
    : undefined;
  const egressRules = decidable(
    'SecurityGroupEgress',
    'egress',
    flattenIpPermissions(sg.IpPermissionsEgress ?? [], 'egress')
  );
  return {
    SecurityGroupIngress: reconcileSgRules(ingressRules, stateIngress, 'ingress'),
    SecurityGroupEgress: reconcileSgRules(egressRules, stateEgress, 'egress'),
  };
}

export async function readVpcGatewayAttachmentCurrentState(
  this: EC2Provider,
  physicalId: string,
  properties: Record<string, unknown> | undefined
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const parts = physicalId.split('|');
  const [first, vpcId] = parts;
  if (parts.length !== 2 || !first || !vpcId) return undefined;
  const token = { IGW: 'igw', InternetGateway: 'igw', VGW: 'vgw', VPN: 'vgw' } as const;
  let gatewayId = first;
  if (Object.hasOwn(token, first)) {
    // Use only the recorded gateway id: a VPC filter could answer with another stack's gateway.
    const recorded = this.recordedGatewayIdOf(token[first as keyof typeof token], properties);
    if (recorded === undefined) return undefined;
    gatewayId = recorded;
  } else if (!first.startsWith('igw-') && !first.startsWith('vgw-')) {
    return undefined;
  }

  if (gatewayId.startsWith('vgw-')) {
    const resp = await this.ec2Client.send(
      new DescribeVpnGatewaysCommand({ VpnGatewayIds: [gatewayId] })
    );
    const vgw = resp.VpnGateways?.[0];
    if (!vgw || vgw.State === 'deleted') return RESOURCE_NOT_FOUND;
    const attached = vgw.VpcAttachments?.some(
      (a) => a.VpcId === vpcId && (a.State === 'attached' || a.State === 'attaching')
    );
    if (!attached) return RESOURCE_NOT_FOUND;
    return { VpnGatewayId: gatewayId, VpcId: vpcId };
  }

  const resp = await this.ec2Client.send(
    new DescribeInternetGatewaysCommand({ InternetGatewayIds: [gatewayId] })
  );
  const igw = resp.InternetGateways?.[0];
  if (!igw) return RESOURCE_NOT_FOUND;
  const attached = igw.Attachments?.some((a) => a.VpcId === vpcId);
  if (!attached) return RESOURCE_NOT_FOUND;

  return { InternetGatewayId: gatewayId, VpcId: vpcId };
}

export async function readRouteCurrentState(
  this: EC2Provider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const [rtbId, destination] = physicalId.split('|');
  if (!rtbId || !destination) return undefined;

  const resp = await this.ec2Client.send(
    new DescribeRouteTablesCommand({ RouteTableIds: [rtbId] })
  );
  const rtb = resp.RouteTables?.[0];
  if (!rtb) return RESOURCE_NOT_FOUND;
  const route = findResourceRoute(rtb.Routes, destination);
  if (!route) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = { RouteTableId: rtbId };
  if (route.DestinationCidrBlock !== undefined) {
    result['DestinationCidrBlock'] = route.DestinationCidrBlock;
  } else if (route.DestinationIpv6CidrBlock !== undefined) {
    result['DestinationIpv6CidrBlock'] = route.DestinationIpv6CidrBlock;
  } else if (route.DestinationPrefixListId !== undefined) {
    result['DestinationPrefixListId'] = route.DestinationPrefixListId;
  }
  if (route.GatewayId !== undefined) {
    // DescribeRouteTables reports a VpcEndpointId route as `GatewayId: vpce-...`.
    if (route.GatewayId.startsWith('vpce-')) {
      result['VpcEndpointId'] = route.GatewayId;
    } else {
      result['GatewayId'] = route.GatewayId;
    }
  }
  if (route.NatGatewayId !== undefined) result['NatGatewayId'] = route.NatGatewayId;
  if (route.InstanceId !== undefined) result['InstanceId'] = route.InstanceId;
  if (route.NetworkInterfaceId !== undefined) {
    result['NetworkInterfaceId'] = route.NetworkInterfaceId;
  }
  if (route.VpcPeeringConnectionId !== undefined) {
    result['VpcPeeringConnectionId'] = route.VpcPeeringConnectionId;
  }
  if (route.EgressOnlyInternetGatewayId !== undefined) {
    result['EgressOnlyInternetGatewayId'] = route.EgressOnlyInternetGatewayId;
  }
  if (route.TransitGatewayId !== undefined) {
    result['TransitGatewayId'] = route.TransitGatewayId;
  }
  if (route.LocalGatewayId !== undefined) {
    result['LocalGatewayId'] = route.LocalGatewayId;
  }
  if (route.CarrierGatewayId !== undefined) {
    result['CarrierGatewayId'] = route.CarrierGatewayId;
  }
  if (route.CoreNetworkArn !== undefined) {
    result['CoreNetworkArn'] = route.CoreNetworkArn;
  }
  if (route.OdbNetworkArn !== undefined) {
    result['OdbNetworkArn'] = route.OdbNetworkArn;
  }
  return result;
}

export async function readSubnetRouteTableAssociationCurrentState(
  this: EC2Provider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const resp = await this.ec2Client.send(
    new DescribeRouteTablesCommand({
      Filters: [{ Name: 'association.route-table-association-id', Values: [physicalId] }],
    })
  );
  for (const rtb of resp.RouteTables ?? []) {
    const assoc = rtb.Associations?.find((a) => a.RouteTableAssociationId === physicalId);
    if (assoc) {
      const result: Record<string, unknown> = {};
      if (assoc.SubnetId !== undefined) result['SubnetId'] = assoc.SubnetId;
      if (assoc.RouteTableId !== undefined) result['RouteTableId'] = assoc.RouteTableId;
      return result;
    }
  }
  return RESOURCE_NOT_FOUND;
}

export async function readSecurityGroupIngressCurrentState(
  this: EC2Provider,
  physicalId: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const parts = physicalId.split('|');
  if (parts.length < 4) return undefined;
  const groupId = parts[0]!;
  const protocol = parts[1]!;
  const fromPort = parts[2] === '-1' ? undefined : parseInt(parts[2]!, 10);
  const toPort = parts[3] === '-1' ? undefined : parseInt(parts[3]!, 10);

  if (properties && Object.keys(properties).length > 0) {
    const byId = await readSgIngressById(this, groupId, properties, context);
    if (byId === 'gone') return RESOURCE_NOT_FOUND;
    if (byId !== 'fallback') return { GroupId: groupId, ...byId };
  }

  const resp = await this.ec2Client.send(
    new DescribeSecurityGroupsCommand({ GroupIds: [groupId] })
  );
  const sg = resp.SecurityGroups?.[0];
  if (!sg) return RESOURCE_NOT_FOUND;

  // AWS reports protocol names where the physical id may hold the number: canonicalize both sides.
  const wantedProtocol = sgProtocolKey(protocol);
  // AWS reports ICMP `-1` ports explicitly, while the physical id decodes `-1` as undefined.
  const portBound = (port: number | undefined): number | undefined =>
    port === -1 ? undefined : port;
  const candidates = (sg.IpPermissions ?? []).filter(
    (p) =>
      sgProtocolKey(p.IpProtocol) === wantedProtocol &&
      portBound(p.FromPort) === fromPort &&
      portBound(p.ToPort) === toPort
  );
  if (candidates.length === 0) return RESOURCE_NOT_FOUND;

  const flat = flattenIpPermissions(candidates, 'ingress');

  if (properties && Object.keys(properties).length > 0) {
    // AWS reports the source group owner on every SG-to-SG rule; drop it from the match when the
    // record declares none.
    const live =
      properties['SourceSecurityGroupOwnerId'] == null
        ? flat.map(({ SourceSecurityGroupOwnerId: _owner, ...rest }) => rest)
        : flat;
    const stateKey = sgRuleKey(properties, 'ingress');
    const match = live.find((r) => sgRuleKey(r, 'ingress') === stateKey);
    if (match) {
      return { GroupId: groupId, ...withRecordedCidrSpelling(match, properties) };
    }
    const fallback = await this.readSgIngressByIdentity(groupId, flat, properties, context);
    return fallback === undefined ? undefined : { GroupId: groupId, ...fallback };
  }

  return { GroupId: groupId, ...flat[0]! };
}

/**
 * An identity-only match may be a stranger's rule that --revert would revoke: answer only with
 * ownership evidence.
 */
export async function readSgIngressByIdentity(
  this: EC2Provider,
  groupId: string,
  flat: CfnSgRule[],
  properties: Record<string, unknown>,
  context: ReadCurrentStateContext | undefined
): Promise<CfnSgRule | undefined> {
  if (context?.afterOwnWrite === true) return undefined;
  const recordedId = recordedSgRuleId(context?.attributes);
  if (recordedId === undefined) return undefined;
  if (
    !Number.isFinite(cfnIngressPortValue(properties['FromPort'])) ||
    !Number.isFinite(cfnIngressPortValue(properties['ToPort']))
  ) {
    return undefined;
  }
  const identity = (rule: CfnSgRule): string => {
    const key = JSON.parse(sgRuleKey(rule, 'ingress')) as Record<string, unknown>;
    delete key['d'];
    if (properties['SourceSecurityGroupOwnerId'] == null) delete key['peerOwner'];
    key['f'] = cfnIngressPortValue(rule['FromPort']);
    key['t'] = cfnIngressPortValue(rule['ToPort']);
    return JSON.stringify(key);
  };
  const wanted = identity(properties);
  const matches = flat.filter((r) => identity(r) === wanted);
  if (matches.length !== 1) return undefined;
  const match = matches[0]!;
  const sharers = sharedIngressRuleDescriptions(
    Object.entries(context?.siblings ?? {}),
    groupId,
    properties,
    recordedId
  );
  if (sharers === undefined) return undefined;
  let owned: SecurityGroupRule | undefined;
  try {
    const resp = await this.ec2Client.send(
      new DescribeSecurityGroupRulesCommand({ SecurityGroupRuleIds: [recordedId] })
    );
    owned = resp.SecurityGroupRules?.find((r) => r.SecurityGroupRuleId === recordedId);
  } catch (err) {
    // Only `.NotFound` / `.Malformed` for the recorded id mean unknown; any other failure must
    // throw.
    const idUnusable =
      isEc2NotFoundCode(err) ||
      (err as { name?: unknown } | null)?.name === 'InvalidSecurityGroupRuleId.Malformed';
    if (!idUnusable) throw err;
    this.logger.debug(
      safeMsg`readCurrentState: recorded rule ${recordedId} could not be read (${describeAwsFailure(err).summary}); the ingress rule stays unknown`
    );
    return undefined;
  }
  if (
    owned === undefined ||
    owned.IsEgress === true ||
    owned.GroupId !== groupId ||
    !securityGroupRuleMatchesCfnIngress(owned, properties) ||
    descriptionKey(owned.Description) !== descriptionKey(match['Description'])
  ) {
    return undefined;
  }
  // Echo the template's port spelling: drift comparison is type-strict (`"3306"` vs 3306).
  const out: CfnSgRule = {
    ...withRecordedCidrSpelling(match, properties),
    ...(properties['FromPort'] != null && { FromPort: properties['FromPort'] }),
    ...(properties['ToPort'] != null && { ToPort: properties['ToPort'] }),
  };
  if (properties['SourceSecurityGroupOwnerId'] == null) delete out['SourceSecurityGroupOwnerId'];
  // A shared rule holds only the first writer's description: one any sharing record declares is in
  // sync.
  const live = descriptionKey(match['Description']);
  if (sharers.some((d) => descriptionKey(d) === live)) {
    delete out['Description'];
    if (properties['Description'] != null) out['Description'] = properties['Description'];
  }
  return out;
}

export async function readNetworkAclEntryCurrentState(
  this: EC2Provider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const parts = physicalId.split('|');
  if (parts.length < 3) return undefined;
  const aclId = parts[0]!;
  const ruleNumber = parseInt(parts[1]!, 10);
  const egress = coerceCfnBoolean(parts[2]) === true;

  const resp = await this.ec2Client.send(
    new DescribeNetworkAclsCommand({ NetworkAclIds: [aclId] })
  );
  const acl = resp.NetworkAcls?.[0];
  if (!acl) return RESOURCE_NOT_FOUND;
  const entry = acl.Entries?.find(
    (e) => e.RuleNumber === ruleNumber && (e.Egress ?? false) === egress
  );
  if (!entry) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {
    NetworkAclId: aclId,
    RuleNumber: ruleNumber,
    Egress: egress,
  };
  if (entry.Protocol !== undefined) {
    const n = parseInt(entry.Protocol, 10);
    result['Protocol'] = Number.isNaN(n) ? entry.Protocol : n;
  }
  if (entry.RuleAction !== undefined) result['RuleAction'] = entry.RuleAction;
  if (entry.CidrBlock !== undefined) result['CidrBlock'] = entry.CidrBlock;
  if (entry.Ipv6CidrBlock !== undefined) result['Ipv6CidrBlock'] = entry.Ipv6CidrBlock;
  if (entry.PortRange) {
    const pr: Record<string, unknown> = {};
    if (entry.PortRange.From !== undefined) pr['From'] = entry.PortRange.From;
    if (entry.PortRange.To !== undefined) pr['To'] = entry.PortRange.To;
    if (Object.keys(pr).length > 0) result['PortRange'] = pr;
  }
  if (entry.IcmpTypeCode) {
    const icmp: Record<string, unknown> = {};
    if (entry.IcmpTypeCode.Type !== undefined) icmp['Type'] = entry.IcmpTypeCode.Type;
    if (entry.IcmpTypeCode.Code !== undefined) icmp['Code'] = entry.IcmpTypeCode.Code;
    if (Object.keys(icmp).length > 0) {
      // Emit both names: state files may record either `Icmp` or `IcmpTypeCode`.
      result['Icmp'] = icmp;
      result['IcmpTypeCode'] = icmp;
    }
  }
  return result;
}

export async function readSubnetNetworkAclAssociationCurrentState(
  this: EC2Provider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const resp = await this.ec2Client.send(
    new DescribeNetworkAclsCommand({
      Filters: [{ Name: 'association.association-id', Values: [physicalId] }],
    })
  );
  for (const acl of resp.NetworkAcls ?? []) {
    const assoc = acl.Associations?.find((a) => a.NetworkAclAssociationId === physicalId);
    if (assoc) {
      const result: Record<string, unknown> = {};
      if (assoc.NetworkAclId !== undefined) result['NetworkAclId'] = assoc.NetworkAclId;
      if (assoc.SubnetId !== undefined) result['SubnetId'] = assoc.SubnetId;
      return result;
    }
  }
  return RESOURCE_NOT_FOUND;
}

export const readStateMethods = {
  readVpcCurrentState,
  readSubnetCurrentState,
  readEipCurrentState,
  readSecurityGroupCurrentState,
  readVpcGatewayAttachmentCurrentState,
  readRouteCurrentState,
  readSubnetRouteTableAssociationCurrentState,
  readSecurityGroupIngressCurrentState,
  readSgIngressByIdentity,
  readNetworkAclEntryCurrentState,
  readSubnetNetworkAclAssociationCurrentState,
};
