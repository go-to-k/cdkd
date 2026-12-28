import { readFileSync } from 'node:fs';
import { S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { cfnRefValueFromPhysicalId } from '../../../src/deployment/intrinsic-resolver/ref-values.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';

/** One place every service client's calls go through. */
const smithyClient = Object.getPrototypeOf(S3Client.prototype) as {
  send: (command: object) => Promise<unknown>;
};
const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());
const sdkTypes = [...(registry as unknown as { providers: Map<string, unknown> }).providers.keys()];
const read = (path: string): string =>
  readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

type Input = Record<string, any>;
interface Verdict {
  /** Where the form of CloudFormation's physical id comes from. */
  evidence: string;
  cfnId: string;
  /** As import passes them: a `Ref` to an imported resource is already CloudFormation's id. */
  properties?: Input;
  /** The id cdkd records; left out when it is CloudFormation's. */
  records?: string;
  /** A second form, where which one CloudFormation gives is not known. */
  orElse?: { cfnId: string; records: RegExp };
  /** AWS, by command name. It answers only the right address; left out when import asks nothing. */
  aws?: Record<string, (input: Input) => unknown>;
}

const DOCS = "the type's CloudFormation page, Return values";
const MEASURED = 'measured, docs/_generated/ref-segment-coverage.md';
const MIGRATED = 'measured, the migrate-from-cfn integration test';
const ACCOUNT = '123456789012';
const arn = (service: string, rest: string): string => `arn:aws:${service}:us-east-1:${ACCOUNT}:${rest}`;
const has = (list: unknown, value: string): boolean => Array.isArray(list) && list.includes(value);
const when = (ok: boolean, answer: object): object => {
  if (!ok) throw new Error('asked for another resource');
  return answer;
};

const REPOSITORY_ID = '0a1b2c3d-1111-4222-8333-444455556666';
const LISTENER = arn('elasticloadbalancing', 'listener/app/lb/1/2');
const CERTIFICATE = arn('acm', 'certificate/c');
const TOPIC = arn('sns', 'topic');
const QUEUE = `https://sqs.us-east-1.amazonaws.com/${ACCOUNT}/q`;
const BUCKET_ARN = arn('s3tables', 'bucket/b');
const TABLE_ARN = `${BUCKET_ARN}/table/${REPOSITORY_ID}`;
const API_ARN = arn('appsync', 'apis/abc123');
const WEB_ACL_ARN = arn('wafv2', `regional/webacl/acl/${REPOSITORY_ID}`);
const RULE_ARN = arn('events', 'rule/bus/r');
const VECTORS_ARN = arn('s3vectors', 'bucket/vb');
const TRAIL_ARN = arn('cloudtrail', 'trail/t');
const CALLER = { GetCallerIdentity: () => ({ Account: ACCOUNT }) };

/**
 * Every SDK-provider type whose CloudFormation id is not, or may not be, the id cdkd records. A
 * new one fails until its import is checked against the id CloudFormation gives.
 */
const VERDICTS: Readonly<Record<string, Verdict>> = {
  'AWS::ApiGateway::Account': { evidence: DOCS, cfnId: 'mysta-accou-01234b567890example' },
  'AWS::ApiGateway::Authorizer': { evidence: DOCS, cfnId: 'a1b2c3' },
  'AWS::ApiGateway::Deployment': { evidence: DOCS, cfnId: 'd1b2c3' },
  'AWS::ApiGateway::Resource': { evidence: DOCS, cfnId: 'r1b2c3' },
  'AWS::ApiGateway::Stage': { evidence: DOCS, cfnId: 'prod' },
  'AWS::ApiGatewayV2::Authorizer': { evidence: DOCS, cfnId: 'a1b2c3' },
  'AWS::ApiGatewayV2::Integration': { evidence: DOCS, cfnId: 'i1b2c3' },
  'AWS::ApiGatewayV2::Route': { evidence: DOCS, cfnId: 'r1b2c3' },
  'AWS::ApiGatewayV2::Stage': { evidence: DOCS, cfnId: '$default' },
  'AWS::AppConfig::Environment': {
    evidence: MIGRATED,
    cfnId: 'env1234',
    properties: { ApplicationId: 'app1234' },
    records: 'app1234|env1234',
    aws: {
      GetEnvironment: (i) => when(i.ApplicationId === 'app1234' && i.EnvironmentId === 'env1234', {}),
    },
  },
  'AWS::AppSync::ApiKey': {
    evidence: DOCS,
    cfnId: `${API_ARN}/apikeys/da2-key`,
    records: 'abc123|da2-key',
    aws: CALLER,
  },
  'AWS::AppSync::DataSource': {
    evidence: DOCS,
    cfnId: `${API_ARN}/datasources/ds`,
    records: 'abc123|ds',
    aws: CALLER,
  },
  'AWS::AppSync::GraphQLApi': {
    evidence: DOCS,
    cfnId: API_ARN,
    records: 'abc123',
    aws: { GetGraphqlApi: (i) => when(i.apiId === 'abc123', { graphqlApi: { arn: API_ARN } }) },
  },
  'AWS::AppSync::GraphQLSchema': {
    evidence: DOCS,
    cfnId: 'abc123GraphQLSchema',
    records: 'abc123',
  },
  'AWS::AppSync::Resolver': {
    evidence: DOCS,
    cfnId: `${API_ARN}/types/Query/resolvers/get`,
    records: 'abc123|Query|get',
    aws: CALLER,
  },
  'AWS::CloudFormation::WaitCondition': {
    evidence: MEASURED,
    cfnId: `${arn('cloudformation', `stack/S/${REPOSITORY_ID}`)}/${REPOSITORY_ID}/Handle`,
  },
  'AWS::CloudTrail::Trail': {
    evidence: DOCS,
    cfnId: 't',
    aws: { GetTrail: (i) => when(i.Name === 't', { Trail: { Name: 't', TrailARN: TRAIL_ARN } }) },
  },
  'AWS::CloudWatch::AnomalyDetector': {
    evidence: 'measured, issue #8604',
    cfnId: '9C90AC0926DCC4E8BB682BDDBDC45DDC-Average-60-None',
  },
  'AWS::CodeCommit::Repository': {
    evidence: 'measured, issue #9557',
    cfnId: REPOSITORY_ID,
    properties: { RepositoryName: { 'Fn::Join': ['-', ['repo', { Ref: 'P' }]] } },
    records: 'repo-p',
    aws: {
      GetRepository: (i) =>
        when(i.repositoryName === 'repo-p', {
          repositoryMetadata: { repositoryName: 'repo-p', repositoryId: REPOSITORY_ID },
        }),
      ListRepositories: () => ({
        repositories: [{ repositoryName: 'repo-p', repositoryId: REPOSITORY_ID }],
      }),
    },
  },
  'AWS::EC2::EIP': {
    evidence: DOCS,
    cfnId: '203.0.113.5',
    records: '203.0.113.5|eipalloc-0a1',
    aws: {
      DescribeAddresses: (i) =>
        when(has(i.PublicIps, '203.0.113.5'), {
          Addresses: [{ PublicIp: '203.0.113.5', AllocationId: 'eipalloc-0a1' }],
        }),
    },
  },
  'AWS::EC2::NetworkAclEntry': {
    evidence: MEASURED,
    cfnId: 'cdkd-p-AclEn-Ige4PmWgSxQE',
    properties: { NetworkAclId: 'acl-0a1', RuleNumber: 100, Egress: true },
    records: 'acl-0a1|100|true',
    aws: {
      DescribeNetworkAcls: (i) =>
        when(has(i.NetworkAclIds, 'acl-0a1'), {
          NetworkAcls: [{ Entries: [{ RuleNumber: 100, Egress: true }] }],
        }),
    },
  },
  'AWS::EC2::SecurityGroupIngress': {
    evidence: 'issue #1829: the rule id',
    cfnId: 'sgr-0a1',
    records: 'sg-0a1|tcp|443|443',
    aws: {
      DescribeSecurityGroupRules: (i) =>
        when(has(i.SecurityGroupRuleIds, 'sgr-0a1'), {
          SecurityGroupRules: [
            {
              SecurityGroupRuleId: 'sgr-0a1',
              GroupId: 'sg-0a1',
              IpProtocol: 'tcp',
              FromPort: 443,
              ToPort: 443,
              IsEgress: false,
            },
          ],
        }),
    },
  },
  'AWS::EC2::VPCGatewayAttachment': {
    evidence: 'measured, issue #6243',
    cfnId: 'IGW|vpc-0a1',
    properties: { VpcId: 'vpc-0a1', InternetGatewayId: 'igw-0a1' },
    records: 'igw-0a1|vpc-0a1',
    aws: {
      DescribeInternetGateways: (i) =>
        when(has(i.InternetGatewayIds, 'igw-0a1'), {
          InternetGateways: [
            { InternetGatewayId: 'igw-0a1', Attachments: [{ VpcId: 'vpc-0a1', State: 'available' }] },
          ],
        }),
    },
  },
  'AWS::EC2::VPNGatewayRoutePropagation': {
    evidence: MEASURED,
    cfnId: 'Cdkd862-Prop-O4qVCrQREIAT',
    properties: { VpnGatewayId: 'vgw-0a1', RouteTableIds: ['rtb-0a1'] },
    aws: {
      DescribeRouteTables: (i) =>
        when(has(i.RouteTableIds, 'rtb-0a1'), {
          RouteTables: [{ RouteTableId: 'rtb-0a1', PropagatingVgws: [{ GatewayId: 'vgw-0a1' }] }],
        }),
    },
  },
  'AWS::ECS::Service': { evidence: DOCS, cfnId: arn('ecs', 'service/c/s') },
  'AWS::ElasticLoadBalancingV2::ListenerCertificate': {
    evidence: MEASURED,
    cfnId: 'Cdkd8-Liste-WGZJR2DN7VHQ',
    properties: { ListenerArn: LISTENER, Certificates: [{ CertificateArn: CERTIFICATE }] },
    aws: {
      DescribeListenerCertificates: (i) =>
        when(i.ListenerArn === LISTENER, { Certificates: [{ CertificateArn: CERTIFICATE }] }),
    },
  },
  'AWS::EMR::InstanceFleetConfig': {
    evidence: 'measured, issue #9557: the id only, not an import',
    cfnId: 'if-1A2B3C4D5E6F',
    properties: { ClusterId: 'j-2AXXXXXXGAPLF', InstanceFleetType: 'TASK' },
    aws: {
      ListInstanceFleets: (i) =>
        when(i.ClusterId === 'j-2AXXXXXXGAPLF', {
          InstanceFleets: [{ Id: 'if-1A2B3C4D5E6F', InstanceFleetType: 'TASK' }],
        }),
    },
  },
  'AWS::EMR::InstanceGroupConfig': {
    evidence: 'measured, issue #9557: a whole migration',
    cfnId: 'ig-1A2B3C4D5E6F',
    properties: { JobFlowId: 'j-2AXXXXXXGAPLF', InstanceRole: 'TASK' },
    aws: {
      ListInstanceGroups: (i) =>
        when(i.ClusterId === 'j-2AXXXXXXGAPLF', {
          InstanceGroups: [{ Id: 'ig-1A2B3C4D5E6F', InstanceGroupType: 'TASK' }],
        }),
    },
  },
  'AWS::Events::Rule': {
    evidence: MIGRATED,
    cfnId: 'bus|r',
    properties: { EventBusName: 'bus' },
    records: RULE_ARN,
    aws: { DescribeRule: (i) => when(i.Name === 'r' && i.EventBusName === 'bus', { Arn: RULE_ARN }) },
  },
  'AWS::Glue::Connection': {
    evidence: DOCS,
    cfnId: 'conn',
    aws: { GetConnection: (i) => when(i.Name === 'conn', { Connection: { Name: 'conn' } }) },
  },
  'AWS::Glue::Table': {
    evidence: DOCS,
    cfnId: 'table',
    properties: { DatabaseName: 'db', TableInput: {} },
    records: 'db|table',
    aws: {
      GetTable: (i) =>
        when(i.DatabaseName === 'db' && i.Name === 'table', {
          Table: { Name: 'table', DatabaseName: 'db' },
        }),
    },
  },
  'AWS::IAM::Policy': {
    evidence: MEASURED,
    cfnId: 'Cdkd862-Pol-VjlO9Maq72GE',
    properties: { PolicyName: 'P', Roles: ['role'] },
    records: 'P',
    aws: {
      GetRolePolicy: (i) =>
        when(i.RoleName === 'role' && i.PolicyName === 'P', { PolicyDocument: '%7B%7D' }),
    },
  },
  'AWS::IAM::UserToGroupAddition': { evidence: MEASURED, cfnId: 'Cdkd8-Addi-3BB4TEEF1AVR' },
  'AWS::LakeFormation::DataLakeSettings': {
    evidence: 'UNMEASURED: the CatalogId and UniqueId attributes joined, or the CatalogId alone',
    cfnId: `${ACCOUNT}|${REPOSITORY_ID}`,
    orElse: { cfnId: ACCOUNT, records: new RegExp(`^${ACCOUNT}\\|[0-9a-f-]{36}$`) },
    aws: { GetDataLakeSettings: (i) => when(i.CatalogId === ACCOUNT, { DataLakeSettings: {} }) },
  },
  'AWS::Lambda::Permission': { evidence: MIGRATED, cfnId: 'S-RouteHandlerPermission-Ab12Cd34' },
  'AWS::Route53::RecordSet': {
    evidence: DOCS,
    cfnId: 'www.example.com',
    properties: { HostedZoneId: 'Z1', Name: 'www.example.com', Type: 'A' },
    records: 'Z1|www.example.com|A',
    aws: {
      ListResourceRecordSets: (i) =>
        when(i.HostedZoneId === 'Z1', {
          ResourceRecordSets: [
            { Name: 'www.example.com.', Type: 'A', TTL: 60, ResourceRecords: [{ Value: '203.0.113.5' }] },
          ],
        }),
    },
  },
  'AWS::Route53::RecordSetGroup': {
    evidence: DOCS,
    cfnId: 'S-Group-Ab12Cd34',
    properties: {
      HostedZoneId: 'Z1',
      RecordSets: [{ Name: 'www.example.com', Type: 'A', TTL: '60', ResourceRecords: ['203.0.113.5'] }],
    },
    records: 'Z1|S-Group-Ab12Cd34',
    aws: {
      ListResourceRecordSets: (i) =>
        when(i.HostedZoneId === 'Z1', {
          ResourceRecordSets: [
            { Name: 'www.example.com.', Type: 'A', TTL: 60, ResourceRecords: [{ Value: '203.0.113.5' }] },
          ],
        }),
    },
  },
  'AWS::S3Tables::Namespace': {
    evidence: 'measured, issue #6243',
    cfnId: `${BUCKET_ARN}|ns`,
    aws: {
      GetNamespace: (i) => when(i.tableBucketARN === BUCKET_ARN && i.namespace === 'ns', {}),
    },
  },
  'AWS::S3Tables::Table': {
    evidence: 'measured, issue #6243',
    cfnId: TABLE_ARN,
    records: `${BUCKET_ARN}|ns|tbl`,
    aws: {
      GetTable: (i) =>
        when(i.tableArn === TABLE_ARN, { tableARN: TABLE_ARN, namespace: ['ns'], name: 'tbl' }),
    },
  },
  'AWS::S3Vectors::VectorBucket': {
    evidence: DOCS,
    cfnId: VECTORS_ARN,
    records: 'vb',
    aws: {
      GetVectorBucket: (i) =>
        when(i.vectorBucketArn === VECTORS_ARN, {
          vectorBucket: { vectorBucketName: 'vb', vectorBucketArn: VECTORS_ARN },
        }),
    },
  },
  'AWS::SNS::TopicPolicy': { evidence: MIGRATED, cfnId: TOPIC, properties: { Topics: [TOPIC] } },
  'AWS::SQS::QueuePolicy': {
    evidence: MEASURED,
    cfnId: 'Cdkd8625P2-QPol-OnO1ZY07VubD',
    properties: { Queues: [QUEUE] },
    records: QUEUE,
  },
  'AWS::WAFv2::WebACL': {
    evidence: DOCS,
    cfnId: `acl|${REPOSITORY_ID}|REGIONAL`,
    records: WEB_ACL_ARN,
    aws: {
      GetWebACL: (i) =>
        when(i.Name === 'acl' && i.Id === REPOSITORY_ID && i.Scope === 'REGIONAL', {
          WebACL: { ARN: WEB_ACL_ARN, Id: REPOSITORY_ID, Name: 'acl' },
        }),
    },
  },
};

/** cdkd makes its own id for these, so `Ref` does not lead back to CloudFormation's. */
const REF_IS_NOT_THE_CFN_ID: ReadonlySet<string> = new Set([
  'AWS::EC2::NetworkAclEntry',
  'AWS::EC2::SecurityGroupIngress',
  'AWS::IAM::Policy',
  'AWS::SQS::QueuePolicy',
]);

const cases = Object.entries(VERDICTS).flatMap(([type, { orElse, ...verdict }]) => [
  { type, ...verdict },
  ...(orElse ? [{ type, ...verdict, ...orElse }] : []),
]);

describe("import from CloudFormation's physical id", () => {
  afterEach(() => vi.restoreAllMocks());

  it('has a verdict for every type whose Ref is not the id cdkd records', () => {
    const { types } = JSON.parse(read('docs/_generated/ref-segment-coverage.json')) as {
      types: { resourceType: string; tier: number; status: string }[];
    };
    // `compound` and `physical-id`: CloudFormation's id and cdkd's are the same.
    const listed = types
      .filter((row) => row.tier === 1 && !['compound', 'physical-id'].includes(row.status))
      .map((row) => row.resourceType);
    // The generator leaves out a single-field id that `Ref` maps to an attribute.
    const mapped = ['ref-values.ts', 'ref-values/type-refs.ts'].flatMap(
      (file) => read(`src/deployment/intrinsic-resolver/${file}`).match(/AWS::\w+::\w+/g) ?? []
    );
    const population = [...new Set([...listed, ...mapped.filter((type) => sdkTypes.includes(type))])];
    expect(population.length).toBeGreaterThan(35);
    expect(Object.keys(VERDICTS).sort()).toEqual(population.sort());
  });

  it('every SDK provider can import', () => {
    const without = sdkTypes.filter((type) => registry.getProvider(type).import === undefined);
    // Import walks a nested stack itself.
    expect(without).toEqual(['AWS::CloudFormation::Stack']);
  });

  it.each(cases)('$type from $cfnId', async (verdict) => {
    const { type: resourceType, cfnId, properties = {}, records = cfnId, aws = {} } = verdict;
    const asked: string[] = [];
    vi.spyOn(smithyClient, 'send').mockImplementation(async (command) => {
      const name = command.constructor.name.replace(/Command$/, '');
      asked.push(name);
      if (!Object.hasOwn(aws, name)) throw new Error(`unexpected ${name}`);
      return aws[name]!((command as { input: Input }).input);
    });
    const result = await registry.getProvider(resourceType).import!({
      logicalId: 'R',
      resourceType,
      stackName: 'S',
      region: 'us-east-1',
      properties,
      knownPhysicalId: cfnId,
      knownPhysicalIdFromCloudFormation: true,
      cloudFormationDeployedProperties: properties,
    });
    if (typeof records === 'string') expect(result?.physicalId).toBe(records);
    else expect(result?.physicalId).toMatch(records);
    if (verdict.aws === undefined) expect(asked).toEqual([]);
    if (typeof records !== 'string' || REF_IS_NOT_THE_CFN_ID.has(resourceType)) return;
    const bags = [properties, result?.attributes ?? {}];
    expect(
      cfnRefValueFromPhysicalId(resourceType, records, (keys) =>
        bags.flatMap((bag) => keys.map((key) => bag[key])).find((v) => typeof v === 'string')
      )
    ).toBe(cfnId);
  });
});
