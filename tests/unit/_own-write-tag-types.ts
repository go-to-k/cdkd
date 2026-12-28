/** The types whose capture takes the declared tags as written (go-to-k/cdkd#9609). */
type Bag = Record<string, unknown>;

/** Each type's physical id, template and the answer of its describe call for `Tags`. */
export const TYPES: Record<string, { id: string; properties?: Bag; answer: (Tags: Bag[]) => Bag }> = {
  'AWS::EC2::VPC': { id: 'vpc-1', answer: (Tags) => ({ Vpcs: [{ VpcId: 'vpc-1', Tags }] }) },
  'AWS::EC2::Subnet': { id: 'subnet-1', answer: (Tags) => ({ Subnets: [{ SubnetId: 'subnet-1', Tags }] }) },
  'AWS::EC2::InternetGateway': {
    id: 'igw-1',
    answer: (Tags) => ({ InternetGateways: [{ InternetGatewayId: 'igw-1', Tags }] }),
  },
  'AWS::EC2::NatGateway': { id: 'nat-1', answer: (Tags) => ({ NatGateways: [{ NatGatewayId: 'nat-1', Tags }] }) },
  'AWS::EC2::RouteTable': {
    id: 'rtb-1',
    answer: (Tags) => ({ RouteTables: [{ RouteTableId: 'rtb-1', Routes: [], Tags }] }),
  },
  'AWS::EC2::NetworkAcl': {
    id: 'acl-1',
    answer: (Tags) => ({ NetworkAcls: [{ NetworkAclId: 'acl-1', Entries: [], Tags }] }),
  },
  'AWS::EC2::EIP': {
    id: '192.0.2.1|eipalloc-1',
    answer: (Tags) => ({ Addresses: [{ AllocationId: 'eipalloc-1', PublicIp: '192.0.2.1', Domain: 'vpc', Tags }] }),
  },
  'AWS::EC2::SecurityGroup': {
    id: 'sg-1',
    properties: { GroupDescription: 'd', VpcId: 'vpc-1' },
    answer: (Tags) => ({
      SecurityGroups: [
        { GroupId: 'sg-1', GroupName: 'g', Description: 'd', VpcId: 'vpc-1', IpPermissions: [], IpPermissionsEgress: [], Tags },
      ],
    }),
  },
  'AWS::IAM::User': { id: 'user-1', answer: (Tags) => ({ User: { UserName: 'user-1', Path: '/', Tags } }) },
};
