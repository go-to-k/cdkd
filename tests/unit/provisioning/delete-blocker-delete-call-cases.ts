/**
 * What `delete-blocker-delete-call-7318.test.ts` hands a type's `delete()`
 * where the defaults (physical id `probe-id`, no properties, every read
 * answered from its operation's output schema) do not reach the delete call:
 * a composite id, the property naming the parent, or a read the delete needs
 * populated. Each case is the shape cdkd records for the type.
 */
export interface DeleteCase {
  readonly physicalId?: string;
  readonly properties?: Record<string, unknown>;
  readonly recordedAttributes?: Record<string, unknown>;
  /** Command class name -> its answer, merged over the schema-generated one. */
  readonly responses?: Record<string, Record<string, unknown>>;
}

const ACCOUNT = '123456789012';
const ARN = (svc: string, rest: string): string => `arn:aws:${svc}:us-east-1:${ACCOUNT}:${rest}`;

export const DELETE_CASES: Readonly<Record<string, DeleteCase>> = {
  'AWS::IAM::Policy': { properties: { PolicyName: 'p', Roles: ['r'] } },
  'AWS::IAM::UserToGroupAddition': { properties: { GroupName: 'g', Users: ['u'] } },
  'AWS::RDS::DBProxyTargetGroup': {
    properties: { DBProxyName: 'px', TargetGroupName: 'default', DBInstanceIdentifiers: ['db1'] },
  },
  'AWS::S3::Bucket': { responses: { GetBucketLocationCommand: { LocationConstraint: '' } } },
  'AWS::S3Tables::Namespace': { physicalId: `${ARN('s3tables', 'bucket/b')}|ns` },
  'AWS::S3Tables::Table': { physicalId: `${ARN('s3tables', 'bucket/b')}|ns|t` },
  'AWS::SNS::TopicPolicy': { properties: { Topics: [ARN('sns', 't')], PolicyDocument: {} } },
  'AWS::EC2::VPCGatewayAttachment': { physicalId: 'igw-1|vpc-1' },
  'AWS::EC2::Route': { physicalId: 'rtb-1|0.0.0.0/0' },
  'AWS::EC2::VPNGatewayRoutePropagation': {
    properties: { RouteTableIds: ['rtb-1'], VpnGatewayId: 'vgw-1' },
  },
  'AWS::EC2::SecurityGroupIngress': { physicalId: 'sg-1|tcp|80|80' },
  'AWS::EC2::NetworkAclEntry': { physicalId: 'acl-1|100|false' },
  // Every DescribeNetworkAcls answers the one ACL holding the association, so
  // the default-ACL lookup returns an id to move the subnet to.
  'AWS::EC2::SubnetNetworkAclAssociation': {
    physicalId: 'aclassoc-1',
    properties: { SubnetId: 'subnet-1', NetworkAclId: 'acl-custom' },
    responses: {
      DescribeNetworkAclsCommand: {
        NetworkAcls: [
          {
            NetworkAclId: 'acl-1',
            VpcId: 'vpc-1',
            IsDefault: false,
            Associations: [{ NetworkAclAssociationId: 'aclassoc-1', SubnetId: 'subnet-1' }],
          },
        ],
      },
    },
  },
  'AWS::EMR::InstanceFleetConfig': { properties: { InstanceFleetType: 'TASK', ClusterId: 'j-1' } },
  // Only an entry the record says cdkd added is taken out.
  'AWS::LakeFormation::DataLakeSettings': {
    physicalId: `${ACCOUNT}|main`,
    properties: { Admins: [{ DataLakePrincipalIdentifier: ARN('iam', 'role/r') }] },
    recordedAttributes: {
      'cdkd:AddedSettings': JSON.stringify({ all: { Admins: [ARN('iam', 'role/r')] }, last: {} }),
    },
    responses: {
      GetDataLakeSettingsCommand: {
        DataLakeSettings: {
          DataLakeAdmins: [{ DataLakePrincipalIdentifier: ARN('iam', 'role/r') }],
        },
      },
    },
  },
  'AWS::Lambda::Permission': {
    properties: { FunctionName: 'f', Action: 'lambda:InvokeFunction', Principal: 's3.amazonaws.com' },
  },
  'AWS::Lambda::LayerVersion': { physicalId: ARN('lambda', 'layer:l:1') },
  'AWS::Lambda::Version': { physicalId: ARN('lambda', 'function:f:1') },
  'AWS::Lambda::Alias': { physicalId: ARN('lambda', 'function:f:live') },
  'AWS::Lambda::WebFunctionRevision': { physicalId: ARN('lambda', 'web-function/f/revision/r1') },
  'AWS::Lambda::WebFunctionEndpoint': { physicalId: ARN('lambda', 'web-function/f/endpoint/e1') },
  'AWS::Route53::RecordSet': {
    properties: {
      HostedZoneId: 'Z1',
      Name: 'a.example.com.',
      Type: 'A',
      TTL: '60',
      ResourceRecords: ['192.0.2.1'],
    },
  },
  'AWS::Route53::RecordSetGroup': {
    properties: {
      HostedZoneId: 'Z1',
      RecordSets: [{ Name: 'a.example.com.', Type: 'A', TTL: '60', ResourceRecords: ['192.0.2.1'] }],
    },
  },
  'AWS::ElasticLoadBalancingV2::ListenerRule': {
    physicalId: ARN('elasticloadbalancing', 'listener-rule/app/a/0123456789abcdef/fedcba9876543210/00112233aabbccdd'),
  },
  'AWS::ElasticLoadBalancingV2::ListenerCertificate': {
    properties: {
      ListenerArn: ARN('elasticloadbalancing', 'listener/app/a/b/c'),
      Certificates: [{ CertificateArn: ARN('acm', 'certificate/x') }],
    },
  },
  'AWS::WAFv2::WebACL': { responses: { GetWebACLCommand: { LockToken: 'lock-1' } } },
  // The attachment's keys in the secret: the delete writes the secret back without them.
  'AWS::SecretsManager::SecretTargetAttachment': {
    physicalId: ARN('secretsmanager', 'secret:db-AbCdEf'),
    properties: { TargetType: 'AWS::RDS::DBCluster' },
    responses: {
      GetSecretValueCommand: {
        SecretString: JSON.stringify({ password: 'p', engine: 'postgres', host: 'h', port: 5432, dbClusterIdentifier: 'c' }),
      },
    },
  },
  'AWS::ApiGateway::Authorizer': { properties: { RestApiId: 'api1' } },
  'AWS::ApiGateway::Resource': { properties: { RestApiId: 'api1' } },
  'AWS::ApiGateway::Deployment': { properties: { RestApiId: 'api1' } },
  'AWS::ApiGateway::Stage': { properties: { RestApiId: 'api1' } },
  'AWS::ApiGateway::Method': { physicalId: 'api1|res1|GET' },
  'AWS::ApiGatewayV2::Stage': { properties: { ApiId: 'api1' } },
  'AWS::ApiGatewayV2::Integration': { properties: { ApiId: 'api1' } },
  'AWS::ApiGatewayV2::Route': { properties: { ApiId: 'api1' } },
  'AWS::ApiGatewayV2::Authorizer': { properties: { ApiId: 'api1' } },
  'AWS::AppSync::DataSource': { physicalId: 'api1|ds1' },
  'AWS::AppSync::Resolver': { physicalId: 'api1|Query|f' },
  'AWS::AppSync::ApiKey': { physicalId: 'api1|key1' },
  'AWS::Glue::Table': { physicalId: 'db1|t1', properties: { DatabaseName: 'db1' } },
  'AWS::AppConfig::Environment': { physicalId: 'app1|env1' },
};
