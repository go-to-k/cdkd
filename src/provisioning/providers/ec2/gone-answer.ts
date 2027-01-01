const EIP_CODES = [
  'InvalidAllocationID.NotFound',
  'InvalidAddressID.NotFound',
  'InvalidAddress.NotFound',
];
const VPC_CODES = ['InvalidVpcID.NotFound'];
const IGW_CODES = ['InvalidInternetGatewayID.NotFound'];
const ROUTE_TABLE_CODES = ['InvalidRouteTableID.NotFound', 'InvalidRouteTableId.NotFound'];
const SECURITY_GROUP_CODES = [
  'InvalidGroup.NotFound',
  'InvalidGroupId.NotFound',
  'InvalidSecurityGroupID.NotFound',
];
const NETWORK_ACL_CODES = ['InvalidNetworkAclID.NotFound'];
const ASSOCIATION_CODES = ['InvalidAssociationID.NotFound'];

/** The not-found codes that name the deleted resource itself, or a parent it cannot outlive. */
export const GONE_CODES: Readonly<Record<string, readonly string[]>> = {
  'AWS::EC2::EIP': EIP_CODES,
  'AWS::EC2::Instance': ['InvalidInstanceID.NotFound'],
  'AWS::EC2::InternetGateway': IGW_CODES,
  'AWS::EC2::NatGateway': ['NatGatewayNotFound', 'InvalidNatGatewayID.NotFound'],
  'AWS::EC2::NetworkAcl': NETWORK_ACL_CODES,
  'AWS::EC2::NetworkAclEntry': ['InvalidNetworkAclEntry.NotFound', ...NETWORK_ACL_CODES],
  'AWS::EC2::Route': ['InvalidRoute.NotFound', ...ROUTE_TABLE_CODES],
  'AWS::EC2::RouteTable': ROUTE_TABLE_CODES,
  'AWS::EC2::SecurityGroup': SECURITY_GROUP_CODES,
  'AWS::EC2::SecurityGroupIngress': [
    'InvalidPermission.NotFound',
    'InvalidSecurityGroupRuleId.NotFound',
    // A prefix list cannot be deleted while a rule names it.
    'InvalidPrefixListID.NotFound',
    'InvalidPrefixListId.NotFound',
    ...SECURITY_GROUP_CODES,
  ],
  'AWS::EC2::Subnet': ['InvalidSubnetID.NotFound', 'InvalidSubnetId.NotFound'],
  // Not the ACL's own code: the delete names the ACL the subnet moves to.
  'AWS::EC2::SubnetNetworkAclAssociation': ASSOCIATION_CODES,
  'AWS::EC2::SubnetRouteTableAssociation': [...ASSOCIATION_CODES, ...ROUTE_TABLE_CODES],
  'AWS::EC2::VPC': VPC_CODES,
  'AWS::EC2::VPCGatewayAttachment': [
    ...IGW_CODES,
    ...VPC_CODES,
    'Gateway.NotAttached',
    'InvalidVpnGatewayID.NotFound',
    'InvalidVpnGatewayAttachment.NotFound',
  ],
};

const RESOURCE_ID = /\b[a-z]+-[0-9a-f]{8,}\b/;
const ALL_IDS = new RegExp(RESOURCE_ID, 'g');

/**
 * EC2 can answer a delete with the not-found of another resource: ReleaseAddress names the network
 * interface its former holder just lost, while the address stays allocated.
 */
export function isAboutAnotherResource(
  error: unknown,
  resourceType: string,
  physicalId: string
): boolean {
  return (
    error instanceof Error &&
    error.name.endsWith('.NotFound') &&
    !isGoneAnswer(error, resourceType, physicalId)
  );
}

/** Whether a failed delete call proves that the resource is already gone. */
export function isGoneAnswer(error: unknown, resourceType: string, physicalId: string): boolean {
  if (!(error instanceof Error)) return false;
  if (GONE_CODES[resourceType]?.includes(error.name)) return true;
  // A code the table lacks: the first id of the message is the one that was not found.
  const missing = error.name.endsWith('.NotFound') && RESOURCE_ID.exec(error.message)?.[0];
  return (
    typeof missing === 'string' && (physicalId.match(ALL_IDS) ?? ([] as string[])).includes(missing)
  );
}
