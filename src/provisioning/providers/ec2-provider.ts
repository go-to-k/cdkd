import { EC2Client } from '@aws-sdk/client-ec2';
import { getLogger } from '../../utils/logger.js';
import { getAwsClients, type AwsClients } from '../../utils/aws-clients.js';
import { CdkdError, ProvisioningError } from '../../utils/error-handler.js';
import { type DeleteContext } from '../region-check.js';
import { ProtectionFlipRegistry } from './deletion-protection-compensation.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import type {
  CreateContext,
  UpdateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceIdentityVerdict,
} from '../../types/resource.js';
import { withRemovalDefaults } from '../update-removal.js';
import {
  INSTANCE_ID_PATTERN,
  NAT_GATEWAY_ID_PATTERN,
  SECURITY_GROUP_ID_PATTERN,
  SUBNET_ID_PATTERN,
  VPC_ID_PATTERN,
  eipAllocationIdentity,
  generatedIdIdentity,
} from './ec2/common.js';
import type { Logger } from '../../types/config.js';
import { orphansMethods } from './ec2/orphans.js';
import { readEc2ResourceAbsence } from './ec2/orphan-absence.js';
import { dispatchMethods } from './ec2/dispatch.js';
import { vpcMethods } from './ec2/vpc.js';
import { subnetMethods } from './ec2/subnet.js';
import { subnetAttributesMethods } from './ec2/subnet-attributes.js';
import { igwEipMethods } from './ec2/igw-eip.js';
import { gatewayAttachmentMethods } from './ec2/gateway-attachment.js';
import { natGatewayMethods } from './ec2/nat-gateway.js';
import { routeMethods } from './ec2/route.js';
import { securityGroupMethods } from './ec2/security-group.js';
import { securityGroupMaxRulesMethods } from './ec2/sg-max-rules.js';
import { securityGroupDefaultEgressMethods } from './ec2/security-group-default-egress.js';
import { sgIngressCreateMethods } from './ec2/sg-ingress-create.js';
import { sgIngressUpdateMethods } from './ec2/sg-ingress-update.js';
import { instanceCreateMethods } from './ec2/instance-create.js';
import { instanceUpdateMethods } from './ec2/instance-update.js';
import { instanceUpdateGuardMethods } from './ec2/instance-update-guards.js';
import { instanceApplyMethods } from './ec2/instance-apply.js';
import { instanceLifecycleMethods } from './ec2/instance-lifecycle.js';
import { instanceBuildMethods } from './ec2/instance-build.js';
import { instanceSsmMethods } from './ec2/instance-ssm.js';
import { instanceEbsOptimizedMethods } from './ec2/instance-ebs-optimized.js';
import { networkAclMethods } from './ec2/network-acl.js';
import { tagsErrorsMethods } from './ec2/tags-errors.js';
import { driftMethods } from './ec2/drift.js';
import { readStateMethods } from './ec2/read-state.js';
import { readNetworkStateMethods } from './ec2/read-network-state.js';
import { readInstanceStateMethods } from './ec2/read-instance-state.js';
import { verifyExplicitMethods } from './ec2/verify-explicit.js';
import { readbackKeysMethods } from './ec2/readback-keys.js';
import { createPreflightMethods, stateReplayRefusalSink } from './ec2/create-preflight.js';

export { narrowRouteDestinations } from './ec2/network-support.js';
export {
  SG_READBACK_NOT_FOUND_ATTEMPTS,
  SG_READBACK_RETRY_DELAY_MS,
  securityGroupReadbackDelays,
  narrowIngressIpProtocol,
  flattenIpPermissions,
  reconcileSgRules,
  isDefaultEgressRule,
} from './ec2/sg-support.js';
export { describedInstanceAttributes } from './ec2/instance-support.js';
export {
  readNatZoneAddresses,
  natGatewayAttributes,
  planNatZoneAddressUpdate,
  readbackNatZoneAddresses,
} from './ec2/nat-support.js';
export type {
  NatZoneAddressEntry,
  NatZoneAddressRead,
  NatZoneAddressPlan,
} from './ec2/nat-support.js';
export { vpcIpamReleaseWait, resetEc2CreateRetryStateForTests } from './ec2/common.js';

type EC2ProviderMixins = typeof orphansMethods &
  typeof dispatchMethods &
  typeof vpcMethods &
  typeof subnetMethods &
  typeof subnetAttributesMethods &
  typeof igwEipMethods &
  typeof gatewayAttachmentMethods &
  typeof natGatewayMethods &
  typeof routeMethods &
  typeof securityGroupMethods &
  typeof securityGroupMaxRulesMethods &
  typeof securityGroupDefaultEgressMethods &
  typeof sgIngressCreateMethods &
  typeof sgIngressUpdateMethods &
  typeof instanceCreateMethods &
  typeof instanceUpdateMethods &
  typeof instanceUpdateGuardMethods &
  typeof instanceApplyMethods &
  typeof instanceLifecycleMethods &
  typeof instanceBuildMethods &
  typeof instanceSsmMethods &
  typeof instanceEbsOptimizedMethods &
  typeof networkAclMethods &
  typeof tagsErrorsMethods &
  typeof driftMethods &
  typeof readStateMethods &
  typeof readNetworkStateMethods &
  typeof readInstanceStateMethods &
  typeof verifyExplicitMethods &
  typeof readbackKeysMethods &
  typeof createPreflightMethods;
// eslint-disable-next-line typescript/no-unsafe-declaration-merging
export interface EC2Provider extends EC2ProviderMixins {}

export class EC2Provider implements ResourceProvider {
  readonly resumingCreateTypes: ReadonlySet<string> = new Set([
    'AWS::EC2::Instance',
    'AWS::EC2::NatGateway',
  ]);
  ec2Client: EC2Client;
  /** Client for the standalone-ingress Authorize: exactly one send per call. */
  ec2AuthorizeClient: EC2Client;
  logger: Logger = getLogger().child('EC2Provider');
  readonly protectionFlips = new ProtectionFlipRegistry();

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::EC2::VPC',
      new Set([
        'CidrBlock',
        'InstanceTenancy',
        'EnableDnsHostnames',
        'EnableDnsSupport',
        'Tags',
        'Ipv4IpamPoolId',
        'Ipv4NetmaskLength',
        'VpcEncryptionControl',
      ]),
    ],
    [
      'AWS::EC2::Subnet',
      new Set([
        'VpcId',
        'CidrBlock',
        'AvailabilityZone',
        'MapPublicIpOnLaunch',
        'EnableDns64',
        'Ipv6CidrBlock',
        'Tags',
        'AssignIpv6AddressOnCreation',
        'Ipv6Native',
        'PrivateDnsNameOptionsOnLaunch',
        'AvailabilityZoneId',
        'Ipv4IpamPoolId',
        'Ipv4NetmaskLength',
        'Ipv6IpamPoolId',
        'Ipv6NetmaskLength',
      ]),
    ],
    ['AWS::EC2::InternetGateway', new Set(['Tags'])],
    [
      'AWS::EC2::EIP',
      new Set(['Domain', 'InstanceId', 'NetworkBorderGroup', 'PublicIpv4Pool', 'Tags']),
    ],
    ['AWS::EC2::VPCGatewayAttachment', new Set(['VpcId', 'InternetGatewayId', 'VpnGatewayId'])],
    [
      'AWS::EC2::NatGateway',
      new Set([
        'AllocationId',
        'SubnetId',
        'ConnectivityType',
        'PrivateIpAddress',
        'SecondaryAllocationIds',
        'SecondaryPrivateIpAddresses',
        'SecondaryPrivateIpAddressCount',
        'Tags',
        'AvailabilityMode',
        'VpcId',
        'AvailabilityZoneAddresses',
      ]),
    ],
    ['AWS::EC2::RouteTable', new Set(['VpcId', 'Tags'])],
    [
      'AWS::EC2::Route',
      new Set([
        'RouteTableId',
        'DestinationCidrBlock',
        'DestinationIpv6CidrBlock',
        'DestinationPrefixListId',
        'CarrierGatewayId',
        'CoreNetworkArn',
        'GatewayId',
        'LocalGatewayId',
        'NatGatewayId',
        'EgressOnlyInternetGatewayId',
        'InstanceId',
        'NetworkInterfaceId',
        'OdbNetworkArn',
        'TransitGatewayId',
        'VpcEndpointId',
        'VpcPeeringConnectionId',
      ]),
    ],
    ['AWS::EC2::SubnetRouteTableAssociation', new Set(['SubnetId', 'RouteTableId'])],
    [
      'AWS::EC2::SecurityGroup',
      new Set([
        'GroupDescription',
        'GroupName',
        'VpcId',
        'SecurityGroupIngress',
        'SecurityGroupEgress',
        'MaxRules',
        'Tags',
      ]),
    ],
    [
      'AWS::EC2::SecurityGroupIngress',
      new Set([
        'GroupId',
        'IpProtocol',
        'FromPort',
        'ToPort',
        'CidrIp',
        'CidrIpv6',
        'Description',
        'SourceSecurityGroupId',
        'SourceSecurityGroupOwnerId',
        'SourcePrefixListId',
      ]),
    ],
    [
      'AWS::EC2::Instance',
      new Set([
        'ImageId',
        'InstanceType',
        'KeyName',
        'SecurityGroupIds',
        'SecurityGroups',
        'SubnetId',
        'IamInstanceProfile',
        'UserData',
        'BlockDeviceMappings',
        'Tags',
        'AvailabilityZone',
        'AvailabilityZoneId',
        'NetworkInterfaces',
        'DisableApiTermination',
        'MetadataOptions',
        'Monitoring',
        'EbsOptimized',
        'CreditSpecification',
        'CpuOptions',
        'HibernationOptions',
        'InstanceInitiatedShutdownBehavior',
        'SourceDestCheck',
        'Tenancy',
        'PlacementGroupName',
        'PrivateIpAddress',
        'PropagateTagsToVolumeOnCreation',
        'AdditionalInfo',
        'Ipv6AddressCount',
        'Ipv6Addresses',
        'PrivateDnsNameOptions',
        'LaunchTemplate',
        'Volumes',
        'LicenseSpecifications',
        'SsmAssociations',
        'Affinity',
        'EnclaveOptions',
        'HostId',
        'HostResourceGroupArn',
        'KernelId',
        'RamdiskId',
      ]),
    ],
    ['AWS::EC2::NetworkAcl', new Set(['VpcId', 'Tags'])],
    [
      'AWS::EC2::NetworkAclEntry',
      new Set([
        'NetworkAclId',
        'RuleNumber',
        'Protocol',
        'RuleAction',
        'Egress',
        'CidrBlock',
        'Ipv6CidrBlock',
        'PortRange',
        'Icmp',
      ]),
    ],
    ['AWS::EC2::SubnetNetworkAclAssociation', new Set(['SubnetId', 'NetworkAclId'])],
  ]);

  /**
   * ModifyVpcAttribute leaves unsent attributes as is, but CloudFormation resets a removed DNS
   * attribute to the VPC default.
   */
  removalDefaults = new Map<string, ReadonlyMap<string, unknown>>([
    [
      'AWS::EC2::VPC',
      new Map<string, unknown>([
        ['EnableDnsHostnames', false],
        ['EnableDnsSupport', true],
      ]),
    ],
    // Reset values for removed properties, as CloudFormation or EC2 defaults them. MetadataOptions
    // / CreditSpecification deliberately get no reset.
    [
      'AWS::EC2::Instance',
      new Map<string, unknown>([
        ['Monitoring', false],
        ['SourceDestCheck', true],
        ['DisableApiTermination', false],
        ['InstanceInitiatedShutdownBehavior', 'stop'],
      ]),
    ],
  ]);

  unhandledByDesign = new Map<string, ReadonlyMap<string, string>>([
    [
      'AWS::EC2::Subnet',
      new Map<string, string>([
        ['EnableLniAtDeviceIndex', 'AWS Outposts-only subnet attribute; Cloud Control applies it'],
        ['OutpostArn', 'AWS Outposts-only create input; Cloud Control applies it'],
      ]),
    ],
    [
      'AWS::EC2::Instance',
      new Map<string, string>([
        [
          'ElasticGpuSpecifications',
          'AWS Elastic GPU end-of-life (announced 2023-11); no replacement API',
        ],
        [
          'ElasticInferenceAccelerators',
          'AWS Elastic Inference end-of-life 2024-04; use AWS Inferentia / Trainium accelerator instance families instead',
        ],
      ]),
    ],
    [
      'AWS::EC2::SecurityGroupIngress',
      new Map<string, string>([
        [
          'GroupName',
          'EC2-Classic-only — use GroupId for VPC security groups (EC2-Classic retired 2022-08-15)',
        ],
        [
          'SourceSecurityGroupName',
          'EC2-Classic-only — use SourceSecurityGroupId for VPC peer security groups (EC2-Classic retired 2022-08-15)',
        ],
      ]),
    ],
    [
      'AWS::EC2::NatGateway',
      new Map<string, string>([
        [
          'MaxDrainDurationSeconds',
          'write-only address-drain timeout with no CreateNatGateway member and no NAT gateway modify API; only ec2:DisassociateNatGatewayAddress / UnassignPrivateNatGatewayAddress accept it, and the cdkd NatGateway update releases only the AvailabilityZoneAddresses of a regional gateway, never the secondary addresses of a zonal one — routed via Cloud Control instead',
        ],
      ]),
    ],
    [
      'AWS::EC2::EIP',
      new Map<string, string>([
        [
          'Address',
          'Bring-your-own-IP: allocating a specific address you own is not yet supported; cdkd allocates an Amazon-owned address',
        ],
        ['IpamPoolId', 'Allocation from an IPAM pool is not yet supported'],
        [
          'TransferAddress',
          'Accepting a transferred Elastic IP is not yet supported (out-of-band EIP transfer flow)',
        ],
      ]),
    ],
  ]);

  readonly awsClients: AwsClients;

  constructor() {
    const awsClients = getAwsClients();
    this.awsClients = awsClients;
    this.ec2Client = awsClients.ec2;
    this.ec2AuthorizeClient = awsClients.ec2SingleSend ?? awsClients.ec2;
  }

  createClient: Promise<EC2Client> | undefined;

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    switch (resourceType) {
      case 'AWS::EC2::VPC':
        return this.createVpc(logicalId, resourceType, properties, context);
      case 'AWS::EC2::Subnet':
        return this.createSubnet(logicalId, resourceType, properties, context);
      case 'AWS::EC2::InternetGateway':
        return this.createInternetGateway(logicalId, resourceType, properties, context);
      case 'AWS::EC2::EIP':
        return this.createEip(logicalId, resourceType, properties, context);
      case 'AWS::EC2::VPCGatewayAttachment':
        return this.createVpcGatewayAttachment(logicalId, resourceType, properties, context);
      case 'AWS::EC2::NatGateway':
        return this.createNatGateway(logicalId, resourceType, properties, context);
      case 'AWS::EC2::RouteTable':
        return this.createRouteTable(logicalId, resourceType, properties, context);
      case 'AWS::EC2::Route':
        await this.refuseForeignRoute(logicalId, resourceType, properties, context);
        return this.createRoute(
          logicalId,
          resourceType,
          properties,
          stateReplayRefusalSink(this.logger, context),
          context?.maskSecrets
        );
      case 'AWS::EC2::SubnetRouteTableAssociation':
        return this.createSubnetRouteTableAssociation(logicalId, resourceType, properties, context);
      case 'AWS::EC2::SecurityGroup':
        return this.createSecurityGroup(logicalId, resourceType, properties, context);
      case 'AWS::EC2::SecurityGroupIngress':
        return this.createSecurityGroupIngress(
          logicalId,
          resourceType,
          properties,
          stateReplayRefusalSink(this.logger, context),
          context?.maskSecrets,
          context?.replayingState === true
        );
      case 'AWS::EC2::Instance':
        return this.createInstance(logicalId, resourceType, properties, context);
      case 'AWS::EC2::NetworkAcl':
        return this.createNetworkAcl(logicalId, resourceType, properties, context);
      case 'AWS::EC2::NetworkAclEntry':
        return this.createNetworkAclEntry(logicalId, resourceType, properties, context);
      case 'AWS::EC2::SubnetNetworkAclAssociation':
        return this.createSubnetNetworkAclAssociation(logicalId, resourceType, properties, context);
      default:
        throw new ProvisioningError(
          `Unsupported resource type: ${resourceType}`,
          resourceType,
          logicalId
        );
    }
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    properties = withRemovalDefaults(
      this.removalDefaults,
      resourceType,
      properties,
      previousProperties,
      context
    );
    try {
      return await this.applyUpdate(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context
      );
    } catch (error) {
      if (error instanceof CdkdError) throw error;
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update EC2 resource ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    switch (resourceType) {
      case 'AWS::EC2::VPC':
        return this.deleteVpc(logicalId, physicalId, resourceType, context, properties);
      case 'AWS::EC2::Subnet':
        return this.deleteSubnet(logicalId, physicalId, resourceType, context, properties);
      case 'AWS::EC2::InternetGateway':
        return this.deleteInternetGateway(logicalId, physicalId, resourceType, context);
      case 'AWS::EC2::EIP':
        return this.deleteEip(logicalId, physicalId, resourceType, context, properties);
      case 'AWS::EC2::VPCGatewayAttachment':
        return this.deleteVpcGatewayAttachment(
          logicalId,
          physicalId,
          resourceType,
          properties,
          context
        );
      case 'AWS::EC2::NatGateway':
        return this.deleteNatGateway(logicalId, physicalId, resourceType, context);
      case 'AWS::EC2::RouteTable':
        return this.deleteRouteTable(logicalId, physicalId, resourceType, context);
      case 'AWS::EC2::Route':
        return this.deleteRoute(logicalId, physicalId, resourceType, context);
      case 'AWS::EC2::SubnetRouteTableAssociation':
        return this.deleteSubnetRouteTableAssociation(logicalId, physicalId, resourceType, context);
      case 'AWS::EC2::SecurityGroup':
        return this.deleteSecurityGroup(logicalId, physicalId, resourceType, context);
      case 'AWS::EC2::SecurityGroupIngress':
        return this.deleteSecurityGroupIngress(
          logicalId,
          physicalId,
          resourceType,
          properties,
          context
        );
      case 'AWS::EC2::Instance':
        return this.deleteInstance(logicalId, physicalId, resourceType, context, properties);
      case 'AWS::EC2::NetworkAcl':
        return this.deleteNetworkAcl(logicalId, physicalId, resourceType, context);
      case 'AWS::EC2::NetworkAclEntry':
        return this.deleteNetworkAclEntry(logicalId, physicalId, resourceType, context);
      case 'AWS::EC2::SubnetNetworkAclAssociation':
        return this.deleteSubnetNetworkAclAssociation(
          logicalId,
          physicalId,
          resourceType,
          properties,
          context
        );
      default:
        throw new ProvisioningError(
          `Unsupported resource type: ${resourceType}`,
          resourceType,
          logicalId,
          physicalId
        );
    }
  }

  async getAttribute(
    physicalId: string,
    resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    switch (resourceType) {
      case 'AWS::EC2::VPC':
        return this.getVpcAttribute(physicalId, attributeName);
      case 'AWS::EC2::Subnet':
        return this.getSubnetAttribute(physicalId, attributeName);
      case 'AWS::EC2::SecurityGroup':
        return this.getSecurityGroupAttribute(physicalId, attributeName);
      case 'AWS::EC2::Instance':
        return this.getInstanceAttribute(physicalId, attributeName);
      case 'AWS::EC2::EIP':
        return this.getEipAttribute(physicalId, attributeName);
      case 'AWS::EC2::NatGateway':
        return this.getNatGatewayAttribute(physicalId, attributeName);
      default:
        return undefined;
    }
  }

  /**
   * Only AWS-generated ids are identities (a public IP can be reissued). Distinct ids are
   * 'different' only if the record's resource reads back live.
   */
  async isSameResource(
    journaledPhysicalId: string,
    record: { physicalId: string },
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<ResourceIdentityVerdict> {
    let read: (id: string) => Promise<string | undefined>;
    let identity: (physicalId: string) => string | undefined;
    if (resourceType === 'AWS::EC2::NatGateway') {
      identity = (id) => generatedIdIdentity(NAT_GATEWAY_ID_PATTERN, id);
      read = (id) => this.readNatGatewayIdIfLive(id);
    } else if (resourceType === 'AWS::EC2::EIP') {
      identity = eipAllocationIdentity;
      read = (id) => this.readEipAllocationIdIfExists(id);
    } else if (resourceType === 'AWS::EC2::Instance') {
      identity = (id) => generatedIdIdentity(INSTANCE_ID_PATTERN, id);
      read = (id) => this.readInstanceIdIfLive(id);
    } else if (resourceType === 'AWS::EC2::VPC') {
      identity = (id) => generatedIdIdentity(VPC_ID_PATTERN, id);
      read = (id) => this.readVpcIdIfLive(id);
    } else if (resourceType === 'AWS::EC2::Subnet') {
      identity = (id) => generatedIdIdentity(SUBNET_ID_PATTERN, id);
      read = (id) => this.readSubnetIdIfLive(id);
    } else if (resourceType === 'AWS::EC2::SecurityGroup') {
      identity = (id) => generatedIdIdentity(SECURITY_GROUP_ID_PATTERN, id);
      read = (id) => this.readSecurityGroupIdIfExists(id);
    } else {
      return 'unknown';
    }
    const journaledId = identity(journaledPhysicalId);
    const recordId = identity(record.physicalId);
    if (journaledId === undefined || recordId === undefined) return 'unknown';
    if (journaledId === recordId) return 'same';
    // A bare allocation id is never 'different': holder checks compare id strings and would miss a
    // record of the same address.
    if (resourceType === 'AWS::EC2::EIP' && journaledPhysicalId === journaledId) return 'unknown';
    const clientRegion = await this.ec2Client.config.region();
    if (clientRegion !== context.expectedRegion) return 'unknown';
    if ((await read(recordId)) !== recordId) return 'unknown';
    const journaledLive = await read(journaledId);
    return journaledLive === recordId ? 'same' : 'different';
  }

  readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    return readEc2ResourceAbsence(this.ec2Client, physicalId, resourceType, context.expectedRegion);
  }

  /**
   * Override-only: AWS rejects `aws:` tag writes, so no aws:cdk:path tag exists to look resources
   * up by.
   */
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.knownPhysicalId) {
      return this.verifyExplicit(
        input.logicalId,
        input.resourceType,
        input.knownPhysicalId,
        input.properties ?? {},
        input
      );
    }

    return null;
  }
}

for (const methods of [
  orphansMethods,
  dispatchMethods,
  vpcMethods,
  subnetMethods,
  subnetAttributesMethods,
  igwEipMethods,
  gatewayAttachmentMethods,
  natGatewayMethods,
  routeMethods,
  securityGroupMethods,
  securityGroupMaxRulesMethods,
  securityGroupDefaultEgressMethods,
  sgIngressCreateMethods,
  sgIngressUpdateMethods,
  instanceCreateMethods,
  instanceUpdateMethods,
  instanceUpdateGuardMethods,
  instanceApplyMethods,
  instanceLifecycleMethods,
  instanceBuildMethods,
  instanceSsmMethods,
  instanceEbsOptimizedMethods,
  networkAclMethods,
  tagsErrorsMethods,
  driftMethods,
  readStateMethods,
  readNetworkStateMethods,
  readInstanceStateMethods,
  verifyExplicitMethods,
  readbackKeysMethods,
  createPreflightMethods,
]) {
  for (const [name, value] of Object.entries(methods)) {
    Object.defineProperty(EC2Provider.prototype, name, {
      value,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
}
