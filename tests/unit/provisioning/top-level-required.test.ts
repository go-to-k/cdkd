/**
 * Pre-flight top-level `required` check (issue #7571).
 *
 * The behaviors every case below varies:
 *
 * - A resource missing a required top-level property is refused, an absent
 *   `Properties` block included.
 * - `{ Ref: AWS::NoValue }`, and an `Fn::If` whose branch selected by this
 *   deploy's condition values is one, count as ABSENT (CloudFormation measured
 *   the same); every other value, any other intrinsic and an `Fn::If` on an
 *   unknown condition are PRESENT.
 * - Only types CloudFormation was measured to enforce are checked at all.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  CFN_ENFORCED_TOP_LEVEL_TYPES,
  buildTopLevelRequiredMessage,
  enforcedTopLevelRequired,
  findTopLevelRequiredViolation,
} from '../../../src/provisioning/top-level-required.js';
import { TOP_LEVEL_REQUIRED } from '../../../src/provisioning/top-level-required.generated.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';

const URL = 'AWS::Lambda::Url';

/**
 * The top-level `required` list of every type enforced before #8082, AS
 * MEASURED (us-east-1, 2026-12-02): #8082's population-wide measurement must
 * keep each, so a regression of the generator or the measurement fails here.
 * Re-measure before updating a row.
 */
const MEASURED_REQUIRED: Record<string, readonly string[]> = {
  'AWS::ApiGateway::Authorizer': ['Name',  'RestApiId',  'Type'],
  'AWS::ApiGateway::Deployment': ['RestApiId'],
  'AWS::ApiGateway::Method': ['HttpMethod',  'ResourceId',  'RestApiId'],
  'AWS::ApiGateway::Resource': ['ParentId',  'PathPart',  'RestApiId'],
  'AWS::ApiGateway::Stage': ['RestApiId'],
  'AWS::ApiGatewayV2::Authorizer': ['ApiId',  'AuthorizerType',  'Name'],
  'AWS::ApiGatewayV2::Integration': ['ApiId',  'IntegrationType'],
  'AWS::ApiGatewayV2::Route': ['ApiId',  'RouteKey'],
  'AWS::ApiGatewayV2::Stage': ['ApiId',  'StageName'],
  'AWS::AppConfig::Environment': ['ApplicationId',  'Name'],
  'AWS::AppSync::ApiKey': ['ApiId'],
  'AWS::AppSync::DataSource': ['ApiId',  'Name',  'Type'],
  'AWS::AppSync::GraphQLApi': ['AuthenticationType',  'Name'],
  'AWS::AppSync::GraphQLSchema': ['ApiId'],
  'AWS::AppSync::Resolver': ['ApiId',  'FieldName',  'TypeName'],
  'AWS::AutoScaling::AutoScalingGroup': ['MaxSize',  'MinSize'],
  'AWS::BedrockAgentCore::Evaluator': ['EvaluatorConfig',  'EvaluatorName',  'Level'],
  'AWS::BedrockAgentCore::Runtime': ['AgentRuntimeArtifact',  'AgentRuntimeName',  'RoleArn'],
  'AWS::CertificateManager::Certificate': ['DomainName'],
  'AWS::CloudFront::CloudFrontOriginAccessIdentity': ['CloudFrontOriginAccessIdentityConfig'],
  'AWS::CloudFront::Distribution': ['DistributionConfig'],
  'AWS::CloudFront::OriginAccessControl': ['OriginAccessControlConfig'],
  'AWS::CloudTrail::Trail': ['IsLogging',  'S3BucketName'],
  'AWS::CodeBuild::Project': ['Artifacts',  'Environment',  'ServiceRole',  'Source'],
  'AWS::CodeCommit::Repository': ['RepositoryName'],
  'AWS::Connect::Instance': ['Attributes',  'IdentityManagementType'],
  'AWS::DocDB::DBInstance': ['DBClusterIdentifier',  'DBInstanceClass'],
  'AWS::DocDB::DBSubnetGroup': ['DBSubnetGroupDescription',  'SubnetIds'],
  'AWS::DynamoDB::GlobalTable': ['Replicas'],
  'AWS::DynamoDB::Table': ['KeySchema'],
  'AWS::EC2::NetworkAcl': ['VpcId'],
  'AWS::EC2::NetworkAclEntry': ['NetworkAclId',  'Protocol',  'RuleAction',  'RuleNumber'],
  'AWS::EC2::Route': ['RouteTableId'],
  'AWS::EC2::RouteTable': ['VpcId'],
  'AWS::EC2::SecurityGroup': ['GroupDescription'],
  'AWS::EC2::SecurityGroupIngress': ['IpProtocol'],
  'AWS::EC2::Subnet': ['VpcId'],
  'AWS::EC2::SubnetNetworkAclAssociation': ['NetworkAclId',  'SubnetId'],
  'AWS::EC2::SubnetRouteTableAssociation': ['RouteTableId',  'SubnetId'],
  'AWS::EC2::VPCEndpoint': ['VpcId'],
  'AWS::EC2::VPCGatewayAttachment': ['VpcId'],
  'AWS::EC2::VPNGatewayRoutePropagation': ['RouteTableIds',  'VpnGatewayId'],
  'AWS::EFS::MountTarget': ['FileSystemId',  'SecurityGroups',  'SubnetId'],
  'AWS::EMR::Cluster': ['Instances', 'JobFlowRole', 'Name', 'ServiceRole'],
  'AWS::EMR::InstanceGroupConfig': ['InstanceCount', 'InstanceRole', 'InstanceType', 'JobFlowId'],
  'AWS::ElastiCache::CacheCluster': ['CacheNodeType',  'Engine',  'NumCacheNodes'],
  'AWS::ElastiCache::SubnetGroup': ['Description',  'SubnetIds'],
  'AWS::Events::Archive': ['SourceArn'],
  'AWS::Events::EventBus': ['Name'],
  'AWS::Glue::Connection': ['CatalogId',  'ConnectionInput'],
  'AWS::Glue::Crawler': ['Role',  'Targets'],
  'AWS::Glue::Database': ['CatalogId',  'DatabaseInput'],
  'AWS::Glue::Job': ['Command',  'Role'],
  'AWS::Glue::SecurityConfiguration': ['EncryptionConfiguration',  'Name'],
  'AWS::Glue::Table': ['CatalogId',  'DatabaseName'],
  'AWS::Glue::Trigger': ['Actions',  'Type'],
  'AWS::IAM::AccessKey': ['UserName'],
  'AWS::IAM::InstanceProfile': ['Roles'],
  'AWS::IAM::ManagedPolicy': ['PolicyDocument'],
  'AWS::IAM::Policy': ['PolicyDocument',  'PolicyName'],
  'AWS::IAM::Role': ['AssumeRolePolicyDocument'],
  'AWS::IAM::UserToGroupAddition': ['GroupName',  'Users'],
  'AWS::KMS::Alias': ['AliasName',  'TargetKeyId'],
  'AWS::Kinesis::StreamConsumer': ['ConsumerName',  'StreamARN'],
  'AWS::Lambda::EventInvokeConfig': ['FunctionName',  'Qualifier'],
  'AWS::Lambda::EventSourceMapping': ['FunctionName'],
  'AWS::Lambda::Function': ['Code',  'Role'],
  'AWS::Lambda::LayerVersion': ['Content'],
  'AWS::Lambda::NetworkConnector': ['Configuration'],
  'AWS::Lambda::Permission': ['Action',  'FunctionName',  'Principal'],
  'AWS::Lambda::Url': ['AuthType',  'TargetFunctionArn'],
  'AWS::Lambda::WebFunctionEndpoint': ['AuthType',  'EndpointName',  'EndpointType',  'FunctionName'],
  'AWS::Lambda::WebFunctionRevision': ['BuildConfig',  'FunctionName',  'ServiceConfig'],
  'AWS::Lightsail::Alarm': ['AlarmName',  'ComparisonOperator',  'EvaluationPeriods',  'MetricName',  'MonitoredResourceName',  'Threshold'],
  'AWS::Logs::Delivery': ['DeliveryDestinationArn',  'DeliverySourceName'],
  'AWS::Logs::DeliveryDestination': ['Name'],
  'AWS::Logs::DeliverySource': ['Name'],
  'AWS::Neptune::DBInstance': ['DBInstanceClass'],
  'AWS::Neptune::DBSubnetGroup': ['DBSubnetGroupDescription',  'SubnetIds'],
  'AWS::Pipes::Pipe': ['RoleArn',  'Source',  'Target'],
  'AWS::RDS::DBProxyEndpoint': ['DBProxyEndpointName',  'DBProxyName',  'VpcSubnetIds'],
  'AWS::RDS::DBSubnetGroup': ['DBSubnetGroupDescription',  'SubnetIds'],
  'AWS::Route53::RecordSet': ['Name',  'Type'],
  'AWS::S3::BucketPolicy': ['Bucket',  'PolicyDocument'],
  'AWS::S3Express::DirectoryBucket': ['DataRedundancy',  'LocationName'],
  'AWS::S3Tables::Namespace': ['Namespace',  'TableBucketARN'],
  'AWS::S3Tables::Table': ['Namespace',  'OpenTableFormat',  'TableBucketARN',  'TableName'],
  'AWS::S3Tables::TableBucket': ['TableBucketName'],
  'AWS::SNS::Subscription': ['Protocol',  'TopicArn'],
  'AWS::SNS::TopicPolicy': ['PolicyDocument',  'Topics'],
  'AWS::SQS::QueuePolicy': ['PolicyDocument',  'Queues'],
  'AWS::SSM::Parameter': ['Type',  'Value'],
  'AWS::Scheduler::Schedule': ['FlexibleTimeWindow',  'ScheduleExpression',  'Target'],
  'AWS::ServiceDiscovery::HttpNamespace': ['Name'],
  'AWS::ServiceDiscovery::PrivateDnsNamespace': ['Name'],
  'AWS::ServiceDiscovery::PublicDnsNamespace': ['Name'],
  'AWS::StepFunctions::StateMachine': ['RoleArn'],
};
const FN = { 'Fn::GetAtt': ['Fn', 'Arn'] };
const NO_VALUE = { Ref: 'AWS::NoValue' };

function missing(
  resourceType: string,
  properties: unknown,
  conditions?: Record<string, boolean>
): readonly string[] | undefined {
  return findTopLevelRequiredViolation(resourceType, properties, conditions)?.missing;
}

describe('findTopLevelRequiredViolation against the shipped table', () => {
  it('refuses a Lambda URL without AuthType (the #7571 public-URL case)', () => {
    expect(missing(URL, { TargetFunctionArn: FN })).toEqual(['AuthType']);
  });

  it('refuses a type CloudFormation refuses only at execution (UserToGroupAddition)', () => {
    expect(missing('AWS::IAM::UserToGroupAddition', { Users: ['u'] })).toEqual(['GroupName']);
  });

  it.each(['GameServerGroupName', 'InstanceDefinitions', 'RoleArn'])(
    'refuses a GameLift GameServerGroup without %s (#8954: cdkd recorded the removal, CloudFormation fails it)',
    (name) => {
      const declared: Record<string, unknown> = {
        GameServerGroupName: 'g',
        InstanceDefinitions: [{ InstanceType: 'c5.large' }],
        RoleArn: 'arn:aws:iam::123456789012:role/r',
      };
      const type = 'AWS::GameLift::GameServerGroup';
      expect(findTopLevelRequiredViolation(type, declared, undefined)).toBeUndefined();
      delete declared[name];
      expect(findTopLevelRequiredViolation(type, declared, undefined)?.missing).toEqual([name]);
    }
  );

  it('refuses an EMR InstanceGroupConfig without InstanceCount (#7538: cdkd scaled the group to 0)', () => {
    expect(
      missing('AWS::EMR::InstanceGroupConfig', {
        JobFlowId: 'j-1',
        InstanceRole: 'TASK',
        InstanceType: 'm5.xlarge',
        InstanceCount: NO_VALUE,
      })
    ).toEqual(['InstanceCount']);
  });

  it('refuses an EMR Cluster whose Instances resolves away (#7538: CloudFormation fails it at execution)', () => {
    expect(
      missing('AWS::EMR::Cluster', {
        Name: 'c',
        JobFlowRole: 'profile',
        ServiceRole: 'role',
        Instances: NO_VALUE,
      })
    ).toEqual(['Instances']);
  });

  it('refuses an InstanceProfile without Roles (the #7571 credential-loss case)', () => {
    expect(missing('AWS::IAM::InstanceProfile', { Path: '/' })).toEqual(['Roles']);
  });

  it('names every missing property, sorted, and treats an absent Properties block as empty', () => {
    expect(missing(URL, {})).toEqual(['AuthType', 'TargetFunctionArn']);
    expect(missing(URL, undefined)).toEqual(['AuthType', 'TargetFunctionArn']);
    expect(missing(URL, null)).toEqual(['AuthType', 'TargetFunctionArn']);
  });

  it('accepts every declared value, falsy literals and intrinsics included', () => {
    for (const value of ['AWS_IAM', '', null, 0, false, { Ref: 'AuthParam' }, { 'Fn::Sub': 'x' }]) {
      expect(missing(URL, { TargetFunctionArn: FN, AuthType: value })).toBeUndefined();
    }
  });

  it('counts { Ref: AWS::NoValue } as absent', () => {
    expect(missing(URL, { TargetFunctionArn: FN, AuthType: NO_VALUE })).toEqual(['AuthType']);
  });

  it('decides an Fn::If by the selected branch: NoValue there is absent, a value is present', () => {
    const authType = { 'Fn::If': ['UseIam', 'AWS_IAM', NO_VALUE] };
    expect(missing(URL, { TargetFunctionArn: FN, AuthType: authType }, { UseIam: false })).toEqual([
      'AuthType',
    ]);
    expect(
      missing(URL, { TargetFunctionArn: FN, AuthType: authType }, { UseIam: true })
    ).toBeUndefined();
  });

  it('walks nested Fn::If branches', () => {
    const authType = { 'Fn::If': ['A', 'NONE', { 'Fn::If': ['B', NO_VALUE, 'AWS_IAM'] }] };
    const props = { TargetFunctionArn: FN, AuthType: authType };
    expect(missing(URL, props, { A: false, B: true })).toEqual(['AuthType']);
    expect(missing(URL, props, { A: false, B: false })).toBeUndefined();
    expect(missing(URL, props, { A: true, B: true })).toBeUndefined();
  });

  it('treats an Fn::If on a condition with no value (or a malformed Fn::If) as present', () => {
    const props = (authType: unknown) => ({ TargetFunctionArn: FN, AuthType: authType });
    expect(missing(URL, props({ 'Fn::If': ['Gone', 'x', NO_VALUE] }), {})).toBeUndefined();
    expect(missing(URL, props({ 'Fn::If': ['Gone', 'x', NO_VALUE] }), undefined)).toBeUndefined();
    expect(missing(URL, props({ 'Fn::If': ['C', NO_VALUE] }), { C: true })).toBeUndefined();
    expect(missing(URL, props({ 'Fn::If': [{ Ref: 'C' }, NO_VALUE, NO_VALUE] }), {})).toBeUndefined();
  });

  it('reads own condition names only: an inherited name is not a condition value', () => {
    const props = { TargetFunctionArn: FN, AuthType: { 'Fn::If': ['toString', NO_VALUE, 'x'] } };
    expect(missing(URL, props, {})).toBeUndefined();
  });

  it('reads own keys only: an inherited property name is not "declared"', () => {
    const bag = Object.create({ AuthType: 'AWS_IAM' }) as Record<string, unknown>;
    bag['TargetFunctionArn'] = FN;
    expect(missing(URL, bag)).toEqual(['AuthType']);
  });

  it('skips a Properties block that is itself an intrinsic, or not an object', () => {
    expect(missing(URL, { 'Fn::If': ['C', {}, {}] }, { C: true })).toBeUndefined();
    expect(missing(URL, ['AuthType'])).toBeUndefined();
    expect(missing(URL, 'x')).toBeUndefined();
  });

  it('never counts a name property cdkd generates (#5095) as missing', () => {
    // Schema-required and CloudFormation-enforced, but cdkd names the resource.
    expect(CFN_ENFORCED_TOP_LEVEL_TYPES.has('AWS::CodeCommit::Repository')).toBe(true);
    expect(missing('AWS::CodeCommit::Repository', { RepositoryDescription: 'd' })).toBeUndefined();
    expect(missing('AWS::IAM::Policy', { PolicyDocument: {} })).toBeUndefined();
    expect(missing('AWS::IAM::Policy', {})).toEqual(['PolicyDocument']);
  });

  it('does not check a type CloudFormation was measured NOT to enforce, nor an unknown type', () => {
    // Accepted by a CREATE change set and not measured at execution (us-east-1).
    expect(CFN_ENFORCED_TOP_LEVEL_TYPES.has('AWS::WAFv2::WebACL')).toBe(false);
    expect(TOP_LEVEL_REQUIRED.has('AWS::WAFv2::WebACL')).toBe(true);
    expect(missing('AWS::WAFv2::WebACL', {})).toBeUndefined();
    expect(missing('Custom::Thing', {})).toBeUndefined();
    // Enforced by CloudFormation, exempted because fixtures deploy without five members.
    expect(CFN_ENFORCED_TOP_LEVEL_TYPES.has('AWS::Lambda::MicrovmImage')).toBe(false);
    expect(missing('AWS::CloudFormation::CustomResource', {})).toBeUndefined();
  });

  it('keeps every type enforced before #8082 enforced, with exactly its measured list', () => {
    for (const [type, list] of Object.entries(MEASURED_REQUIRED)) {
      expect(CFN_ENFORCED_TOP_LEVEL_TYPES.has(type), type).toBe(true);
      expect(enforcedTopLevelRequired(type), `${type}: re-measure the changed list`).toEqual(list);
    }
  });

  it('refuses a ListenerRule without Actions, a type with no schema fixture (#8082)', () => {
    const rule = 'AWS::ElasticLoadBalancingV2::ListenerRule';
    expect(missing(rule, { ListenerArn: 'arn', Conditions: [], Priority: 1 })).toEqual(['Actions']);
    expect(missing(rule, {})).toEqual(['Actions', 'Conditions', 'Priority']);
  });

  it('has a table entry for every enforced type (a rename or removal would silently disable it)', () => {
    const unlisted = [...CFN_ENFORCED_TOP_LEVEL_TYPES].filter((t) => !TOP_LEVEL_REQUIRED.has(t));
    expect(unlisted).toEqual([]);
    expect(CFN_ENFORCED_TOP_LEVEL_TYPES.size).toBeGreaterThanOrEqual(70);
  });
});

describe('findTopLevelRequiredViolation with an explicit list', () => {
  it('returns nothing for an empty list', () => {
    expect(findTopLevelRequiredViolation('AWS::X::Y', {}, undefined, [])).toBeUndefined();
  });
});

describe('buildTopLevelRequiredMessage', () => {
  it('names the resource, type and missing properties', () => {
    expect(buildTopLevelRequiredMessage('Url', { resourceType: URL, missing: ['AuthType'] })).toBe(
      '  - Url (AWS::Lambda::Url): missing required property AuthType'
    );
    expect(
      buildTopLevelRequiredMessage('Url', { resourceType: URL, missing: ['A', 'B'] })
    ).toContain('missing required properties A, B');
  });
});

describe('ProviderRegistry wiring', () => {
  function makeRegistry(): ProviderRegistry {
    const registry = new ProviderRegistry();
    (registry as unknown as { logger: Record<string, unknown> }).logger = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    };
    return registry;
  }

  const url = (logicalId: string, properties: Record<string, unknown> | undefined) => ({
    logicalId,
    resourceType: URL,
    properties,
  });

  it('validateResourceProperties refuses, aggregating every offending resource into ONE error', () => {
    let message = '';
    try {
      makeRegistry().validateResourceProperties([
        url('UrlA', { TargetFunctionArn: FN }),
        url('UrlB', { TargetFunctionArn: FN, AuthType: { 'Fn::If': ['Iam', 'AWS_IAM', NO_VALUE] } }),
        url('UrlOk', { TargetFunctionArn: FN, AuthType: 'AWS_IAM' }),
      ], { Iam: false });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('UrlA (AWS::Lambda::Url): missing required property AuthType');
    expect(message).toContain('UrlB (AWS::Lambda::Url): missing required property AuthType');
    expect(message).not.toContain('UrlOk');
    expect(message).toContain('CloudFormation refuses the same template');
  });

  it('threads the condition values: the same template passes when the branch selects a value', () => {
    expect(() =>
      makeRegistry().validateResourceProperties(
        [url('Url', { TargetFunctionArn: FN, AuthType: { 'Fn::If': ['Iam', 'AWS_IAM', NO_VALUE] } })],
        { Iam: true }
      )
    ).not.toThrow();
  });
});

describe('deploy-flow threading', () => {
  it('validateAndBuildGraph hands this deploy\'s condition values to the property check', async () => {
    const { validateAndBuildGraph } = await import(
      '../../../src/deployment/deploy-engine/deploy-flow/validate.js'
    );
    const registry = new ProviderRegistry();
    (registry as unknown as { logger: Record<string, unknown> }).logger = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    };
    vi.spyOn(registry, 'validateResourceTypes').mockImplementation(() => undefined);
    const engine = {
      providerRegistry: registry,
      logger: { debug: vi.fn() },
      dagBuilder: { buildGraph: vi.fn(), getExecutionLevels: vi.fn(() => []) },
      options: {},
      noEchoRun: { noEchoConditions: undefined as Record<string, boolean> | undefined },
    };
    const effectiveTemplate = {
      Resources: {
        Url: {
          Type: URL,
          Properties: {
            TargetFunctionArn: FN,
            AuthType: { 'Fn::If': ['Iam', 'AWS_IAM', NO_VALUE] },
          },
        },
      },
    };
    const run = (conditions: Record<string, boolean>) => {
      engine.noEchoRun.noEchoConditions = conditions;
      return validateAndBuildGraph(engine as never, {
        currentState: { resources: {} } as never,
        effectiveTemplate: effectiveTemplate as never,
      });
    };
    await expect(run({ Iam: false })).rejects.toThrow(
      /Url \(AWS::Lambda::Url\): missing required property AuthType/
    );
    await expect(run({ Iam: true })).resolves.toBeDefined();
  });
});
