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

/** Recovery must not mistake an in-flight IPv6 association for absence. */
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
    // go-to-k/cdkd#7269: a throttle is thrown, for the caller to ask again.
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
  // Bypass the ordinary read's not-found-message downgrade: recovery needs a
  // failed read to refuse the update, never to manufacture a removal.
  if (resourceType === 'AWS::EC2::Subnet') {
    return this.readSubnetCurrentState(physicalId, names, recordedProperties);
  }
  return this.readCurrentState(physicalId, logicalId, resourceType, recordedProperties);
}

/** Whether a recorded mapping holds an `Ebs` block. */
function hasEbs(mapping: unknown): boolean {
  const ebs =
    mapping !== null && typeof mapping === 'object'
      ? (mapping as Record<string, unknown>)['Ebs']
      : undefined;
  return ebs !== undefined && ebs !== null;
}

/** Collapse only proven spelling equivalents; preserve the AWS bag for drift accept. */
export async function canonicalizeDriftPair(
  this: EC2Provider,
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties?: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  if (resourceType === 'AWS::EC2::Instance') {
    // go-to-k/cdkd#6384: a baseline captured before the readback narrowed a
    // declared list to its declared devices still holds the others (the AMI's
    // root volume, an attachment that raced the capture). They are not this
    // property's, so their absence from the readback is no removal. Only when
    // the readback itself was narrowed (it holds a declared device): one that
    // matched none is the whole live list, and stripping the baseline then
    // would compare an empty list against it on every run.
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
    // go-to-k/cdkd#8438: a declared mapping DescribeInstances never reports
    // (`NoDevice`, `VirtualName`: no `Ebs`) is no removal when the read holds
    // nothing at its device; a live device there is still compared. A bag
    // declaring only such mappings narrows the read to its declared devices
    // as well (`read-instance-state.ts`).
    const unreported = declaredUnreportedDeviceNames(properties) ?? new Set<string>();
    const liveNames = new Set(live.map(nameOf));
    const narrowed = live.some(isDeclared) || declaresOnlyUnreportedDevices(properties);
    const kept = recorded.filter((m) => {
      const name = nameOf(m);
      if (typeof name !== 'string') return true;
      if (unreported.has(name) && !liveNames.has(name) && !hasEbs(m)) return false;
      return !narrowed || isDeclared(m);
    });
    // go-to-k/cdkd#8444: the read's volume members the template leaves to
    // AWS, at the launch's value, leave the READ side only: no inferred value
    // reaches the baseline `drift --revert` sends (`instance-drift-ebs.ts`).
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
    // go-to-k/cdkd#7620: the readback leaves out a peer owner the template
    // does not declare; an earlier one answered it through the identity
    // fallback, which `drift --accept` could record. Keyed on the
    // declaration: such a baseline owner is no drift, and its absence is no
    // removal (`update()` sends only a declared owner, and a group id names
    // one owner).
    // go-to-k/cdkd#7985: the CIDR alignment too, so the rule compares as it
    // does on the Cloud Control route (the read already answers in the
    // recorded spelling, #6854; this covers a baseline it did not write).
    const owner = 'SourceSecurityGroupOwnerId';
    const alignedRule = alignCidrSpellings(resourceType, baseline, aws);
    if (properties?.[owner] == null && Object.hasOwn(baseline, owner)) {
      const { [owner]: _recorded, ...rest } = baseline;
      return { baseline: rest, aws: alignedRule };
    }
    return { baseline, aws: alignedRule };
  }
  // go-to-k/cdkd#7980: EC2 reports a CIDR in its own spelling, the baseline
  // can hold the template's (a record with no observed capture).
  const alignedAws = alignCidrSpellings(resourceType, baseline, aws);
  if (resourceType === 'AWS::EC2::SecurityGroup') {
    // go-to-k/cdkd#8533: a baseline an earlier cdkd captured with AWS's `::/0`
    // default the template's egress replaces (baseline side only).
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

/**
 * Read the AWS-current EC2 networking resource configuration in
 * CFn-property shape.
 *
 * Supported types (highest-value drift coverage):
 *  - **AWS::EC2::VPC**: `DescribeVpcs` for `CidrBlock` + `InstanceTenancy`;
 *    `DescribeVpcAttribute(enableDnsHostnames|enableDnsSupport)` for the
 *    DNS booleans (CFn defaults: hostnames=false, support=true — we only
 *    surface them if AWS reports them, so the comparator's "key-absent
 *    never drifts" rule applies cleanly to state without these keys).
 *  - **AWS::EC2::Subnet**: `DescribeSubnets` for `VpcId`, `CidrBlock`,
 *    `AvailabilityZone`, `MapPublicIpOnLaunch`.
 *  - **AWS::EC2::InternetGateway**: `DescribeInternetGateways` for
 *    existence verification and `Tags`.
 *  - **AWS::EC2::NatGateway**: `DescribeNatGateways` for `SubnetId`,
 *    `AllocationId`, `ConnectivityType`, `PrivateIpAddress`, and a zonal
 *    gateway's declared `Secondary*` addresses (go-to-k/cdkd#6754).
 *  - **AWS::EC2::RouteTable**: `DescribeRouteTables` for `VpcId`.
 *  - VPC, Subnet, InternetGateway, NatGateway, RouteTable and NetworkAcl
 *    also read `Tags` from the same `Describe*` response
 *    (`readbackEc2Tags`, go-to-k/cdkd#6754).
 *  - **AWS::EC2::SecurityGroup**: `DescribeSecurityGroups` for
 *    `GroupName`, `GroupDescription`, `VpcId`, `Tags` (issue #1649 — the
 *    same call returns them in the CFn `[{Key,Value}]` shape, so they are
 *    read rather than declared unreadable the way every sibling standalone
 *    type declares them; reserved `aws:`-prefixed entries are stripped and
 *    the key is omitted entirely when AWS reports none), plus `SecurityGroupIngress`
 *    and `SecurityGroupEgress` reverse-mapped from AWS's normalized
 *    `IpPermissions[]` / `IpPermissionsEgress[]` form. Each AWS
 *    `IpPermission` is flattened into one CFn rule per `IpRanges` /
 *    `Ipv6Ranges` / `UserIdGroupPairs` / `PrefixListIds` entry; field
 *    names follow CFn direction conventions (`Source*` for ingress,
 *    `Destination*` for egress). When state templates ingress/egress
 *    rules, AWS's response is reordered to match state's positional
 *    order via `reconcileSgRules` so the comparator's array compare
 *    doesn't fire false drift on AWS's normalized ordering. The
 *    AWS-auto-attached "allow-all 0.0.0.0/0" egress rule is read back
 *    like any other rule, also when state did not template egress, so
 *    revoking it out of band is drift (go-to-k/cdkd#6761). Both arrays are
 *    always emitted (even as `[]`) so the v3 `observedProperties`
 *    baseline catches console-side rule ADDs to a templated SG.
 *  - **AWS::EC2::Instance**: `DescribeInstances` for `ImageId`,
 *    `InstanceType`, `KeyName`, `SubnetId`, `SecurityGroupIds` (sorted
 *    list of `SecurityGroups[].GroupId` for stable positional compare),
 *    `PrivateIpAddress`, `SourceDestCheck`, `Monitoring` (mapped from
 *    AWS `Monitoring.State` to CFn boolean), `Tenancy` (from
 *    `Placement.Tenancy`), `PlacementGroupName` (from
 *    `Placement.GroupName`), `Affinity` / `HostId` / `HostResourceGroupArn`
 *    (from `Placement`), `KernelId`, `RamdiskId`, `EnclaveOptions.Enabled`
 *    (go-to-k/cdkd#5630), `IamInstanceProfile` (ARN form — v2 fallback
 *    state holding a name will fire one-time drift, resolved via
 *    `cdkd state refresh-observed`), `Tags` (filtered `aws:*`), and for a
 *    bag that declares them `SecurityGroups` (group names), `UserData`
 *    (`DescribeInstanceAttribute userData`, go-to-k/cdkd#6754) and
 *    `NetworkInterfaces` (each declared entry's members, go-to-k/cdkd#8510). For
 *    `BlockDeviceMappings` (narrowed to the declared devices when the bag
 *    declares the list, go-to-k/cdkd#6384), `DescribeInstances` only returns
 *    `(DeviceName, Ebs.VolumeId, Ebs.DeleteOnTermination)`; cdkd
 *    additionally calls `DescribeVolumes` on the attached volume ids to
 *    surface `VolumeType` / `VolumeSize` / `Iops` / `Throughput` /
 *    `Encrypted` / `KmsKeyId` / `SnapshotId`. `DisableApiTermination`
 *    is recovered via a separate `DescribeInstanceAttribute` call (the
 *    `DescribeInstances` response does not include it). Both extra
 *    calls are best-effort — a permissions gap or other failure falls
 *    back to omitting the key. All arrays / scalars that map to
 *    user-controllable CFn properties are always emitted (even as `[]`
 *    or default scalar) so the v3 `observedProperties` baseline
 *    catches console-side ADDs.
 *  - **AWS::EC2::NetworkAcl**: `DescribeNetworkAcls` for `VpcId`.
 *  - **AWS::EC2::EIP**: `DescribeAddresses` by allocation id (a bare
 *    public IP when the physicalId carries no `eipalloc-` segment) for
 *    `Domain`, `InstanceId`, `NetworkBorderGroup`, `PublicIpv4Pool`, `Tags`
 *    (issue #4447).
 *
 * Read through the parent's `Describe*` response:
 *  - **AWS::EC2::VPCGatewayAttachment**: physical id is
 *    `<gatewayId>|<vpcId>`; `DescribeInternetGateways` (an `igw-…` gateway)
 *    or `DescribeVpnGateways` (a `vgw-…` one) proves the attachment still
 *    exists, and the two ids it returns are the only properties.
 *  - **AWS::EC2::Route**, **AWS::EC2::SubnetRouteTableAssociation**,
 *    **AWS::EC2::SecurityGroupIngress**, **AWS::EC2::NetworkAclEntry**,
 *    **AWS::EC2::SubnetNetworkAclAssociation**: rule / association
 *    sub-resources whose AWS API surfaces them inside the parent's
 *    `Describe*` list response, not as standalone `Get*` calls. cdkd
 *    parses the physicalId to recover the parent id + entry-key, then
 *    walks the parent's response to find the matching entry and
 *    reverse-maps it to CFn property shape. `SecurityGroupIngress` uses
 *    state's full rule signature (when passed via the optional
 *    `properties` arg) to disambiguate among multiple AWS rules
 *    sharing the same `(group, protocol, ports)` tuple.
 *
 * Returns `RESOURCE_NOT_FOUND` when the resource is gone (an EC2 `*.NotFound`
 * error code, or the describe / parent walk no longer carries it);
 * `undefined` for an unsupported type, an unparseable physicalId, or a
 * failure that only reads like a not-found (`isNotFoundError`'s message
 * match, an `InvalidParameterValue`), which cannot tell. Right after cdkd's own
 * write (`afterOwnWrite`) a gone answer is first re-read a few times
 * (`OWN_WRITE_READ_ATTEMPTS`, go-to-k/cdkd#4971).
 */
export async function readCurrentState(
  this: EC2Provider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const attempts = context?.afterOwnWrite === true ? OWN_WRITE_READ_ATTEMPTS : 1;
  // go-to-k/cdkd#8283: the tag keys this write removed, taken before the
  // first await (`own-write-removals.ts`) and held across the re-reads.
  const tagNote = ownWriteTagNote.call(this, resourceType, physicalId, context);
  // A security group's notes (rules and tags), held the same way and passed
  // to its reader, never put back into the shared store between attempts.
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
 * On the post-write capture of a type read through `readbackEc2Tags`, the
 * tag keys the write's `DeleteTags` removed (`applyTagDiff` notes them under
 * the id it tagged: an EIP's allocation id, every other type's physical id).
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
    resourceType === 'AWS::EC2::SecurityGroup' // its notes (rules too) go to its reader whole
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
    // go-to-k/cdkd#6759: a failed per-property read of an instance fails the
    // read with its own error; the tests below are about the resource itself.
    if (isInstanceSubReadFailure(err)) throw err;
    // go-to-k/cdkd#4283: only EC2's own `*.NotFound` code proves the
    // resource is gone. The looser message match (`InvalidParameterValue`,
    // "does not exist" text) keeps its old "cannot tell" answer.
    // `InvalidParameterValue` is no not-found to a delete (#7299), so it is
    // matched here on its own.
    if (isEc2NotFoundCode(err)) return RESOURCE_NOT_FOUND;
    if (this.isNotFoundError(err)) return undefined;
    if (err instanceof Error && err.message.toLowerCase().includes('invalidparametervalue')) {
      return undefined;
    }
    throw err;
  }
}

/**
 * Drift-unknown paths per resource type.
 *
 * The 6 EC2 sub-resource types (`AWS::EC2::Route` /
 * `VPCGatewayAttachment` / `SubnetRouteTableAssociation` /
 * `SecurityGroupIngress` / `NetworkAclEntry` /
 * `SubnetNetworkAclAssociation`) have NO AWS-side `Tags` API — the
 * underlying AWS objects (route entries, NACL entries, route-table
 * associations, NACL associations, IGW attachments) are not
 * tag-bearing on AWS, and the corresponding CFn schemas do not model
 * `Tags` either. Declaring `'Tags'` here is defense-in-depth: if a
 * future CFn schema revision adds `Tags` to one of these types, or
 * cdkd state somehow carries `Tags` for one of them via a custom
 * property override, the drift comparator will skip the path
 * instead of firing guaranteed false-positive drift on every clean
 * run.
 *
 * Other EC2 types (`VPC` / `Subnet` / `InternetGateway` /
 * `NatGateway` / `RouteTable` / `SecurityGroup` / `Instance` /
 * `NetworkAcl`) have first-class Tags support on the WRITE side
 * (create/update tag wiring) and read them back, so they need no such
 * declaration.
 */
export function getDriftUnknownPaths(
  this: EC2Provider,
  resourceType: string,
  properties?: Record<string, unknown>,
  provenance?: RecordedProvenanceFields
): string[] {
  switch (resourceType) {
    // go-to-k/cdkd#8510: NetworkInterfaces is read back per declared entry
    // (`read-instance-network-interfaces.ts`), but for the members that read
    // leaves out: the launch-time `AssociatePublicIpAddress` (issue #1281) and
    // its carrier twin. A
    // declaration the read cannot pair with live interfaces (no integer
    // DeviceIndex) is not compared at all.
    // go-to-k/cdkd#5630: `PropagateTagsToVolumeOnCreation` is a
    // CloudFormation-side switch with no EC2 attribute to read back.
    // go-to-k/cdkd#5630: `AdditionalInfo` is a launch input. go-to-k/cdkd#8510:
    // the top-level `Ipv6Addresses` / `Ipv6AddressCount` are read from the
    // primary interface where declared.
    // go-to-k/cdkd#5630: DescribeInstances names a `LaunchTemplate` only
    // through the `aws:ec2launchtemplate:*` tags (an id and a resolved
    // version number, never a name or `$Latest`), so it is not read back.
    // go-to-k/cdkd#5630: DescribeInstances reports no `Licenses` for a
    // licensed instance (measured: null on every one); only License Manager's
    // ListLicenseSpecificationsForResource reads `LicenseSpecifications`.
    // go-to-k/cdkd#6754: a `UserData` the record holds as the mask (a secret
    // under `Fn::Base64`) has no value to compare the readback with.
    case 'AWS::EC2::Instance':
      return [
        ...(networkInterfacesUnpairable(properties)
          ? ['NetworkInterfaces']
          : UNREAD_NETWORK_INTERFACE_MEMBERS.map((m) => `NetworkInterfaces.*.${m}`)),
        'PropagateTagsToVolumeOnCreation',
        'AdditionalInfo',
        'LaunchTemplate',
        'LicenseSpecifications',
        // go-to-k/cdkd#8428: DescribeInstances reports neither member of a
        // mapping (`read-instance-state.ts`).
        'BlockDeviceMappings.*.NoDevice',
        'BlockDeviceMappings.*.VirtualName',
        // An ABSENT bag compares (`.claude/rules/layout-drift.md`): the
        // unsettled re-check passes none.
        ...(properties !== undefined && userDataUnreadable(properties, provenance)
          ? ['UserData']
          : []),
      ];
    // go-to-k/cdkd#5633: DescribeVpcs names no IPAM pool; the netmask is
    // read back from the CIDR instead. A `monitor` encryption control
    // reports no exclusions at all (measured, us-east-1), so a declared
    // exclusion on one cannot be read back.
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
    // go-to-k/cdkd#5632: DescribeSubnets names no IPAM pool either; each
    // netmask is read back from its block's prefix length.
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
 * The diff-side half of the two EC2 narrowings that report
 * `effectiveProperties` — Route multi-destination (issue #1591) and
 * SecurityGroupIngress `IpProtocol` (issue #1633).
 *
 * `createRoute` sends exactly one destination key and reports the narrowed
 * bag via `effectiveProperties`, so state carries one key. Without the same
 * narrowing here the template's extra keys read as an ADDED property on the
 * next deploy — and every destination key is create-only in the registry
 * schema, so the diff would classify a REPLACEMENT and the engine's
 * replacement create (whose context carries a `maskSecrets` capability but
 * never `replayingState`, and so gets no `onMultipleDestinations`
 * downgrade) would hit the #1566 refusal. A previously-green no-op deploy
 * would start failing.
 *
 * Shares `narrowRouteDestinations` with the provisioning path so the two
 * cannot disagree about which key survives.
 *
 * The SecurityGroupIngress arm is the same shape and needs the same second
 * half for the same reason: `IpProtocol` is create-only on that type in the
 * registry schema, so normalizing state alone would make the template's
 * original value read as a changed immutable property — a REPLACEMENT, whose
 * create never sets `replayingState` and so gets no `onUnusable` downgrade,
 * turning a previously-green no-op deploy into a hard failure. Normalizing BOTH sides
 * is also what keeps the fix correct for records written BEFORE it existed,
 * which still carry the un-narrowed value.
 */
export function canonicalizeDesiredProperties(
  this: EC2Provider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType === 'AWS::EC2::Subnet') {
    // go-to-k/cdkd#5632: every boolean the provider coerces folds the same
    // way, so a `"true"` / `true` spelling flip is no change (for the
    // create-only `Ipv6Native`, no replacement). An unusable value stays.
    let out = properties;
    for (const key of ['EnableDns64', 'AssignIpv6AddressOnCreation', 'Ipv6Native']) {
      const value = coerceCfnBoolean(properties[key]);
      if (value !== undefined && value !== properties[key]) out = { ...out, [key]: value };
    }
    // go-to-k/cdkd#5632: each create-only netmask is sent as the integer, so
    // a `"28"` / `28` spelling flip is no replacement.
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
  // go-to-k/cdkd#5632: the VPC's create-only netmask folds the same way.
  if (resourceType === 'AWS::EC2::VPC') {
    return foldNetmaskSpellings(properties, ['Ipv4NetmaskLength']);
  }
  if (resourceType === 'AWS::EC2::SecurityGroupIngress') {
    // A no-op `onUnusable` rather than the logger: a diff must not throw, and
    // must not warn either — the provisioning path announces the identical
    // substitution, and `cdkd diff` / the deploy's own diff pass would
    // otherwise emit it a second time for a resource nothing is changing.
    // Issue #1648: #1633's narrowing folds the protocol's TYPE, and #1643
    // measured that AWS ALSO substitutes a canonical NAME for four of the
    // numbers. Both sides of the diff get the name fold here, so a template
    // edit rewriting `IpProtocol: 6` to `'tcp'` compares equal instead of
    // classifying as a change — which for this create-only property meant a
    // REPLACEMENT, deleting and re-creating a rule AWS already holds exactly.
    //
    // The fold is applied HERE and not inside `narrowIngressIpProtocol`
    // deliberately: that helper also feeds the CREATE path, so folding there
    // would change what cdkd puts on the WIRE (and what `effectiveProperties`
    // records) rather than only how the diff classifies it. The wire value is
    // not the defect — AWS accepts either spelling and stores `tcp` for both.
    const { narrowed } = narrowIngressIpProtocol(properties, () => {});
    return canonicalizeSgRuleProtocol(narrowed);
  }
  // NOTE the analyzer's `IP_PROTOCOL_PATHS` covers a THIRD type,
  // `AWS::EC2::SecurityGroupEgress`, which is deliberately absent here:
  // `canonicalizeDesiredProperties` is only reached for a type with an SDK
  // provider, and that one has none (it is Cloud-Control-routed), so a branch
  // for it would be dead code. The drift comparator's table is broader
  // because it runs against whatever a state record holds, regardless of
  // route. If an SDK provider is ever added for it, add the branch here too.
  //
  // The INLINE shape (issue #1648). A SecurityGroup's own rule lists are not
  // create-only, so the stakes are lower than the standalone type's — the
  // diff would report a change and call `update()`, which since #1643 keys
  // both spellings identically and issues no revoke/authorize. Canonicalizing
  // here makes the diff report NO_CHANGE instead of a change that does
  // nothing, so `cdkd diff` stops previewing an update that cannot happen.
  if (resourceType === 'AWS::EC2::SecurityGroup') {
    return canonicalizeSgInlineRuleProtocols(properties);
  }
  if (resourceType !== 'AWS::EC2::Route') return properties;
  const { declared, narrowed } = narrowRouteDestinations(properties);
  // Untouched unless the CFn-invalid multi-destination shape is present, so
  // an ordinary single-destination route compares byte-for-byte as before.
  return declared.length > 1 ? narrowed : properties;
}

/** Each integer-valued `keys` member as the integer the create sends; an unusable value stays. */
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

/** The {@link EC2Provider} methods this module defines. */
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
