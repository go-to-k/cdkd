/**
 * go-to-k/cdkd#7977: every SDK type whose journaled orphan needs an identity
 * (`orphanDeleteNeedsIdentity`) while its provider reads none
 * (`resourceIdentity`) is classified here, derived from the REAL provider
 * registry:
 *
 * - `read`: the provider's `readResourceAbsence` reads it, behind the region
 *   guard (`readAbsenceInRegion`);
 * - `read-global`: the same with no region guard, for a namespace that is not
 *   regional (the reason is at the provider's site);
 * - `none`: no sound read exists for its physical id, for the reason given;
 *   such an orphan keeps today's "left in AWS" warning.
 *
 * A new provider type in the population fails here until it is classified.
 * The sweep below drives every `read` row through the real provider with the
 * SDK's shared `Client.prototype.send` stubbed: a generic service error must
 * never read as gone (and the read must reach AWS for the row's id form), and
 * a `read` row asked for another region than its client's makes no call.
 * Each provider's own not-found / found / id-form cases are in
 * `tests/unit/provisioning/orphan-absence-*-7977.test.ts`.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vite-plus/test';
import { SQSClient } from '@aws-sdk/client-sqs';
import { orphanDeleteNeedsIdentity } from '../../../src/deployment/rollback-executor/orphan-identity.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { AwsClients, resetAwsClients, setAwsClients } from '../../../src/utils/aws-clients.js';
import { loadProviderRegistries } from '../_provider-registries.js';

type AbsenceClass = 'read' | 'read-global' | 'none';
const ROWS: ReadonlyArray<readonly [string, AbsenceClass, string]> = [
  ['AWS::ApiGateway::Account', 'none', 'per-region singleton under the fixed id ApiGatewayAccount: nothing keyed on an id to read'],
  ['AWS::ApiGateway::Authorizer', 'none', 'physical id is the bare authorizer id; every read needs the RestApiId it omits'],
  ['AWS::ApiGateway::Deployment', 'none', 'physical id is the bare deployment id; every read needs the RestApiId it omits'],
  ['AWS::ApiGateway::Method', 'read', 'GetMethod NotFoundException; id restApiId|resourceId|httpMethod names every parent'],
  ['AWS::ApiGateway::Resource', 'none', 'physical id is the bare resource id; every read needs the RestApiId it omits'],
  ['AWS::ApiGateway::RestApi', 'read', 'GetRestApi NotFoundException; id is the bare restApiId'],
  ['AWS::ApiGateway::Stage', 'none', 'physical id is the bare stage name; every read needs the RestApiId it omits'],
  ['AWS::ApiGatewayV2::Api', 'read', 'GetApi NotFoundException; id is the bare apiId'],
  ['AWS::ApiGatewayV2::Authorizer', 'none', 'physical id is the bare authorizer id; every read needs the ApiId it omits'],
  ['AWS::ApiGatewayV2::Integration', 'none', 'physical id is the bare integration id; every read needs the ApiId it omits'],
  ['AWS::ApiGatewayV2::Route', 'none', 'physical id is the bare route id; every read needs the ApiId it omits'],
  ['AWS::ApiGatewayV2::Stage', 'none', 'physical id is the bare stage name; every read needs the ApiId it omits'],
  ['AWS::AppConfig::Environment', 'read', 'GetEnvironment ResourceNotFoundException; id appId|envId'],
  ['AWS::AppSync::ApiKey', 'read', 'ListApiKeys: only the API\'s own NotFoundException (a segment of the id) settles; a listing miss stays unknown'],
  ['AWS::AppSync::DataSource', 'read', 'GetDataSource NotFoundException; id apiId|name'],
  ['AWS::AppSync::GraphQLSchema', 'read', 'GetGraphqlApi NotFoundException; the schema cannot outlive its API (id = apiId)'],
  ['AWS::AppSync::Resolver', 'read', 'GetResolver NotFoundException; id apiId|typeName|fieldName'],
  ['AWS::AutoScaling::AutoScalingGroup', 'read', 'DescribeAutoScalingGroups with the exact name answered empty with no NextToken'],
  ['AWS::BedrockAgentCore::Browser', 'none', 'create adopts the AWS-managed default browser and delete is a no-op: cdkd never makes one to read'],
  ['AWS::BedrockAgentCore::CodeInterpreter', 'none', 'create adopts the AWS-managed default code interpreter and delete is a no-op: cdkd never makes one to read'],
  ['AWS::BedrockAgentCore::Evaluator', 'read', 'GetEvaluator ResourceNotFoundException; id is the evaluator ARN'],
  ['AWS::BedrockAgentCore::Runtime', 'read', 'GetAgentRuntime ResourceNotFoundException; id is the runtime id'],
  ['AWS::Budgets::Budget', 'read-global', 'DescribeBudget NotFoundException in the caller\'s account; Budgets has one endpoint and an account-wide namespace'],
  ['AWS::CloudFormation::WaitCondition', 'none', 'no AWS resource: the id is a cdkd-made string and delete is a no-op'],
  ['AWS::CloudFormation::WaitConditionHandle', 'none', 'no AWS resource of its own: the id is a pre-signed URL into cdkd\'s state bucket'],
  ['AWS::CloudFront::CloudFrontOriginAccessIdentity', 'read-global', 'GetCloudFrontOriginAccessIdentity NoSuchCloudFrontOriginAccessIdentity; CloudFront is a global service'],
  ['AWS::CloudFront::Distribution', 'read-global', 'GetDistribution NoSuchDistribution; CloudFront is a global service'],
  ['AWS::CloudFront::OriginAccessControl', 'read-global', 'GetOriginAccessControl NoSuchOriginAccessControl; CloudFront is a global service'],
  ['AWS::CloudTrail::Trail', 'read', 'GetTrail TrailNotFoundException; id is the trail ARN in its home region'],
  ['AWS::CloudWatch::Alarm', 'read', 'DescribeAlarms with the exact AlarmNames, both alarm types, answered empty'],
  ['AWS::CloudWatch::AnomalyDetector', 'none', 'physical id is a lossy descriptor (unescaped , and =); no read is keyed on it'],
  ['AWS::CodeBuild::Project', 'read', 'BatchGetProjects with the exact name, answered in projectsNotFound'],
  ['AWS::CodeCommit::Repository', 'read', 'GetRepository RepositoryDoesNotExistException; id is the name'],
  ['AWS::Connect::Instance', 'read', 'DescribeInstance ResourceNotFoundException; id is the instance ARN'],
  ['AWS::DLM::LifecyclePolicy', 'read', 'GetLifecyclePolicy ResourceNotFoundException; id policy-'],
  ['AWS::DocDB::DBSubnetGroup', 'read', 'DescribeDBSubnetGroups DBSubnetGroupNotFoundFault; id is the name'],
  ['AWS::EC2::InternetGateway', 'read', 'DescribeInternetGateways InvalidInternetGatewayID.NotFound; id igw-'],
  ['AWS::EC2::NetworkAcl', 'read', 'DescribeNetworkAcls InvalidNetworkAclID.NotFound; id acl-'],
  ['AWS::EC2::NetworkAclEntry', 'read', 'DescribeNetworkAcls on the id\'s ACL: ACL not found, or no entry with the id\'s rule number and direction'],
  ['AWS::EC2::Route', 'read', 'DescribeRouteTables on the id\'s table: table not found, or no route with the id\'s destination'],
  ['AWS::EC2::RouteTable', 'read', 'DescribeRouteTables InvalidRouteTableID.NotFound; id rtb-'],
  ['AWS::EC2::SecurityGroupIngress', 'read', 'DescribeSecurityGroups on the id\'s group: group not found, or no rule with the id\'s protocol and ports'],
  ['AWS::EC2::SubnetNetworkAclAssociation', 'read', 'exact association-id filter answered empty with no NextToken'],
  ['AWS::EC2::SubnetRouteTableAssociation', 'read', 'exact association-id filter answered empty with no NextToken, or disassociated'],
  ['AWS::EC2::TransitGatewayMeteringPolicy', 'read', 'DescribeTransitGatewayMeteringPolicies not found, empty, or deleted; id tgw-mp-'],
  ['AWS::EC2::VPCEndpoint', 'read', 'DescribeVpcEndpoints not found, empty, or deleted; id vpce-'],
  ['AWS::EC2::VPCGatewayAttachment', 'read', 'the id\'s gateway not found, deleted, or holding no live attachment to the id\'s VPC'],
  ['AWS::EC2::VPNGatewayRoutePropagation', 'none', 'physical id is a cdkd-made random string; the gateway and route tables are only in properties'],
  ['AWS::ECS::Cluster', 'read', 'DescribeClusters with the name: not found, MISSING, or INACTIVE (ECS keeps a deleted cluster INACTIVE)'],
  ['AWS::ECS::Service', 'read', 'DescribeServices on the cluster and ARN the id names: not found, MISSING, or INACTIVE'],
  ['AWS::ECS::TaskDefinition', 'read', 'DescribeTaskDefinition on the revision ARN: missing, INACTIVE or DELETE_IN_PROGRESS (a deregistered revision is never reused)'],
  ['AWS::EFS::AccessPoint', 'read', 'DescribeAccessPoints AccessPointNotFound, empty, or deleted; id fsap-'],
  ['AWS::ElastiCache::CacheCluster', 'read', 'DescribeCacheClusters CacheClusterNotFoundFault; id is the cluster id'],
  ['AWS::ElastiCache::SubnetGroup', 'read', 'DescribeCacheSubnetGroups CacheSubnetGroupNotFoundFault; id is the name'],
  ['AWS::ElasticLoadBalancingV2::ListenerCertificate', 'none', 'physical id is a cdkd-made random string; the listener is only in properties'],
  ['AWS::ElasticLoadBalancingV2::ListenerRule', 'read', 'DescribeRules RuleNotFoundException; id is the rule ARN (emulator SDK route)'],
  ['AWS::Events::Archive', 'read', 'DescribeArchive ResourceNotFoundException; id is the archive name'],
  ['AWS::Events::EventBus', 'read', 'DescribeEventBus ResourceNotFoundException; id is the bus name'],
  ['AWS::Events::Rule', 'read', 'DescribeRule ResourceNotFoundException; id is the rule ARN, which carries the bus'],
  ['AWS::GameLift::GameServerGroup', 'read', 'DescribeGameServerGroup NotFoundException or status DELETED; id is the group ARN'],
  ['AWS::Glue::Connection', 'none', 'physical id is the bare name; the CatalogId it may live in is not in it'],
  ['AWS::Glue::Crawler', 'read', 'GetCrawler EntityNotFoundException; id is the name'],
  ['AWS::Glue::Database', 'none', 'physical id is the bare name; the CatalogId it may live in is not in it'],
  ['AWS::Glue::Job', 'read', 'GetJob EntityNotFoundException; id is the name'],
  ['AWS::Glue::SecurityConfiguration', 'read', 'GetSecurityConfiguration EntityNotFoundException; id is the name'],
  ['AWS::Glue::Table', 'none', 'physical id db|table omits the CatalogId it may live in'],
  ['AWS::Glue::Trigger', 'read', 'GetTrigger EntityNotFoundException; id is the name'],
  ['AWS::Glue::Workflow', 'read', 'GetWorkflow EntityNotFoundException; id is the name'],
  ['AWS::IAM::Policy', 'none', 'physical id is the bare policy name; the role, group or user an inline policy read needs is not in it'],
  ['AWS::KinesisFirehose::DeliveryStream', 'read', 'DescribeDeliveryStream ResourceNotFoundException; id is the name'],
  ['AWS::KMS::Alias', 'read', 'DescribeKey on alias/<name> NotFoundException; an alias always resolves to an existing key'],
  ['AWS::Lambda::EventInvokeConfig', 'read', 'GetFunctionEventInvokeConfig ResourceNotFoundException; id fn|qualifier'],
  ['AWS::Lambda::EventSourceMapping', 'read', 'GetEventSourceMapping ResourceNotFoundException; id is the mapping UUID'],
  ['AWS::Lambda::LayerVersion', 'read', 'GetLayerVersionByArn ResourceNotFoundException; id is the layer version ARN'],
  ['AWS::Lambda::MicrovmImage', 'read', 'GetMicrovmImage ResourceNotFoundException; id is the image ARN'],
  ['AWS::Lambda::NetworkConnector', 'read', 'GetNetworkConnector ResourceNotFoundException; id is the connector ARN'],
  ['AWS::Lambda::Permission', 'none', 'physical id is the bare statement id; the function GetPolicy needs is not in it'],
  ['AWS::Lambda::Version', 'read', 'GetFunctionConfiguration ResourceNotFoundException; id is the version ARN (emulator SDK route)'],
  ['AWS::Lambda::Alias', 'read', 'GetAlias ResourceNotFoundException; id is the alias ARN (emulator SDK route)'],
  ['AWS::Lambda::Url', 'read', 'GetFunctionUrlConfig ResourceNotFoundException; id is the function ARN (a name-form id is not read)'],
  ['AWS::Lambda::WebFunctionEndpoint', 'read', 'GetWebFunctionEndpoint ResourceNotFoundException; id is the endpoint ARN'],
  ['AWS::Lambda::WebFunctionRevision', 'read', 'GetWebFunctionRevision ResourceNotFoundException; id is the revision ARN'],
  ['AWS::Lightsail::Alarm', 'read', 'GetAlarms with the exact alarm name: NotFoundException or an empty list'],
  ['AWS::Logs::Delivery', 'read', 'GetDelivery ResourceNotFoundException; id is the delivery id'],
  ['AWS::Logs::DeliveryDestination', 'read', 'GetDeliveryDestination ResourceNotFoundException; id is the name'],
  ['AWS::Logs::DeliverySource', 'read', 'GetDeliverySource ResourceNotFoundException; id is the name'],
  ['AWS::RDS::DBClusterParameterGroup', 'read', 'DescribeDBClusterParameterGroups DBParameterGroupNotFoundFault; id is the group name (emulator SDK route)'],
  ['AWS::RDS::DBParameterGroup', 'read', 'DescribeDBParameterGroups DBParameterGroupNotFoundFault; id is the group name (emulator SDK route)'],
  ['AWS::RDS::DBProxy', 'read', 'DescribeDBProxies DBProxyNotFoundFault; id is the proxy name'],
  ['AWS::RDS::DBProxyEndpoint', 'read', 'DescribeDBProxyEndpoints DBProxyEndpointNotFoundFault; id is the endpoint name'],
  ['AWS::RDS::DBProxyTargetGroup', 'none', 'physical id is the target group ARN, which names no proxy; every read needs the DBProxyName'],
  ['AWS::Route53::RecordSet', 'read-global', 'the id\'s zone not found, or ListResourceRecordSets positioned at the id\'s name and type lists another first; Route 53 is global'],
  ['AWS::Route53::RecordSetGroup', 'read-global', 'only the id\'s hosted zone not found settles it (the group\'s records are not in the id); Route 53 is global'],
  ['AWS::S3::BucketPolicy', 'read-global', 'GetBucketPolicy NoSuchBucketPolicy or NoSuchBucket; a bucket name is global, and another region\'s or account\'s bucket throws a redirect or AccessDenied'],
  ['AWS::S3Express::DirectoryBucket', 'read', 'HeadBucket NotFound or NoSuchBucket; id name--az--x-s3'],
  ['AWS::S3Tables::Namespace', 'read', 'GetNamespace NotFoundException; id carries the table bucket ARN'],
  ['AWS::S3Tables::Table', 'read', 'GetTable NotFoundException; id carries the table bucket ARN and namespace'],
  ['AWS::S3Tables::TableBucket', 'read', 'GetTableBucket NotFoundException; id is the table bucket ARN in the stack\'s region'],
  ['AWS::S3Vectors::VectorBucket', 'read', 'GetVectorBucket NotFoundException; id is the bucket name'],
  ['AWS::Scheduler::Schedule', 'none', 'physical id is the bare schedule name; the group it lives in is not in it, so a read of the default group could miss it'],
  ['AWS::SecretsManager::Secret', 'read', 'DescribeSecret ResourceNotFoundException; id is the secret ARN (one scheduled for deletion still exists)'],
  ['AWS::SecretsManager::ResourcePolicy', 'read', 'DescribeSecret ResourceNotFoundException; id is the secret ARN the policy is on (emulator SDK route)'],
  ['AWS::SecretsManager::RotationSchedule', 'read', 'DescribeSecret ResourceNotFoundException; id is the secret ARN rotation is set on (emulator SDK route)'],
  ['AWS::SecretsManager::SecretTargetAttachment', 'read', 'DescribeSecret ResourceNotFoundException; id is the secret ARN, whose keys the attachment writes (emulator SDK route)'],
  ['AWS::SNS::Subscription', 'read', 'GetSubscriptionAttributes NotFoundException; id is the subscription ARN (a pending placeholder is not read)'],
  ['AWS::SNS::Topic', 'read', 'GetTopicAttributes NotFoundException; id is the topic ARN in the stack\'s region'],
  ['AWS::SQS::Queue', 'read', 'GetQueueAttributes QueueDoesNotExist; id is the queue URL naming the stack\'s region'],
  ['AWS::SSM::Document', 'read', 'DescribeDocument InvalidDocument; id is the document name'],
  ['AWS::SSM::Parameter', 'read', 'GetParameter ParameterNotFound; id is the parameter name'],
  ['AWS::WAFv2::WebACL', 'read', 'GetWebACL WAFNonexistentItemException on the name, id and scope the ARN carries, in the ARN\'s region'],
];

const R = 'us-east-1';
const A = '123456789012';
const UUID = '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';

/** One physical id per `read` / `read-global` row, in the form its create returns. */
const SAMPLE_IDS: Readonly<Record<string, string>> = {
  'AWS::ApiGateway::RestApi': 'abc123def4',
  'AWS::ApiGateway::Method': 'abc123def4|res123|GET',
  'AWS::ApiGatewayV2::Api': 'abc123def4',
  'AWS::AppSync::GraphQLSchema': 'apiid0123456789',
  'AWS::AppSync::DataSource': 'apiid0123456789|MyDataSource',
  'AWS::AppSync::Resolver': 'apiid0123456789|Query|getItem',
  'AWS::AppSync::ApiKey': 'apiid0123456789|da2-abcdefghijklmnop',
  'AWS::AppConfig::Environment': 'app1234|env5678',
  'AWS::Lambda::EventInvokeConfig': 'my-fn|$LATEST',
  'AWS::Lambda::EventSourceMapping': UUID,
  'AWS::Lambda::LayerVersion': `arn:aws:lambda:${R}:${A}:layer:my-layer:3`,
  'AWS::Lambda::MicrovmImage': `arn:aws:lambda:${R}:${A}:microvm-image:my-image`,
  'AWS::Lambda::NetworkConnector': `arn:aws:lambda:${R}:${A}:network-connector:my-nc`,
  'AWS::Lambda::Version': `arn:aws:lambda:${R}:${A}:function:my-fn:3`,
  'AWS::Lambda::Alias': `arn:aws:lambda:${R}:${A}:function:my-fn:live`,
  'AWS::Lambda::Url': `arn:aws:lambda:${R}:${A}:function:my-fn`,
  'AWS::Lambda::WebFunctionEndpoint': `arn:aws:lambda:${R}:${A}:web-function/web/endpoint/prod`,
  'AWS::Lambda::WebFunctionRevision': `arn:aws:lambda:${R}:${A}:web-function/web/revision/rev-1`,
  'AWS::ElasticLoadBalancingV2::ListenerRule': `arn:aws:elasticloadbalancing:${R}:${A}:listener-rule/app/my-lb/0123456789abcdef/fedcba9876543210/00112233aabbccdd`,
  'AWS::Events::Archive': 'my-archive',
  'AWS::Events::EventBus': 'my-bus',
  'AWS::Events::Rule': `arn:aws:events:${R}:${A}:rule/my-bus/my-rule`,
  'AWS::Glue::Workflow': 'my-workflow',
  'AWS::Glue::Crawler': 'my-crawler',
  'AWS::Glue::Job': 'my-job',
  'AWS::Glue::SecurityConfiguration': 'my-sec-config',
  'AWS::Glue::Trigger': 'my-trigger',
  'AWS::CloudWatch::Alarm': 'my-alarm',
  'AWS::Logs::Delivery': 'abcdEFGH1234',
  'AWS::Logs::DeliveryDestination': 'my-destination',
  'AWS::Logs::DeliverySource': 'my-source',
  'AWS::KinesisFirehose::DeliveryStream': 'my-stream',
  'AWS::CloudTrail::Trail': `arn:aws:cloudtrail:${R}:${A}:trail/my-trail`,
  'AWS::CodeBuild::Project': 'my-project',
  'AWS::CodeCommit::Repository': 'my-repo',
  'AWS::EC2::InternetGateway': 'igw-0123456789abcdef0',
  'AWS::EC2::RouteTable': 'rtb-0123456789abcdef0',
  'AWS::EC2::NetworkAcl': 'acl-0123456789abcdef0',
  'AWS::EC2::Route': 'rtb-0123456789abcdef0|0.0.0.0/0',
  'AWS::EC2::NetworkAclEntry': 'acl-0123456789abcdef0|100|false',
  'AWS::EC2::SecurityGroupIngress': 'sg-0123456789abcdef0|tcp|443|443',
  'AWS::EC2::SubnetRouteTableAssociation': 'rtbassoc-0123456789abcdef0',
  'AWS::EC2::SubnetNetworkAclAssociation': 'aclassoc-0123456789abcdef0',
  'AWS::EC2::VPCGatewayAttachment': 'igw-0123456789abcdef0|vpc-0123456789abcdef0',
  'AWS::EC2::TransitGatewayMeteringPolicy': 'tgw-mp-0123456789abcdef0',
  'AWS::EC2::VPCEndpoint': 'vpce-0123456789abcdef0',
  'AWS::AutoScaling::AutoScalingGroup': 'my-asg',
  'AWS::EFS::AccessPoint': 'fsap-0123456789abcdef0',
  'AWS::ECS::Cluster': 'my-cluster',
  'AWS::ECS::Service': `arn:aws:ecs:${R}:${A}:service/my-cluster/my-svc`,
  'AWS::ECS::TaskDefinition': `arn:aws:ecs:${R}:${A}:task-definition/my-family:3`,
  'AWS::ElastiCache::CacheCluster': 'my-cache',
  'AWS::ElastiCache::SubnetGroup': 'my-subnet-group',
  'AWS::DocDB::DBSubnetGroup': 'my-subnet-group',
  'AWS::CloudFront::Distribution': 'E1ABCDEF234567',
  'AWS::CloudFront::OriginAccessControl': 'E1ABCDEF234567',
  'AWS::CloudFront::CloudFrontOriginAccessIdentity': 'E1ABCDEF234567',
  'AWS::Route53::RecordSet': 'Z0123456789ABCDEFGHIJ|www.example.com|A',
  'AWS::Route53::RecordSetGroup': 'Z0123456789ABCDEFGHIJ|MyStack-MyGroup-ABC123',
  'AWS::S3::BucketPolicy': 'my-bucket',
  'AWS::S3Express::DirectoryBucket': 'my-bucket--use1-az4--x-s3',
  'AWS::S3Tables::TableBucket': `arn:aws:s3tables:${R}:${A}:bucket/my-table-bucket`,
  'AWS::S3Tables::Namespace': `arn:aws:s3tables:${R}:${A}:bucket/my-table-bucket|my_ns`,
  'AWS::S3Tables::Table': `arn:aws:s3tables:${R}:${A}:bucket/my-table-bucket|my_ns|my_table`,
  'AWS::S3Vectors::VectorBucket': 'my-vector-bucket',
  'AWS::Budgets::Budget': 'my-budget',
  'AWS::WAFv2::WebACL': `arn:aws:wafv2:${R}:${A}:regional/webacl/my-acl/abc-123`,
  'AWS::KMS::Alias': 'alias/my-alias',
  'AWS::SNS::Topic': `arn:aws:sns:${R}:${A}:my-topic`,
  'AWS::SNS::Subscription': `arn:aws:sns:${R}:${A}:my-topic:${UUID}`,
  'AWS::SQS::Queue': `https://sqs.${R}.amazonaws.com/${A}/my-queue`,
  'AWS::SSM::Document': 'my-document',
  'AWS::SSM::Parameter': '/my/parameter',
  'AWS::SecretsManager::Secret': `arn:aws:secretsmanager:${R}:${A}:secret:my-secret-AbCdEf`,
  'AWS::SecretsManager::ResourcePolicy': `arn:aws:secretsmanager:${R}:${A}:secret:my-secret-AbCdEf`,
  'AWS::SecretsManager::RotationSchedule': `arn:aws:secretsmanager:${R}:${A}:secret:my-secret-AbCdEf`,
  'AWS::SecretsManager::SecretTargetAttachment': `arn:aws:secretsmanager:${R}:${A}:secret:my-secret-AbCdEf`,
  'AWS::RDS::DBClusterParameterGroup': 'my-group',
  'AWS::RDS::DBParameterGroup': 'my-group',
  'AWS::RDS::DBProxy': 'my-proxy',
  'AWS::RDS::DBProxyEndpoint': 'my-endpoint',
  'AWS::BedrockAgentCore::Evaluator': `arn:aws:bedrock-agentcore:${R}:${A}:evaluator/myEval-AbC123xyz`,
  'AWS::BedrockAgentCore::Runtime': 'myRuntime-AbC123xyz',
  'AWS::Connect::Instance': `arn:aws:connect:${R}:${A}:instance/${UUID}`,
  'AWS::DLM::LifecyclePolicy': 'policy-0123456789abcdef0',
  'AWS::GameLift::GameServerGroup': `arn:aws:gamelift:${R}:${A}:gameservergroup/my-group`,
  'AWS::Lightsail::Alarm': 'my-alarm',
};

// The AWS SDK v3 clients share one `send` (smithy's `Client.prototype`).
let sharedSendOwner: { send: (...args: unknown[]) => unknown } = SQSClient.prototype as never;
while (sharedSendOwner && !Object.prototype.hasOwnProperty.call(sharedSendOwner, 'send')) {
  sharedSendOwner = Object.getPrototypeOf(sharedSendOwner) as never;
}

const savedRegion = process.env['AWS_REGION'];
const registries = new Map<string, ProviderRegistry>();
let population: string[];

beforeAll(() => {
  process.env['AWS_REGION'] = R;
  setAwsClients(new AwsClients({ region: R }));
  const { realAws, emulator } = loadProviderRegistries();
  // Keep the real-AWS route for shared types and include emulator-only routes.
  for (const registry of [emulator, realAws]) {
    for (const type of registry.getRegisteredTypes()) registries.set(type, registry);
  }
  population = [...registries]
    .filter(
      ([type, registry]) =>
        orphanDeleteNeedsIdentity(type) && typeof registry.getProvider(type).resourceIdentity !== 'function'
    )
    .map(([type]) => type)
    .sort();
});

afterAll(() => {
  if (savedRegion === undefined) delete process.env['AWS_REGION'];
  else process.env['AWS_REGION'] = savedRegion;
  resetAwsClients();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const rowOf = new Map(ROWS.map((row) => [row[0], row]));
const readRows = ROWS.filter(([, kind]) => kind !== 'none');

describe('journaled-orphan absence reads: every SDK type without an identity token classified (go-to-k/cdkd#7977)', () => {
  it('classifies exactly the population the real registry derives', () => {
    expect(population.length).toBeGreaterThan(0);
    expect(ROWS.map(([type]) => type).sort()).toEqual(population);
    expect(new Set(ROWS.map(([type]) => type)).size).toBe(ROWS.length);
    for (const [, , reason] of ROWS) expect(reason.trim()).not.toBe('');
  });

  it('gives every read row a provider read and a sample id', () => {
    expect(Object.keys(SAMPLE_IDS).sort()).toEqual(readRows.map(([type]) => type).sort());
    for (const [type, kind] of ROWS) {
      const provider = registries.get(type)!.getProvider(type);
      if (kind !== 'none') expect(typeof provider.readResourceAbsence, type).toBe('function');
    }
  });

  it.each(readRows.map(([type, kind]) => [type, kind] as const))(
    '%s (%s): a generic service error is never gone, and the read reaches AWS for its id form',
    async (type) => {
      const send = vi
        .spyOn(sharedSendOwner, 'send')
        .mockImplementation(() => Promise.reject(Object.assign(new Error('boom'), { name: 'InternalFailure' })));
      const provider = registries.get(type)!.getProvider(type);
      const answer = await provider.readResourceAbsence!(SAMPLE_IDS[type]!, type, { expectedRegion: R }).catch(
        () => 'threw'
      );
      expect(answer).not.toBe(true);
      expect(send).toHaveBeenCalled();
    }
  );

  it.each(readRows.filter(([, kind]) => kind === 'read').map(([type]) => type))(
    '%s: asked for another region than its client’s, it makes no call',
    async (type) => {
      const send = vi.spyOn(sharedSendOwner, 'send').mockImplementation(() =>
        Promise.reject(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }))
      );
      const provider = registries.get(type)!.getProvider(type);
      expect(await provider.readResourceAbsence!(SAMPLE_IDS[type]!, type, { expectedRegion: 'eu-west-3' })).toBeUndefined();
      expect(send).not.toHaveBeenCalled();
    }
  );

  it.each(ROWS.filter(([, kind]) => kind === 'none').map(([type]) => type))(
    '%s (none): the provider asks AWS nothing for it',
    async (type) => {
      const send = vi.spyOn(sharedSendOwner, 'send');
      const provider = registries.get(type)!.getProvider(type);
      if (typeof provider.readResourceAbsence === 'function') {
        for (const id of ['x', 'prod', `arn:aws:${type.split('::')[1]!.toLowerCase()}:${R}:${A}:x/y`]) {
          expect(await provider.readResourceAbsence(id, type, { expectedRegion: R })).toBeUndefined();
        }
      }
      expect(send).not.toHaveBeenCalled();
      expect(rowOf.get(type)?.[2]).toBeTruthy();
    }
  );
});
