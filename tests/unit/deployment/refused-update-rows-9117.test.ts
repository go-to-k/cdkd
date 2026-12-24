/** go-to-k/cdkd#9117: every row refuses at the plan only what the provider refuses before any call. */
import { readFileSync } from 'node:fs';
import { EC2Client } from '@aws-sdk/client-ec2';
import { KMSClient } from '@aws-sdk/client-kms';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { planCannotSettle } from '../../../src/deployment/deploy-engine/deploy-flow/plan-checks.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { REFUSED_IN_PLACE_UPDATES } from '../../../src/deployment/refused-in-place-update-rows.js';
import { findRefusedInPlaceUpdates } from '../../../src/deployment/refused-in-place-updates.js';
import { prepareRemovalForUpdate } from '../../../src/provisioning/update-removal.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';
import { CASES_9113 } from './_refused-update-cases-9113.js';

vi.mock('../../../src/provisioning/describe-type.js', async (original) => ({
  ...(await original<typeof import('../../../src/provisioning/describe-type.js')>()),
  scheduleDescribeType: () => ({
    promise: Promise.reject(new Error('offline')),
    promote: () => undefined,
    cancel: () => false,
  }),
}));

type Bag = Record<string, unknown>;
type Lifted = 'replace' | 'provider' | 'invalid';

interface Case {
  readonly type: string;
  readonly property: string;
  readonly shape: string;
  readonly before: Bag;
  readonly after: Bag;
  /** The nearest change the provider takes. */
  readonly near: Bag;
  readonly nearBefore?: Bag;
  readonly lifted?: Lifted;
  readonly physicalId?: string;
  /** `--replace` lifts the refusal, but the message names a remedy that keeps the resource. */
  readonly keeps?: true;
}

const INSTANCE = 'AWS::EC2::Instance';
const NAT = 'AWS::EC2::NatGateway';
const SUBNET = 'AWS::EC2::Subnet';
const EMR = 'AWS::EMR::Cluster';
const FSX = 'AWS::FSx::FileSystem';
const FIREHOSE = 'AWS::KinesisFirehose::DeliveryStream';
const ESM = 'AWS::Lambda::EventSourceMapping';
const DETECTOR = 'AWS::FraudDetector::Detector';
const INTEGRATION = 'AWS::ApiGatewayV2::Integration';
const SELF = 'SelfManagedKafkaEventSourceConfig';

const row = (type: string, base: Bag, physicalId: string) =>
  (
    property: string,
    shape: string,
    before: Bag,
    after: Bag,
    near: Bag,
    extra: Pick<Case, 'nearBefore' | 'lifted' | 'keeps'> = {}
  ): Case => ({
    type,
    property,
    shape,
    physicalId,
    before: { ...base, ...before },
    after: { ...base, ...after },
    near: { ...base, ...near },
    ...(extra.nearBefore && { nearBefore: { ...base, ...extra.nearBefore } }),
    ...(extra.lifted && { lifted: extra.lifted }),
    ...(extra.keeps && { keeps: extra.keeps }),
  });

const instance = row(INSTANCE, { ImageId: 'ami-1' }, 'i-0123456789abcdef0');
const nat = row(NAT, { SubnetId: 'subnet-1' }, 'nat-1');
const subnet = row(SUBNET, { VpcId: 'vpc-1' }, 'subnet-1');
const emr = row(EMR, { Name: 'n', JobFlowRole: 'j', ServiceRole: 's', ReleaseLabel: 'emr-7.0.0' }, 'j-ABCDEFGHIJKL');
const fsx = (kind: string) => row(FSX, { FileSystemType: kind, SubnetIds: ['subnet-1'] }, 'fs-0123456789abcdef0');
const esm = row(ESM, { FunctionName: 'f' }, '11111111-2222-3333-4444-555555555555');
const rule = { RuleId: 'r', DetectorId: 'd', Expression: '$x > 1', Language: 'DETECTORPL', Outcomes: [{ Name: 'o', Inline: true }] };
const detector = row(DETECTOR, { DetectorId: 'd', Rules: [rule] }, 'arn:aws:frauddetector:us-east-1:123456789012:detector/d');
const variable = (extra: Bag) => ({
  Name: 'v',
  Inline: true,
  DataType: 'STRING',
  DataSource: 'EVENT',
  VariableType: 'FREE_FORM_TEXT',
  ...extra,
});
const eventType = (extra: Bag = {}) => ({
  Name: 'e',
  Inline: true,
  EntityTypes: [{ Name: 't', Inline: true }],
  Labels: [{ Name: 'l', Inline: true }],
  EventVariables: [variable({})],
  ...extra,
});
const mapping = (Ebs: Bag, DeviceName = '/dev/xvda') => ({ DeviceName, Ebs });
const instances = (extra: Bag) => ({ MasterInstanceGroup: { InstanceCount: 1, InstanceType: 'm5.xlarge' }, ...extra });
const S3 = { BucketARN: 'arn:aws:s3:::b', RoleARN: 'arn:aws:iam::123456789012:role/r' };
const DESTINATIONS = [
  'ExtendedS3DestinationConfiguration',
  'S3DestinationConfiguration',
  'HttpEndpointDestinationConfiguration',
  'RedshiftDestinationConfiguration',
  'ElasticsearchDestinationConfiguration',
  'AmazonopensearchserviceDestinationConfiguration',
  'SplunkDestinationConfiguration',
  'AmazonOpenSearchServerlessDestinationConfiguration',
  'IcebergDestinationConfiguration',
];

const CASES: readonly Case[] = [
  row(INTEGRATION, { ApiId: 'api-1', IntegrationType: 'AWS_PROXY' }, 'api-1|i')(
    'IntegrationSubtype',
    'removed',
    { IntegrationSubtype: 'SQS-SendMessage' },
    {},
    { IntegrationUri: 'arn:aws:lambda:us-east-1:123456789012:function:f' },
    { lifted: 'provider' }
  ),
  ...(
    [
      ['ApiType', 'MERGED', 'GRAPHQL'],
      ['Visibility', 'PRIVATE', 'GLOBAL'],
    ] as const
  ).map(([property, value, byDefault]) =>
    row('AWS::AppSync::GraphQLApi', { Name: 'n', AuthenticationType: 'API_KEY' }, 'api')(
      property,
      'removed',
      { [property]: value },
      {},
      {},
      { nearBefore: { [property]: byDefault } }
    )
  ),
  row('AWS::DLM::LifecyclePolicy', { Description: 'd', State: 'ENABLED', ExecutionRoleArn: 'r' }, 'policy-1')(
    'DefaultPolicy',
    'changed',
    { DefaultPolicy: 'VOLUME' },
    { DefaultPolicy: 'INSTANCE' },
    { DefaultPolicy: 'VOLUME', State: 'DISABLED' }
  ),
  instance('InstanceType', 'removed', { InstanceType: 't3.micro' }, {}, { InstanceType: 't3.small' }, { lifted: 'provider' }),
  instance('EbsOptimized', 'removed', { EbsOptimized: true }, {}, { EbsOptimized: false }, { lifted: 'provider' }),
  ...['Affinity', 'HostId', 'KernelId', 'RamdiskId'].map((property) =>
    instance(property, 'removed', { [property]: 'one' }, {}, { [property]: 'two' }, { lifted: 'provider' })
  ),
  instance('Tenancy', 'moved', { Tenancy: 'dedicated' }, { Tenancy: 'host' }, { Tenancy: 'host' }, { nearBefore: {} }),
  instance(
    'BlockDeviceMappings',
    'flag removed',
    { BlockDeviceMappings: [mapping({ VolumeSize: 8, DeleteOnTermination: true })] },
    { BlockDeviceMappings: [mapping({ VolumeSize: 8 })] },
    { BlockDeviceMappings: [mapping({ VolumeSize: 8, DeleteOnTermination: false })] },
    { lifted: 'provider' }
  ),
  instance(
    'PrivateDnsNameOptions',
    'hostname removed',
    { PrivateDnsNameOptions: { HostnameType: 'resource-name', EnableResourceNameDnsARecord: true } },
    { PrivateDnsNameOptions: { EnableResourceNameDnsARecord: true } },
    { PrivateDnsNameOptions: { EnableResourceNameDnsARecord: true } },
    {
      nearBefore: { PrivateDnsNameOptions: { HostnameType: 'ip-name', EnableResourceNameDnsARecord: true } },
      lifted: 'provider',
    }
  ),
  nat('SecondaryAllocationIds', 'added', {}, { SecondaryAllocationIds: ['eipalloc-1'] }, { Tags: [{ Key: 'k', Value: 'v' }] }),
  nat('SecondaryPrivateIpAddresses', 'changed', { SecondaryPrivateIpAddresses: ['10.0.0.9'] }, { SecondaryPrivateIpAddresses: ['10.0.0.8'] }, { SecondaryPrivateIpAddresses: ['10.0.0.9'], Tags: [{ Key: 'k', Value: 'v' }] }),
  nat('SecondaryPrivateIpAddressCount', 'removed', { SecondaryPrivateIpAddressCount: 2 }, {}, { SecondaryPrivateIpAddressCount: 2, Tags: [{ Key: 'k', Value: 'v' }] }),
  nat(
    'AvailabilityZoneAddresses',
    'removed',
    { AvailabilityZoneAddresses: [{ AvailabilityZone: 'us-east-1a', AllocationIds: ['eipalloc-1'] }] },
    {},
    { AvailabilityZoneAddresses: [{ AvailabilityZone: 'us-east-1b', AllocationIds: ['eipalloc-1'] }] },
    { lifted: 'provider' }
  ),
  subnet(
    'Ipv6CidrBlock',
    'changed on an IPv6-only subnet',
    { Ipv6Native: true, Ipv6CidrBlock: '2001:db8::/64' },
    { Ipv6Native: true, Ipv6CidrBlock: '2001:db8:0:1::/64' },
    { CidrBlock: '10.0.0.0/24', Ipv6CidrBlock: '2001:db8:0:1::/64' },
    { nearBefore: { CidrBlock: '10.0.0.0/24', Ipv6CidrBlock: '2001:db8::/64' } }
  ),
  row('AWS::ECS::TaskDefinition', { Family: 'f' }, 'arn:aws:ecs:us-east-1:123456789012:task-definition/f:1')(
    'TrustedExecutionConfiguration',
    'changed',
    { TrustedExecutionConfiguration: { IsolationMode: 'one' } },
    { TrustedExecutionConfiguration: { IsolationMode: 'two' } },
    { TrustedExecutionConfiguration: { IsolationMode: 'one' }, Tags: [{ Key: 'k', Value: 'v' }] }
  ),
  row('AWS::ElasticLoadBalancingV2::TargetGroup', { Name: 'n' }, 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/n/0123456789abcdef')(
    'TargetControlPort',
    'changed',
    { TargetControlPort: 80, HealthCheckPath: '/a' },
    { TargetControlPort: '81', HealthCheckPath: '/a' },
    { TargetControlPort: '80', HealthCheckPath: '/b' }
  ),
  emr('Instances', 'removed', { Instances: instances({}) }, {}, { Instances: instances({ TerminationProtected: true }) }, { nearBefore: { Instances: instances({}) }, lifted: 'invalid' }),
  emr(
    'Instances',
    'instance count removed',
    { Instances: instances({ CoreInstanceGroup: { InstanceType: 'm5.xlarge', InstanceCount: 2 } }) },
    { Instances: instances({ CoreInstanceGroup: { InstanceType: 'm5.xlarge' } }) },
    { Instances: instances({ CoreInstanceGroup: { InstanceType: 'm5.xlarge', InstanceCount: 3 } }) },
    { lifted: 'invalid' }
  ),
  emr(
    'Instances',
    'fleet capacity removed',
    { Instances: { TaskInstanceFleets: [{ Name: 't', TargetOnDemandCapacity: 1, TargetSpotCapacity: 1 }] } },
    { Instances: { TaskInstanceFleets: [{ Name: 't', TargetOnDemandCapacity: 1 }] } },
    { Instances: { TaskInstanceFleets: [{ Name: 't', TargetOnDemandCapacity: 1, TargetSpotCapacity: 0 }] } },
    { keeps: true }
  ),
  detector('EventType', 'renamed', { EventType: eventType() }, { EventType: eventType({ Name: 'f' }) }, { EventType: eventType({ Description: 'new' }) }),
  detector('EventType', 'inline moved', { EventType: { Name: 'e', Inline: false } }, { EventType: eventType() }, { EventType: eventType({ Inline: 'true' }), Description: 'new' }, { nearBefore: { EventType: eventType() } }),
  detector(
    'EventType',
    'a variable retyped',
    { EventType: eventType() },
    { EventType: eventType({ EventVariables: [variable({ DataType: 'INTEGER' })] }) },
    { EventType: eventType({ EventVariables: [variable({ Description: 'new' })] }) }
  ),
  fsx('LUSTRE')(
    'LustreConfiguration',
    'EFA switched',
    { LustreConfiguration: { DeploymentType: 'PERSISTENT_2', EfaEnabled: true, PerUnitStorageThroughput: 125 } },
    { LustreConfiguration: { DeploymentType: 'PERSISTENT_2', EfaEnabled: false, PerUnitStorageThroughput: 125 } },
    { LustreConfiguration: { DeploymentType: 'PERSISTENT_2', EfaEnabled: 'true', PerUnitStorageThroughput: 250 } },
    { nearBefore: { LustreConfiguration: { DeploymentType: 'PERSISTENT_2', EfaEnabled: 'true', PerUnitStorageThroughput: 125 } } }
  ),
  ...(
    [
      ['WINDOWS', 'WindowsConfiguration', { ThroughputCapacity: 32, CopyTagsToBackups: true }, { Aliases: ['a.example.com'] }],
      ['ONTAP', 'OntapConfiguration', { ThroughputCapacity: 128, DeploymentType: 'MULTI_AZ_1' }, {}],
      ['OPENZFS', 'OpenZFSConfiguration', { ThroughputCapacity: 160, DeploymentType: 'MULTI_AZ_1' }, { Options: ['DELETE_CHILD_VOLUMES_AND_SNAPSHOTS'] }],
    ] as const
  ).map(([kind, property, block, exempt]) =>
    fsx(kind)(
      property,
      'removed with a fixed member',
      { [property]: block },
      {},
      { [property]: { ...block, ThroughputCapacity: 512, ...exempt } }
    )
  ),
  row('AWS::GameLift::GameServerGroup', { RoleArn: 'r', LaunchTemplate: { LaunchTemplateId: 'lt-1' }, InstanceDefinitions: [{ InstanceType: 'c5.large' }, { InstanceType: 'c5.xlarge' }] }, 'arn:aws:gamelift:us-east-1:123456789012:gameservergroup/one')(
    'GameServerGroupName',
    'renamed',
    { GameServerGroupName: 'one' },
    { GameServerGroupName: 'two' },
    { GameServerGroupName: 'one', BalancingStrategy: 'SPOT_ONLY' }
  ),
  row('AWS::Glue::SecurityConfiguration', { Name: 'n' }, 'n')(
    'EncryptionConfiguration',
    'changed',
    { EncryptionConfiguration: { S3Encryptions: [{ S3EncryptionMode: 'SSE-S3' }] } },
    { EncryptionConfiguration: { S3Encryptions: [{ S3EncryptionMode: 'DISABLED' }] } },
    { EncryptionConfiguration: { S3Encryptions: [{ S3EncryptionMode: 'SSE-S3' }] } }
  ),
  ...DESTINATIONS.map((property) => {
    const next = property === 'SplunkDestinationConfiguration' ? 'HttpEndpointDestinationConfiguration' : 'SplunkDestinationConfiguration';
    return row(FIREHOSE, { DeliveryStreamName: 'n' }, 'n')(property, 'switched', { [property]: S3 }, { [next]: S3 }, { [property]: { ...S3, Prefix: 'p' } });
  }),
  esm('Queues', 'changed', { Queues: ['one'] }, { Queues: ['two'] }, { Queues: ['one'], BatchSize: 5 }),
  esm('Topics', 'changed', { Topics: ['one'] }, { Topics: ['two'] }, { Topics: ['one'], BatchSize: 5 }),
  esm('Topics', 'removed', { Topics: ['one'] }, {}, { Topics: ['one'], BatchSize: 5 }),
  esm('AmazonManagedKafkaEventSourceConfig', 'removed', { AmazonManagedKafkaEventSourceConfig: { ConsumerGroupId: 'g' } }, {}, {}, {
    nearBefore: { AmazonManagedKafkaEventSourceConfig: { SchemaRegistryConfig: { SchemaRegistryURI: 'u' } } },
  }),
  esm(SELF, 'removed', { [SELF]: { ConsumerGroupId: 'g' } }, {}, { [SELF]: { ConsumerGroupId: 'g' }, BatchSize: 5 }),
  esm(SELF, 'mode changed', { [SELF]: { ConsumptionMode: 'Queue' } }, { [SELF]: { ConsumptionMode: 'Stream' } }, { [SELF]: {} }),
  row('AWS::RDS::DBProxyEndpoint', { DBProxyName: 'p', DBProxyEndpointName: 'e', VpcSubnetIds: ['a'] }, 'e')(
    'TargetRole',
    'removed',
    { TargetRole: 'READ_ONLY' },
    {},
    { TargetRole: 'READ_ONLY', VpcSecurityGroupIds: ['sg-1'] }
  ),
  row('AWS::Scheduler::Schedule', { Name: 'n', ScheduleExpression: 'rate(1 day)', FlexibleTimeWindow: { Mode: 'OFF' }, Target: { Arn: 'a', RoleArn: 'r' } }, 'n')(
    'GroupName',
    'moved',
    { GroupName: 'one' },
    { GroupName: 'two' },
    { GroupName: 'one', State: 'DISABLED' }
  ),
];

const absent = (value: unknown) => ({ 'Fn::If': ['Never', value, { Ref: 'AWS::NoValue' }] });
const spelled = (value: unknown) => ({ 'Fn::If': ['Always', value, { Ref: 'AWS::NoValue' }] });
/** Resolves only during the deploy, so the plan does not know whether it is declared. */
const UNKNOWN = { 'Fn::If': ['Missing', S3, { Ref: 'AWS::NoValue' }] };

const PARAMETERS = { Text: 'two', Number: 81, List: ['b'] };

async function plan(
  type: string,
  before: Bag,
  after: Bag,
  {
    physicalId = 'p',
    others = {},
    records = {},
    attributes = {},
    recorded = {},
  }: { physicalId?: string; others?: Bag; records?: Bag; attributes?: Bag; recorded?: Bag } = {}
) {
  const other = {
    physicalId: 'two',
    resourceType: 'AWS::SQS::Queue',
    properties: {},
    attributes: { Arn: 'two' },
    dependencies: [],
    provisionedBy: 'sdk',
  };
  const record = {
    physicalId,
    resourceType: type,
    properties: before,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
    ...recorded,
  };
  const resources = { R: record, Other: other, ...records } as unknown as Record<string, ResourceState>;
  const state = {
    version: 19,
    stackName: 'S',
    region: 'us-east-1',
    resources,
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const template = {
    Parameters: {
      Text: { Type: 'String' },
      Number: { Type: 'Number' },
      List: { Type: 'CommaDelimitedList' },
    },
    Conditions: { Never: { 'Fn::Equals': ['a', 'b'] }, Always: { 'Fn::Equals': ['a', 'a'] } },
    Resources: {
      R: { Type: type, Properties: after, ...attributes },
      Other: { Type: 'AWS::SQS::Queue', Properties: {} },
      ...others,
    },
  } as unknown as CloudFormationTemplate;
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const changes = await new DiffCalculator().calculateDiff(state, template, (value: unknown) =>
    resolver.resolve(value, { template, resources, parameters: PARAMETERS, conditions: { Never: false, Always: true } } as never)
  );
  return { changes, stateResources: resources, template };
}

const find = (planned: Awaited<ReturnType<typeof plan>>, flags: { replace?: boolean; force?: boolean } = {}) =>
  findRefusedInPlaceUpdates({
    ...planned,
    stackRegion: 'us-east-1',
    routesToCloudControl: () => false,
    cannotSettle: planCannotSettle,
    replace: flags.replace === true,
    forceStatefulRecreation: flags.force === true,
  });

const { realAws } = loadProviderRegistries();
let calls = 0;
const clients = [KMSClient, EC2Client].map(
  (client) => Object.getPrototypeOf(client.prototype) as { send: unknown }
);
const sends = clients.map(({ send }) => send);

beforeAll(() => {
  process.env['AWS_REGION'] = 'us-east-1';
  for (const prototype of clients) {
    prototype.send = async () => {
      calls++;
      throw Object.assign(new Error('AWS was called'), {
        name: 'ValidationException',
        $metadata: { httpStatusCode: 400 },
      });
    };
  }
});
afterAll(() => {
  clients.forEach((prototype, i) => (prototype.send = sends[i]));
});
beforeEach(() => {
  calls = 0;
});

/** The error the provider throws before any AWS call; `undefined` once it calls AWS or succeeds. */
async function providerRefusal(c: Pick<Case, 'type' | 'physicalId'>, before: Bag, after: Bag) {
  const { provider } = realAws.getProviderFor({ resourceType: c.type });
  const { properties, context } = prepareRemovalForUpdate(
    provider,
    c.type,
    structuredClone(after),
    structuredClone(before)
  );
  try {
    await Promise.race([
      provider.update('R', c.physicalId ?? 'p', c.type, properties, structuredClone(before), {
        maskSecrets: (text: string) => text,
        ...context,
      }),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
    return undefined;
  } catch (error) {
    return calls > 0 ? undefined : (error as Error).name;
  }
}

const title = (c: Case): string => `${c.type}#${c.property}: ${c.shape}`;
const NAMED = CASES.map((c) => [title(c), c] as const);

describe('updates refused in place (go-to-k/cdkd#9117)', () => {
  it('covers every row of the table', () => {
    const rows = [...REFUSED_IN_PLACE_UPDATES].flatMap(([type, list]) =>
      list.map(({ property }) => `${type}#${property}`)
    );
    expect(
      [...new Set([...CASES_9113, ...CASES].map((c) => `${c.type}#${c.property}`))].sort()
    ).toEqual([...rows].sort());
  });

  it.each(NAMED)('%s: the plan and the provider refuse it', async (_title, c) => {
    const planned = await plan(c.type, c.before, c.after, { physicalId: c.physicalId });
    expect(planned.changes.get('R')?.propertyChanges?.some((pc) => pc.requiresReplacement)).toBe(false);
    const hits = await find(planned);
    expect(hits.map(({ property }) => property)).toEqual([c.property]);
    expect(await providerRefusal(c, c.before, c.after)).toBe(
      c.lifted === 'provider' ? 'ProvisioningError' : 'ResourceUpdateNotSupportedError'
    );
    expect(hits[0]!.message.includes('--replace')).toBe(c.lifted === undefined && !c.keeps);
    expect(await find(planned, { replace: true, force: true })).toHaveLength(
      c.lifted === undefined ? 0 : 1
    );
  });

  it.each(NAMED)('%s: the nearest change passes both', async (_title, c) => {
    const before = c.nearBefore ?? c.before;
    expect(await find(await plan(c.type, before, c.near, { physicalId: c.physicalId }))).toEqual([]);
    if (JSON.stringify(before) === JSON.stringify(c.near)) return;
    expect(await providerRefusal(c, before, c.near)).toBeUndefined();
  });
});

const VALUE_CASES: ReadonlyArray<readonly [string, string, Bag, Bag, number]> = [
  ['a string from a parameter', 'AWS::Scheduler::Schedule', { GroupName: 'one' }, { GroupName: { Ref: 'Text' } }, 1],
  ['the same string from a parameter', 'AWS::Scheduler::Schedule', { GroupName: 'two', State: 'ENABLED' }, { GroupName: { Ref: 'Text' }, State: 'DISABLED' }, 0],
  ['a string from an attribute', 'AWS::Scheduler::Schedule', { GroupName: 'one' }, { GroupName: { 'Fn::GetAtt': ['Other', 'Arn'] } }, 1],
  ['the same string from an attribute', 'AWS::Scheduler::Schedule', { GroupName: 'two', State: 'ENABLED' }, { GroupName: { 'Fn::GetAtt': ['Other', 'Arn'] }, State: 'DISABLED' }, 0],
  ['a number from a parameter', 'AWS::ElasticLoadBalancingV2::TargetGroup', { TargetControlPort: 80 }, { TargetControlPort: { Ref: 'Number' } }, 1],
  ['the same number from a parameter', 'AWS::ElasticLoadBalancingV2::TargetGroup', { TargetControlPort: '81', HealthCheckPath: '/a' }, { TargetControlPort: { Ref: 'Number' }, HealthCheckPath: '/b' }, 0],
  ['a list from a parameter', ESM, { Queues: ['a'] }, { Queues: { Ref: 'List' } }, 1],
  ['the same list from a parameter', ESM, { Queues: ['b'], BatchSize: 1 }, { Queues: { Ref: 'List' }, BatchSize: 2 }, 0],
  ['a list element from an attribute', ESM, { Topics: ['a'] }, { Topics: [{ 'Fn::GetAtt': ['Other', 'Arn'] }] }, 1],
  ['a nested member from a parameter', 'AWS::ECS::TaskDefinition', { TrustedExecutionConfiguration: { IsolationMode: 'one' } }, { TrustedExecutionConfiguration: { IsolationMode: { Ref: 'Text' } } }, 1],
  ['a member removed through NoValue', INSTANCE, { BlockDeviceMappings: [mapping({ DeleteOnTermination: true, VolumeSize: 8 })] }, { BlockDeviceMappings: [mapping({ DeleteOnTermination: { Ref: 'AWS::NoValue' }, VolumeSize: 8 })] }, 1],
  ['a property removed through NoValue', INSTANCE, { InstanceType: 't3.micro' }, { InstanceType: { Ref: 'AWS::NoValue' } }, 1],
  ['a secret group the record holds as a reference', 'AWS::Scheduler::Schedule', { GroupName: '{{resolve:secretsmanager:s:SecretString:g}}' }, { GroupName: 'two' }, 0],
  ['a secret group removed', 'AWS::Scheduler::Schedule', { GroupName: '{{resolve:secretsmanager:s:SecretString:g}}' }, {}, 1],
  ['a masked value changed', ESM, { Queues: ['***'] }, { Queues: ['b'] }, 0],
  ['another spelling of a port', 'AWS::ElasticLoadBalancingV2::TargetGroup', { TargetControlPort: 80, HealthCheckPath: '/a' }, { TargetControlPort: '080', HealthCheckPath: '/b' }, 0],
  ['another key order', 'AWS::ECS::TaskDefinition', { TrustedExecutionConfiguration: { IsolationMode: 'a', AttestationPolicy: 'b' }, Tags: [] }, { TrustedExecutionConfiguration: { AttestationPolicy: 'b', IsolationMode: 'a' }, Tags: [{ Key: 'k', Value: 'v' }] }, 0],
  ['another spelling of an IPv6 block', SUBNET, { Ipv6Native: true, Ipv6CidrBlock: '2001:db8::/64' }, { Ipv6Native: 'true', Ipv6CidrBlock: '2001:0DB8:0::/64' }, 0],
  ['an IPv6 block removed from an IPv6-only subnet', SUBNET, { Ipv6Native: 'true', Ipv6CidrBlock: '2001:db8::/64' }, { Ipv6Native: 'true' }, 1],
  ['an extended S3 destination turned legacy', FIREHOSE, { ExtendedS3DestinationConfiguration: S3 }, { S3DestinationConfiguration: S3 }, 0],
  ['a switch whose new destination holds a secret', FIREHOSE, { ExtendedS3DestinationConfiguration: S3 }, { HttpEndpointDestinationConfiguration: { EndpointConfiguration: { AccessKey: '{{resolve:secretsmanager:s}}' } } }, 1],
['a fixed ONTAP member removed with a secret password', FSX, { OntapConfiguration: { FsxAdminPassword: '{{resolve:secretsmanager:s}}', DeploymentType: 'MULTI_AZ_1' } }, { StorageCapacity: 1024 }, 1],
  ['only a new ONTAP password', FSX, { OntapConfiguration: { FsxAdminPassword: '{{resolve:secretsmanager:s}}' } }, { OntapConfiguration: { FsxAdminPassword: '{{resolve:secretsmanager:t}}' } }, 0],
  ['a server group that gains a name', 'AWS::GameLift::GameServerGroup', { RoleArn: 'r' }, { RoleArn: 'r', GameServerGroupName: 'two' }, 0],
  ['another subtype', INTEGRATION, { ApiId: 'a', IntegrationSubtype: 'SQS-SendMessage' }, { ApiId: 'a', IntegrationSubtype: 'SQS-DeleteMessage' }, 0],
  ['a changed HTTP endpoint beside an absent S3 destination', FIREHOSE, { HttpEndpointDestinationConfiguration: { RetryOptions: { DurationInSeconds: 60 } } }, { HttpEndpointDestinationConfiguration: { RetryOptions: { DurationInSeconds: 120 } }, ExtendedS3DestinationConfiguration: absent(S3) }, 0],
  ['a subtype removed beside an absent URI', INTEGRATION, { ApiId: 'a', IntegrationSubtype: 'SQS-SendMessage' }, { ApiId: 'a', IntegrationUri: absent('arn') }, 1],
  ['an event type renamed under a detector id from a parameter', DETECTOR, { DetectorId: 'two', Rules: [{ ...rule, DetectorId: 'two' }], EventType: eventType() }, { DetectorId: { Ref: 'Text' }, Rules: [{ ...rule, DetectorId: { Ref: 'Text' } }], EventType: eventType({ Name: 'f' }) }, 1],
  ['a Windows block removed beside an absent Lustre one', FSX, { WindowsConfiguration: { ThroughputCapacity: 32, CopyTagsToBackups: true } }, { StorageCapacity: 1024, LustreConfiguration: absent({ DeploymentType: 'SCRATCH_2' }) }, 1],
  ['a destination left for one the plan cannot tell is declared', FIREHOSE, { ExtendedS3DestinationConfiguration: S3 }, { HttpEndpointDestinationConfiguration: UNKNOWN }, 0],
  ['a default tenancy added', INSTANCE, { ImageId: 'ami-1' }, { ImageId: 'ami-1', Tenancy: 'default' }, 0],
];

describe('which values decide (go-to-k/cdkd#9117)', () => {
  it.each(VALUE_CASES)('%s', async (_name, type, before, after, refused) => {
    expect(await find(await plan(type, before, after))).toHaveLength(refused);
  });

  it('leaves a value another resource of the deploy replaces to the deploy', async () => {
    const group = (Name: string) => ({ Type: 'AWS::Scheduler::ScheduleGroup', Properties: { Name } });
    const planned = await plan(
      'AWS::Scheduler::Schedule',
      { GroupName: 'one' },
      { GroupName: { Ref: 'Group' } },
      {
        others: { Group: group('two') },
        records: {
          Group: {
            physicalId: 'one',
            resourceType: 'AWS::Scheduler::ScheduleGroup',
            properties: { Name: 'one' },
            attributes: {},
            dependencies: [],
            provisionedBy: 'sdk',
          },
        },
      }
    );
    expect(planned.changes.get('R')?.changeType).toBe('UPDATE');
    expect(await find(planned)).toEqual([]);
  });

  it('leaves a property compared with a live read to the deploy', async () => {
    const planned = await plan(ESM, { Topics: ['a'], BatchSize: 1 }, { BatchSize: 2 });
    const change = planned.changes.get('R')!;
    expect(await find(planned)).toHaveLength(1);
    change.propertyChanges = change.propertyChanges!.map((pc) =>
      pc.path === 'Topics' ? { ...pc, unsettled: true as const } : pc
    );
    expect(await find(planned)).toEqual([]);
  });

  it.each(['newValueKnownAfterDeploy', 'inPlacePropagated'] as const)(
    'waits for a sibling with %s',
    async (flag) => {
      const planned = await plan(
        INTEGRATION,
        { ApiId: 'a', IntegrationSubtype: 'SQS-SendMessage' },
        { ApiId: 'a' }
      );
      expect(await find(planned)).toHaveLength(1);
      planned.changes
        .get('R')!
        .propertyChanges!.push({ path: 'IntegrationUri', oldValue: 'x', newValue: undefined, requiresReplacement: false, [flag]: true });
      expect(await find(planned)).toEqual([]);
    }
  );

  const leaves = (value: unknown): string[] =>
    typeof value === 'object' && value !== null
      ? Object.values(value).flatMap(leaves)
      : value === undefined
        ? []
        : [String(value)];
  it.each([...CASES, ...CASES_9113])('$type#$property: prints no value', async (c) => {
    const values = [...leaves(c.before), ...leaves(c.after)];
    expect(values.length).toBeGreaterThan(0);
    const [hit] = await find(await plan(c.type, c.before, c.after));
    const words = new Set(hit!.message.split(/[^\w./:-]+/).map((word) => word.replace(/[.:]$/, '')));
    expect(values.filter((value) => words.has(value) || (value.length > 3 && hit!.message.includes(value)))).toEqual([]);
  });

  it('names an FSx member only when the type has it', async () => {
    const [hit] = await find(
      await plan(FSX, { StorageCapacity: 1 }, { StorageCapacity: 1, LustreConfiguration: { PrivateCustomerName: 'x' } })
    );
    expect(hit!.message).toContain('LustreConfiguration cannot be changed this way');
    expect(hit!.message).not.toContain('PrivateCustomerName');
  });

  it('claims a CloudFormation failure exactly where one was measured', async () => {
    const claimed: string[] = [];
    for (const c of [...CASES, ...CASES_9113]) {
      const [hit] = await find(await plan(c.type, c.before, c.after));
      if (hit!.message.includes('CloudFormation fails')) {
        claimed.push(`${c.type}#${c.property}${'shape' in c ? `: ${c.shape}` : ''}`);
      }
    }
    expect(claimed.sort()).toEqual([
      'AWS::AppSync::GraphQLSchema#ApiId',
      'AWS::DynamoDB::GlobalTable#KeySchema',
      'AWS::EC2::Instance#BlockDeviceMappings: flag removed',
      'AWS::EC2::Instance#EbsOptimized: removed',
      'AWS::EC2::Instance#InstanceType: removed',
      'AWS::EC2::Instance#PrivateDnsNameOptions: hostname removed',
      'AWS::EMR::Cluster#Instances: fleet capacity removed',
      'AWS::Glue::Database#DatabaseInput',
      'AWS::KinesisFirehose::DeliveryStream#HttpEndpointDestinationConfiguration: switched',
      'AWS::KinesisFirehose::DeliveryStream#SplunkDestinationConfiguration: switched',
      'AWS::Lambda::EventSourceMapping#AmazonManagedKafkaEventSourceConfig: removed',
      'AWS::Lambda::EventSourceMapping#SelfManagedKafkaEventSourceConfig: removed',
      'AWS::Lambda::EventSourceMapping#Topics: changed',
    ]);
  });

  it.each([...CASES, ...CASES_9113])(
    '$type#$property: an untouched sibling written as an intrinsic changes nothing',
    async (c) => {
      const before: Bag = c.before;
      const after: Bag = c.after;
      const physicalId = 'physicalId' in c ? c.physicalId : undefined;
      const schema = JSON.parse(
        readFileSync(`tests/fixtures/cfn-schemas/${c.type.replaceAll('::', '-')}.json`, 'utf8')
      ) as { properties: string[] };
      const respelled = Object.fromEntries([
        ...schema.properties
          .filter((name) => !(name in before) && !(name in after))
          .map((name) => [name, absent({ Any: 'value' })]),
        ...Object.entries(after).map(([name, value]) => [
          name,
          JSON.stringify(before[name]) === JSON.stringify(value) ? spelled(value) : value,
        ]),
      ]) as Bag;
      const plain = await find(await plan(c.type, before, after, { physicalId }));
      expect(plain).toHaveLength(1);
      expect(await find(await plan(c.type, before, respelled, { physicalId }))).toEqual(plain);
    }
  );
});

describe('what the message advises (go-to-k/cdkd#9117)', () => {
  const message = async (type: string, before: Bag, after: Bag, extra: Parameters<typeof plan>[3] = {}) =>
    (await find(await plan(type, before, after, extra)))[0]!.message;
  const retain = { attributes: { UpdateReplacePolicy: 'Retain' } };

  it.each(CASES.filter((c) => c.type === ESM))(
    'never replaces beside a kept event source mapping: $property $shape',
    async (c) => {
      expect(await message(c.type, c.before, c.after)).not.toContain('UpdateReplacePolicy');
      const kept = await message(c.type, c.before, c.after, retain);
      expect(kept).toContain('remove UpdateReplacePolicy: Retain and replace');
      expect(kept).toContain('still holds its function and event source');
    }
  );

  it.each([
    [{ AllocationId: 'eipalloc-9' }, true],
    [{}, false],
  ])('a kept NAT gateway with %j blocks a second one: %s', async (base, blocked) => {
    const text = await message(NAT, { ...base, SecondaryPrivateIpAddressCount: 2 }, { ...base }, retain);
    expect(text.includes('still holds its addresses')).toBe(blocked);
  });

  it('says what a new logical ID deletes, or that the old resource is kept', async () => {
    const change = [INSTANCE, { ImageId: 'ami-1', KernelId: 'aki-1' }, { ImageId: 'ami-1' }] as const;
    expect(await message(...change)).toContain(
      'deletes the old resource and the data on its instance store and on volumes with DeleteOnTermination'
    );
    const kept = await message(...change, { recorded: { deletionPolicy: 'Retain' } });
    expect(kept).toContain('the DeletionPolicy keeps the old one');
    expect(kept).not.toContain('deletes');
  });

  it('says a replaced instance loses its data', async () => {
    expect(await message(INSTANCE, { Tenancy: 'dedicated' }, { Tenancy: 'host' })).toContain(
      '--replace, which deletes the old resource and the data on its instance store'
    );
  });

  it.each([
    ['IntegrationSubtype', 'declare an IntegrationUri'],
    ['PrivateDnsNameOptions', 'declare ip-name, which stops and starts the instance'],
    ['Instances', 'Declare Instances.TaskInstanceFleets[0].TargetSpotCapacity (0 for none)'],
  ])('keeps the resource where a declaration can: %s', async (property, advice) => {
    const c = CASES.find((one) => one.property === property && (property !== 'Instances' || one.keeps))!;
    const text = await message(c.type, c.before, c.after);
    expect(text).toContain(advice);
    expect(text).not.toContain('logical ID');
  });
});
