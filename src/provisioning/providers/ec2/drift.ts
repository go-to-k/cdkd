import type { RecordedProvenanceFields } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import type { Subnet } from '@aws-sdk/client-ec2';
import { DescribeSubnetsCommand } from '@aws-sdk/client-ec2';
import { canonicalizeIpv6Cidr } from '../../../utils/ipv6-cidr.js';
import { coerceCfnBoolean, coerceCfnInteger } from '../../config-shape.js';
import type { ResourceNotFound, ReadCurrentStateContext } from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import {
  OWN_WRITE_READ_ATTEMPTS,
  OWN_WRITE_READ_DELAY_MS,
  VPC_ENCRYPTION_CONTROL_EXCLUSIONS,
  isEc2NotFoundCode,
} from './common.js';
import { narrowRouteDestinations } from './network-support.js';
import { alignCidrSpellings } from './cidr-spelling.js';
import { withoutLegacyIpv6DefaultEgress } from './security-group-default-egress.js';
import {
  canonicalizeSgInlineRuleProtocols,
  canonicalizeSgRuleProtocol,
  narrowIngressIpProtocol,
} from './sg-support.js';
import {
  SUBNET_PRIVATE_DNS_MEMBERS,
  subnetPrivateDnsMemberValue,
  subnetPrivateDnsOptionsRefusal,
} from './subnet-support.js';
import type { EC2Provider } from '../ec2-provider.js';
import type { OwnWriteTagNote } from '../../own-write-tags.js';
import { takeOwnWriteRemovals, type OwnWriteRemovals } from '../../own-write-removals.js';
import { OWN_WRITE_TAG_TYPES } from './tags-errors.js';
import {
  declaredBlockDeviceNames,
  declaredUnreportedDeviceNames,
  declaresOnlyUnreportedDevices,
  isInstanceSubReadFailure,
  userDataUnreadable,
} from './read-instance-state.js';
import {
  declaresLaunchTemplate,
  projectInstanceEbsRead,
  templateOf,
} from './instance-drift-ebs.js';
import {
  UNREAD_NETWORK_INTERFACE_MEMBERS,
  networkInterfacesUnpairable,
} from './read-instance-network-interfaces.js';
import { rethrowIfThrottled } from '../../../deployment/guard-read-retry.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';

export function subnetIpv6InTransition(this: EC2Provider, subnet: Subnet): boolean {
  return (subnet.Ipv6CidrBlockAssociationSet ?? []).some((association) => {
    const state = association.Ipv6CidrBlockState?.State;
    return (
      state === undefined ||
      state === 'associating' ||
      state === 'disassociating' ||
      state === 'failing'
    );
  });
}

export async function unsettledInTransition(
  this: EC2Provider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  names: ReadonlySet<string>
): Promise<ReadonlySet<string>> {
  if (resourceType !== 'AWS::EC2::Subnet' || !names.has('Ipv6CidrBlock')) return new Set();
  try {
    const response = await this.ec2Client.send(
      new DescribeSubnetsCommand({ SubnetIds: [physicalId] })
    );
    const subnet = response.Subnets?.[0];
    return !subnet || this.subnetIpv6InTransition(subnet) ? new Set(['Ipv6CidrBlock']) : new Set();
  } catch (error) {
    rethrowIfThrottled(error);
    return new Set(['Ipv6CidrBlock']);
  }
}

export async function readUnsettled(
  this: EC2Provider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  names: ReadonlySet<string>,
  recordedProperties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  // Read directly: recovery needs a failed read to refuse the update, never to look like a
  // removal.
  if (resourceType === 'AWS::EC2::Subnet') {
    return this.readSubnetCurrentState(physicalId, names, recordedProperties);
  }
  return this.readCurrentState(physicalId, logicalId, resourceType, recordedProperties);
}

function hasEbs(mapping: unknown): boolean {
  const ebs =
    mapping !== null && typeof mapping === 'object'
      ? (mapping as Record<string, unknown>)['Ebs']
      : undefined;
  return ebs !== undefined && ebs !== null;
}

export async function canonicalizeDriftPair(
  this: EC2Provider,
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties?: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  if (resourceType === 'AWS::EC2::Instance') {
    // Strip undeclared baseline devices only if the readback was narrowed; one matching no
    // declared device is the whole live list.
    const declared = declaredBlockDeviceNames(properties);
    const recorded = baseline['BlockDeviceMappings'];
    const live = aws['BlockDeviceMappings'];
    const nameOf = (m: unknown): unknown =>
      m !== null && typeof m === 'object'
        ? (m as Record<string, unknown>)['DeviceName']
        : undefined;
    const isDeclared = (m: unknown): boolean => {
      const name = nameOf(m);
      return declared !== undefined && typeof name === 'string' && declared.has(name);
    };
    if (!Array.isArray(recorded) || !Array.isArray(live)) return { baseline, aws };
    // DescribeInstances never reports a `NoDevice` / `VirtualName` mapping, so its absence from
    // the read is no removal.
    const unreported = declaredUnreportedDeviceNames(properties) ?? new Set<string>();
    const liveNames = new Set(live.map(nameOf));
    const narrowed = live.some(isDeclared) || declaresOnlyUnreportedDevices(properties);
    const kept = recorded.filter((m) => {
      const name = nameOf(m);
      if (typeof name !== 'string') return true;
      if (unreported.has(name) && !liveNames.has(name) && !hasEbs(m)) return false;
      return !narrowed || isDeclared(m);
    });
    // Inferred volume values leave the read side only; they must not reach the baseline `drift
    // --revert` sends.
    const template = templateOf(properties, baseline);
    const projected = await projectInstanceEbsRead(
      { ec2: () => this.ec2Client, debug: (m) => this.logger.debug(m) },
      kept,
      live,
      template['BlockDeviceMappings'],
      aws['ImageId'],
      declaresLaunchTemplate(template)
    );
    const nextAws = projected === live ? aws : { ...aws, BlockDeviceMappings: projected };
    return kept.length === recorded.length
      ? { baseline, aws: nextAws }
      : { baseline: { ...baseline, BlockDeviceMappings: kept }, aws: nextAws };
  }
  if (resourceType === 'AWS::EC2::SecurityGroupIngress') {
    // The readback omits an undeclared peer owner and update() never sends it, so such a baseline
    // owner is no drift.
    const owner = 'SourceSecurityGroupOwnerId';
    const alignedRule = alignCidrSpellings(resourceType, baseline, aws);
    if (properties?.[owner] == null && Object.hasOwn(baseline, owner)) {
      const { [owner]: _recorded, ...rest } = baseline;
      return { baseline: rest, aws: alignedRule };
    }
    return { baseline, aws: alignedRule };
  }
  const alignedAws = alignCidrSpellings(resourceType, baseline, aws);
  if (resourceType === 'AWS::EC2::SecurityGroup') {
    return { baseline: withoutLegacyIpv6DefaultEgress(baseline, properties), aws: alignedAws };
  }
  const key = 'Ipv6CidrBlock';
  if (resourceType === 'AWS::EC2::Subnet') {
    const old = baseline[key];
    const live = aws[key];
    const canonical = typeof old === 'string' ? canonicalizeIpv6Cidr(old) : undefined;
    if (
      canonical !== undefined &&
      typeof live === 'string' &&
      canonical === canonicalizeIpv6Cidr(live)
    ) {
      return { baseline: { ...baseline, [key]: live }, aws: alignedAws };
    }
  }
  return { baseline, aws: alignedAws };
}

export function canonicalizeUnsettledProperties(
  this: EC2Provider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::EC2::Subnet') return properties;
  const out = this.canonicalizeDesiredProperties(resourceType, properties);
  const key = 'Ipv6CidrBlock';
  const cidr = out[key];
  const canonical = typeof cidr === 'string' ? canonicalizeIpv6Cidr(cidr) : undefined;
  return canonical === undefined ? out : { ...out, [key]: canonical };
}

export async function readCurrentState(
  this: EC2Provider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const attempts = context?.afterOwnWrite === true ? OWN_WRITE_READ_ATTEMPTS : 1;
  // Take the removal notes before the first await and hold them across the re-reads.
  const tagNote = ownWriteTagNote.call(this, resourceType, physicalId, context);
  const sgNotes =
    context?.afterOwnWrite === true && resourceType === 'AWS::EC2::SecurityGroup'
      ? { removed: takeOwnWriteRemovals(resourceType, physicalId) }
      : undefined;
  for (let attempt = 1; ; attempt++) {
    const read = await this.readCurrentStateOnce(
      physicalId,
      logicalId,
      resourceType,
      properties,
      context,
      tagNote,
      sgNotes
    );
    if (read !== RESOURCE_NOT_FOUND || attempt >= attempts) return read;
    await deadlineSleep(OWN_WRITE_READ_DELAY_MS);
  }
}

/**
 * `applyTagDiff` notes removed keys under the id it tagged: an EIP's allocation id, else the
 * physical id.
 */
function ownWriteTagNote(
  this: EC2Provider,
  resourceType: string,
  physicalId: string,
  context: ReadCurrentStateContext | undefined
): OwnWriteTagNote | undefined {
  if (
    context?.afterOwnWrite !== true ||
    !OWN_WRITE_TAG_TYPES.has(resourceType) ||
    resourceType === 'AWS::EC2::SecurityGroup'
  ) {
    return undefined;
  }
  const id =
    resourceType === 'AWS::EC2::EIP'
      ? (this.parseEipPhysicalId(physicalId).allocationId ?? physicalId)
      : physicalId;
  return { removedKeys: takeOwnWriteRemovals(resourceType, id)?.get('Tags') ?? new Set() };
}

export async function readCurrentStateOnce(
  this: EC2Provider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined,
  ownWrite?: OwnWriteTagNote,
  sgNotes?: { removed: OwnWriteRemovals | undefined }
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  try {
    switch (resourceType) {
      case 'AWS::EC2::VPC':
        return await this.readVpcCurrentState(physicalId, properties, ownWrite);
      case 'AWS::EC2::Subnet':
        return await this.readSubnetCurrentState(physicalId, undefined, properties, ownWrite);
      case 'AWS::EC2::InternetGateway':
        return await this.readInternetGatewayCurrentState(physicalId, properties, ownWrite);
      case 'AWS::EC2::NatGateway':
        return await this.readNatGatewayCurrentState(physicalId, properties, ownWrite);
      case 'AWS::EC2::RouteTable':
        return await this.readRouteTableCurrentState(physicalId, properties, ownWrite);
      case 'AWS::EC2::SecurityGroup':
        return await this.readSecurityGroupCurrentState(physicalId, properties, context, sgNotes);
      case 'AWS::EC2::Instance':
        return await this.readInstanceCurrentState(physicalId, properties, context?.provenance);
      case 'AWS::EC2::NetworkAcl':
        return await this.readNetworkAclCurrentState(physicalId, properties, ownWrite);
      case 'AWS::EC2::EIP':
        return await this.readEipCurrentState(physicalId, properties, ownWrite);
      case 'AWS::EC2::VPCGatewayAttachment':
        return await this.readVpcGatewayAttachmentCurrentState(physicalId, properties);
      case 'AWS::EC2::Route':
        return await this.readRouteCurrentState(physicalId);
      case 'AWS::EC2::SubnetRouteTableAssociation':
        return await this.readSubnetRouteTableAssociationCurrentState(physicalId);
      case 'AWS::EC2::SecurityGroupIngress':
        return await this.readSecurityGroupIngressCurrentState(physicalId, properties, context);
      case 'AWS::EC2::NetworkAclEntry':
        return await this.readNetworkAclEntryCurrentState(physicalId);
      case 'AWS::EC2::SubnetNetworkAclAssociation':
        return await this.readSubnetNetworkAclAssociationCurrentState(physicalId);
      default:
        this.logger.debug(
          `readCurrentState: unsupported resource type ${resourceType} for ${logicalId}`
        );
        return undefined;
    }
  } catch (err) {
    // Must precede the not-found tests, which are about the resource itself, not a per-property
    // sub-read.
    if (isInstanceSubReadFailure(err)) throw err;
    // Only EC2's `*.NotFound` code proves the resource gone; looser message matches and
    // `InvalidParameterValue` mean "cannot tell".
    if (isEc2NotFoundCode(err)) return RESOURCE_NOT_FOUND;
    if (this.isNotFoundError(err)) return undefined;
    if (err instanceof Error && err.message.toLowerCase().includes('invalidparametervalue')) {
      return undefined;
    }
    throw err;
  }
}

export function getDriftUnknownPaths(
  this: EC2Provider,
  resourceType: string,
  properties?: Record<string, unknown>,
  provenance?: RecordedProvenanceFields
): string[] {
  switch (resourceType) {
    // DescribeInstances reports no `Licenses` even on licensed instances, and a `LaunchTemplate`
    // only as id plus resolved version.
    case 'AWS::EC2::Instance':
      return [
        ...(networkInterfacesUnpairable(properties)
          ? ['NetworkInterfaces']
          : UNREAD_NETWORK_INTERFACE_MEMBERS.map((m) => `NetworkInterfaces.*.${m}`)),
        'PropagateTagsToVolumeOnCreation',
        'AdditionalInfo',
        'LaunchTemplate',
        'LicenseSpecifications',
        'BlockDeviceMappings.*.NoDevice',
        'BlockDeviceMappings.*.VirtualName',
        // An absent bag must still compare: the unsettled re-check passes none.
        ...(properties !== undefined && userDataUnreadable(properties, provenance)
          ? ['UserData']
          : []),
      ];
    // A `monitor` VPC encryption control reports no exclusions.
    case 'AWS::EC2::VPC': {
      const control = properties?.['VpcEncryptionControl'];
      const monitor =
        control !== null &&
        typeof control === 'object' &&
        (control as Record<string, unknown>)['Mode'] === 'monitor';
      return [
        'Ipv4IpamPoolId',
        ...(monitor
          ? VPC_ENCRYPTION_CONTROL_EXCLUSIONS.map((key) => `VpcEncryptionControl.${key}`)
          : []),
      ];
    }
    case 'AWS::EC2::Subnet':
      return ['Ipv4IpamPoolId', 'Ipv6IpamPoolId'];
    case 'AWS::EC2::Route':
    case 'AWS::EC2::VPCGatewayAttachment':
    case 'AWS::EC2::SubnetRouteTableAssociation':
    case 'AWS::EC2::SecurityGroupIngress':
    case 'AWS::EC2::NetworkAclEntry':
    case 'AWS::EC2::SubnetNetworkAclAssociation':
      return ['Tags'];
    default:
      return [];
  }
}

/**
 * The diff must narrow like the provider does: these properties are create-only, so a mismatch
 * becomes a replacement.
 */
export function canonicalizeDesiredProperties(
  this: EC2Provider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType === 'AWS::EC2::Subnet') {
    let out = properties;
    for (const key of ['EnableDns64', 'AssignIpv6AddressOnCreation', 'Ipv6Native']) {
      const value = coerceCfnBoolean(properties[key]);
      if (value !== undefined && value !== properties[key]) out = { ...out, [key]: value };
    }
    out = foldNetmaskSpellings(out, ['Ipv4NetmaskLength', 'Ipv6NetmaskLength']);
    const dnsKey = 'PrivateDnsNameOptionsOnLaunch';
    const dns = properties[dnsKey];
    if (
      subnetPrivateDnsOptionsRefusal(dns) === undefined &&
      dns !== null &&
      typeof dns === 'object'
    ) {
      let folded = dns as Record<string, unknown>;
      for (const member of SUBNET_PRIVATE_DNS_MEMBERS) {
        const value = subnetPrivateDnsMemberValue(dns, member);
        if (value !== undefined && value !== folded[member.member]) {
          folded = { ...folded, [member.member]: value };
        }
      }
      if (folded !== dns) out = { ...out, [dnsKey]: folded };
    }
    return out;
  }
  if (resourceType === 'AWS::EC2::VPC') {
    return foldNetmaskSpellings(properties, ['Ipv4NetmaskLength']);
  }
  if (resourceType === 'AWS::EC2::SecurityGroupIngress') {
    // No-op `onUnusable`: a diff must not throw or warn. The name fold stays here, as the narrow
    // helper also feeds the wire value.
    const { narrowed } = narrowIngressIpProtocol(properties, () => {});
    return canonicalizeSgRuleProtocol(narrowed);
  }
  if (resourceType === 'AWS::EC2::SecurityGroup') {
    return canonicalizeSgInlineRuleProtocols(properties);
  }
  if (resourceType !== 'AWS::EC2::Route') return properties;
  const { declared, narrowed } = narrowRouteDestinations(properties);
  return declared.length > 1 ? narrowed : properties;
}

function foldNetmaskSpellings(
  properties: Record<string, unknown>,
  keys: readonly string[]
): Record<string, unknown> {
  let out = properties;
  for (const key of keys) {
    const value = coerceCfnInteger(properties[key]);
    if (value !== undefined && value !== properties[key]) out = { ...out, [key]: value };
  }
  return out;
}

export const driftMethods = {
  subnetIpv6InTransition,
  unsettledInTransition,
  readUnsettled,
  canonicalizeDriftPair,
  canonicalizeUnsettledProperties,
  readCurrentState,
  readCurrentStateOnce,
  getDriftUnknownPaths,
  canonicalizeDesiredProperties,
};
