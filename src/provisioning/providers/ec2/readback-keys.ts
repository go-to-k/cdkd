import type { EC2Provider } from '../ec2-provider.js';

/** Top-level keys each EC2 type's `readCurrentState` reports whenever AWS has them set. */
// `Tags` is left out of every type read through `readbackEc2Tags`: a capture
// after cdkd's own write omits them when the template declares none, whatever
// AWS holds, so an absence there proves nothing (go-to-k/cdkd#8234).

const READBACK_KEYS: Record<string, readonly string[]> = {
  'AWS::EC2::EIP': ['Domain', 'NetworkBorderGroup', 'PublicIpv4Pool'],
  'AWS::EC2::Instance': [
    'Affinity',
    'AvailabilityZone',
    'AvailabilityZoneId',
    'CpuOptions',
    'CreditSpecification',
    'DisableApiTermination',
    'EbsOptimized',
    'EnclaveOptions',
    'HibernationOptions',
    'HostId',
    'HostResourceGroupArn',
    'IamInstanceProfile',
    'ImageId',
    'InstanceType',
    'KernelId',
    'KeyName',
    'MetadataOptions',
    'Monitoring',
    'PlacementGroupName',
    'PrivateDnsNameOptions',
    'PrivateIpAddress',
    'RamdiskId',
    'SecurityGroupIds',
    'SourceDestCheck',
    'SubnetId',
    'Tags',
    'Tenancy',
  ],
  'AWS::EC2::InternetGateway': [],
  // AllocationId / PrivateIpAddress are template-gated for a regional gateway; the
  // Secondary* keys and AvailabilityZoneAddresses are shaped from the template.
  'AWS::EC2::NatGateway': ['AvailabilityMode', 'ConnectivityType', 'SubnetId', 'VpcId'],
  'AWS::EC2::NetworkAcl': ['VpcId'],
  'AWS::EC2::NetworkAclEntry': [
    'CidrBlock',
    'Egress',
    'Icmp',
    'Ipv6CidrBlock',
    'NetworkAclId',
    'PortRange',
    'Protocol',
    'RuleAction',
    'RuleNumber',
  ],
  'AWS::EC2::Route': [
    'CarrierGatewayId',
    'CoreNetworkArn',
    'DestinationCidrBlock',
    'DestinationIpv6CidrBlock',
    'DestinationPrefixListId',
    'EgressOnlyInternetGatewayId',
    'GatewayId',
    'InstanceId',
    'LocalGatewayId',
    'NatGatewayId',
    'NetworkInterfaceId',
    'OdbNetworkArn',
    'RouteTableId',
    'TransitGatewayId',
    'VpcEndpointId',
    'VpcPeeringConnectionId',
  ],
  'AWS::EC2::RouteTable': ['VpcId'],
  'AWS::EC2::SecurityGroup': [
    'GroupDescription',
    'GroupName',
    'SecurityGroupEgress',
    'SecurityGroupIngress',
    'Tags',
    'VpcId',
  ],
  'AWS::EC2::SecurityGroupIngress': [
    'CidrIp',
    'CidrIpv6',
    'Description',
    'FromPort',
    'GroupId',
    'IpProtocol',
    'SourcePrefixListId',
    'SourceSecurityGroupId',
    'ToPort',
  ],
  'AWS::EC2::Subnet': [
    'AssignIpv6AddressOnCreation',
    'AvailabilityZone',
    'AvailabilityZoneId',
    'CidrBlock',
    'EnableDns64',
    'Ipv6CidrBlock',
    'Ipv6Native',
    'MapPublicIpOnLaunch',
    'PrivateDnsNameOptionsOnLaunch',
    'VpcId',
  ],
  'AWS::EC2::SubnetNetworkAclAssociation': ['NetworkAclId', 'SubnetId'],
  'AWS::EC2::SubnetRouteTableAssociation': ['RouteTableId', 'SubnetId'],
  'AWS::EC2::VPC': [
    'CidrBlock',
    'EnableDnsHostnames',
    'EnableDnsSupport',
    'InstanceTenancy',
    'VpcEncryptionControl',
  ],
  'AWS::EC2::VPCGatewayAttachment': ['InternetGatewayId', 'VpcId', 'VpnGatewayId'],
};

/** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
export function getDriftReadbackKeys(this: EC2Provider, resourceType: string): readonly string[] {
  return READBACK_KEYS[resourceType] ?? [];
}

export const readbackKeysMethods = { getDriftReadbackKeys };
