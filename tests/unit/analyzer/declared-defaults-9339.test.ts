import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: () =>
        Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDeniedException' })),
    },
  }),
}));

import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { resolvedCreateOnlyMove } from '../../../src/analyzer/diff-calculator/resolved-create-only-move.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import {
  DECLARED_DEFAULTS,
  namesSameCreateTimeValue,
} from '../../../src/analyzer/replacement-rules/declared-defaults.js';
import { REPLACEMENT_EVIDENCE } from '../../../src/analyzer/replacement-rules/evidence.js';
import { REFUSED_IN_PLACE_UPDATES } from '../../../src/deployment/refused-in-place-update-rows.js';
import { unappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { maskedPropertyFingerprint } from '../../../src/deployment/masked-property-fingerprints.js';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import { EventBridgeRuleProvider } from '../../../src/provisioning/providers/eventbridge-rule-provider.js';
import { scheduleGroupNameOf } from '../../../src/provisioning/providers/scheduler-schedule/group-name.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const RULE = 'AWS::Events::Rule';
const ruleOn = (account: string, bus = '') =>
  `arn:aws:events:us-east-1:${account}:rule/${bus}my-rule`;
const busArn = (account: string, bus: string) =>
  `arn:aws:events:us-east-1:${account}:event-bus/${bus}`;
const A = '111111111111';
const B = '222222222222';

async function verdict(
  type: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  resource: { physicalId?: string; observed?: Record<string, unknown> } = {}
) {
  const changes = await new DiffCalculator().compareProperties(
    type,
    before,
    after,
    undefined,
    resource
  );
  return changes.map((c) => c.requiresReplacement);
}

function stateOf(
  resourceType: string,
  properties: Record<string, unknown>,
  record: Partial<ResourceState> = {}
): StackState {
  return {
    version: 10,
    stackName: 's',
    region: 'us-east-1',
    resources: {
      R: { physicalId: 'p', resourceType, properties: { Other: 'o', ...properties }, ...record },
    },
    outputs: {},
    lastModified: 0,
  } as StackState;
}

const templateOf = (Type: string, Properties: Record<string, unknown>): CloudFormationTemplate => ({
  Resources: { R: { Type, Properties: { Other: 'o', ...Properties } } },
});

async function maskedMove(type: string, property: string) {
  const secret = (name: string) => ({ 'Fn::Sub': `{{resolve:ssm-secure:/${name}}}` });
  const changes = await new DiffCalculator().calculateDiff(
    stateOf(
      type,
      { [property]: '***' },
      { maskedPropertyFingerprints: { [property]: maskedPropertyFingerprint(secret('a')) } }
    ),
    templateOf(type, { [property]: secret('b') }),
    (value) => Promise.resolve(typeof value === 'object' && value !== null && 'Fn::Sub' in value ? '***' : value)
  );
  return changes.get('R')!.propertyChanges![0]!;
}

const CASES = [...DECLARED_DEFAULTS].map(([key, row]) => {
  const [type, property] = key.split('#') as [string, string];
  const other = typeof row.value === 'boolean' ? !row.value : `${row.value}-other`;
  return { key, type, property, value: row.value, other };
});

describe('declaring an AWS default (#9339)', () => {
  it.each(CASES)('$key: naming or dropping the default stays in place', async (c) => {
    expect(await verdict(c.type, {}, { [c.property]: c.value })).toEqual([false]);
    expect(await verdict(c.type, { [c.property]: c.value }, {})).toEqual([false]);
  });

  it.each(CASES)('$key: any other value still replaces', async (c) => {
    expect(await verdict(c.type, {}, { [c.property]: c.other })).toEqual([true]);
    expect(await verdict(c.type, { [c.property]: c.value }, { [c.property]: c.other })).toEqual([
      true,
    ]);
    expect(await verdict(c.type, { [c.property]: c.other }, { [c.property]: c.value })).toEqual([
      true,
    ]);
  });

  it.each(CASES)('$key: a record AWS contradicts is not the default', async (c) => {
    const observed = { observed: { [c.property]: c.other } };
    expect(await verdict(c.type, {}, { [c.property]: c.value }, observed)).toEqual([true]);
    const agreeing = { observed: { [c.property]: c.value } };
    expect(await verdict(c.type, {}, { [c.property]: c.value }, agreeing)).toEqual([false]);
  });

  it.each(CASES)('$key: an unresolved value is not taken for the default', async (c) => {
    expect(await verdict(c.type, {}, { [c.property]: { Ref: 'X' } })).toEqual([true]);
  });

  it.each(CASES)('$key: two masked values are not the same value', async (c) => {
    const { requiresReplacement } = await maskedMove(c.type, c.property);
    expect(requiresReplacement).toBe(true);
  });

  it.each(CASES)('$key: a dropped default AWS contradicts is not the same value', (c) => {
    const same = (observed: unknown) =>
      namesSameCreateTimeValue(c.type, c.property, c.value, undefined, {
        oldProperties: {},
        newProperties: {},
        observed: { [c.property]: observed },
      });
    expect(same(c.other)).toBe(false);
    expect(same(c.value)).toBe(true);
  });

  it('takes what AWS reported from the state record', async () => {
    const change = async (Egress: boolean) => {
      const changes = await new DiffCalculator().calculateDiff(
        stateOf('AWS::EC2::NetworkAclEntry', {}, { observedProperties: { Egress } }),
        templateOf('AWS::EC2::NetworkAclEntry', { Egress: false })
      );
      return changes.get('R')?.propertyChanges?.map((c) => c.requiresReplacement);
    };
    expect(await change(true)).toEqual([true]);
    expect(await change(false)).toEqual([false]);
  });

  it('answers the registry and the re-check after resolving the same way', () => {
    const rules = new ReplacementRulesRegistry();
    const siblings = { oldProperties: {}, newProperties: {}, physicalId: ruleOn(A, 'bus/') };
    const replaces = (to: string) =>
      rules.requiresReplacement(RULE, 'EventBusName', 'bus', to, siblings);
    expect(replaces(busArn(A, 'bus'))).toBe(false);
    expect(replaces(busArn(B, 'bus'))).toBe(true);
    const move = (desired: unknown) =>
      resolvedCreateOnlyMove({
        rules,
        resourceType: 'AWS::EC2::NetworkAclEntry',
        key: 'Egress',
        current: false,
        desired,
        siblings,
        createOnlyPaths: [['Egress']],
        updatePolicy: undefined,
      }).verdict;
    expect(move('false')).toBe('keep');
    expect(move(true)).toBe('replace');
  });

  it('keeps the probe of a moved reference a replacement', () => {
    const rules = new ReplacementRulesRegistry();
    expect(rules.requiresReplacement(RULE, 'EventBusName', undefined, undefined)).toBe(true);
    expect(namesSameCreateTimeValue(RULE, 'EventBusName', undefined, undefined)).toBe(false);
  });

  it('reads a bus ARN of the rule account and region as the bus name', async () => {
    const onDefault = { physicalId: ruleOn(A) };
    const onBus = { physicalId: ruleOn(A, 'bus/') };
    const to = (EventBusName: string) => ({ EventBusName });
    expect(await verdict(RULE, {}, to(busArn(A, 'default')), onDefault)).toEqual([false]);
    expect(await verdict(RULE, to('bus'), to(busArn(A, 'bus')), onBus)).toEqual([false]);
    expect(await verdict(RULE, to('bus'), to(busArn(A, 'other')), onBus)).toEqual([true]);
    expect(await verdict(RULE, to('bus'), to(busArn(B, 'bus')), onBus)).toEqual([true]);
    expect(await verdict(RULE, to('bus'), to(busArn(A, 'bus')))).toEqual([true]);
  });

  it('accepts the string spelling of a boolean', async () => {
    expect(await verdict('AWS::EC2::NetworkAclEntry', {}, { Egress: 'false' })).toEqual([false]);
  });
});

describe('refusals of the same change (#9339)', () => {
  const judge = async (
    type: string,
    property: string,
    before: Record<string, unknown>,
    after: Record<string, unknown>
  ) => {
    const row = REFUSED_IN_PLACE_UPDATES.get(type)?.find((r) => r.property === property);
    if (row === undefined) throw new Error(`no row for ${type}#${property}`);
    return row.judge(after, before, 'id');
  };

  it.each([
    ['AWS::Scheduler::Schedule', 'GroupName', 'default'],
    ['AWS::RDS::DBProxyEndpoint', 'TargetRole', 'READ_WRITE'],
  ])('%s#%s: the default is no change, another value is', async (type, property, value) => {
    expect(await judge(type, property, {}, { [property]: value })).toBeUndefined();
    expect(await judge(type, property, { [property]: value }, {})).toBeUndefined();
    expect(await judge(type, property, {}, { [property]: 'x' })).toBeDefined();
  });

  it('reads the default schedule group as undeclared', () => {
    expect(scheduleGroupNameOf({ GroupName: 'default' })).toBeUndefined();
    expect(scheduleGroupNameOf({ GroupName: 'g' })).toBe('g');
  });
});

describe('the bus spelling AWS answers (#9339)', () => {
  const drift = (sent: string, read: string, own: string) =>
    calculateResourceDrift(
      { EventBusName: sent },
      { EventBusName: read },
      { resourceType: RULE, ownArns: [own] }
    ).length;

  it('is no drift for the same bus, and is for another one', () => {
    expect(drift(busArn(A, 'bus'), 'bus', ruleOn(A, 'bus/'))).toBe(0);
    expect(drift('bus', 'bus', ruleOn(A, 'bus/'))).toBe(0);
    expect(drift(busArn(A, 'other'), 'bus', ruleOn(A, 'bus/'))).toBe(1);
    expect(drift(busArn(B, 'bus'), 'bus', ruleOn(A, 'bus/'))).toBe(1);
  });

  it('settles an update from the bus name to its ARN', async () => {
    const physicalId = ruleOn(A, 'bus/');
    const record = (EventBusName: string) =>
      ({
        physicalId,
        resourceType: RULE,
        properties: { EventBusName, State: 'DISABLED' },
        observedProperties: { EventBusName: 'bus', State: 'DISABLED' },
        attributes: {},
        dependencies: [],
      }) as unknown as ResourceState;
    const unapplied = (to: string) =>
      unappliedSentKeys({
        provider: new EventBridgeRuleProvider(),
        prior: record('bus'),
        record: record(to),
        readback: { EventBusName: 'bus', State: 'DISABLED' },
      });
    expect(await unapplied(busArn(A, 'bus'))).toEqual([]);
    expect(await unapplied(busArn(A, 'other'))).toEqual(['EventBusName']);
  });

  it('does not take an old revision for a bare task definition family', async () => {
    const live = `arn:aws:ecs:us-east-1:${A}:task-definition/fam:4`;
    const record = (TaskDefinition: string) =>
      ({
        physicalId: `arn:aws:ecs:us-east-1:${A}:service/c/s`,
        resourceType: 'AWS::ECS::Service',
        properties: { TaskDefinition },
        observedProperties: { TaskDefinition: live },
        attributes: {},
        dependencies: [],
      }) as unknown as ResourceState;
    const unapplied = await unappliedSentKeys({
      provider: new ECSProvider(),
      prior: record(live),
      record: record('fam'),
      readback: { TaskDefinition: live },
    });
    expect(unapplied).toEqual(['TaskDefinition']);
  });
});

/** Every spelling without a constant AWS default: a name, an id, a required input, a list of facts. */
const NO_CONSTANT_DEFAULT: Readonly<Record<string, readonly string[]>> = {
  'AWS::Batch::ComputeEnvironment': ['EksConfiguration'],
  'AWS::CloudFront::KeyValueStore': ['ImportSource'],
  'AWS::CloudWatch::Alarm': ['AlarmName'],
  'AWS::DataZone::Project': ['ProjectProfileId'],
  'AWS::DynamoDB::Table': ['KeySchema', 'TableName'],
  'AWS::EC2::Instance': [
    'AvailabilityZone',
    'AvailabilityZoneId',
    'CpuOptions',
    'HostResourceGroupArn',
    'ImageId',
    'Ipv6AddressCount',
    'Ipv6Addresses',
    'KeyName',
    'NetworkInterfaces',
    'PlacementGroupName',
    'PrivateIpAddress',
    'SecurityGroups',
    'SubnetId',
  ],
  'AWS::EC2::Subnet': [
    'AvailabilityZone',
    'AvailabilityZoneId',
    'CidrBlock',
    'Ipv4IpamPoolId',
    'Ipv4NetmaskLength',
    'Ipv6IpamPoolId',
    'Ipv6NetmaskLength',
    'VpcId',
  ],
  'AWS::EC2::VPC': ['CidrBlock', 'Ipv4IpamPoolId', 'Ipv4NetmaskLength', 'VpcEncryptionControl'],
  // The encryption of a volume that declares none is an account setting.
  'AWS::EC2::Volume': [
    'AvailabilityZone',
    'AvailabilityZoneId',
    'Encrypted',
    'KmsKeyId',
    'OutpostArn',
    'SnapshotId',
  ],
  'AWS::ECR::Repository': ['RepositoryName'],
  'AWS::ECS::TaskDefinition': [
    'ContainerDefinitions',
    'Cpu',
    'ExecutionRoleArn',
    'Family',
    'Memory',
    'RequiresCompatibilities',
    'TaskRoleArn',
    'Volumes',
  ],
  'AWS::ElastiCache::ReplicationGroup': ['NodeGroupConfiguration'],
  'AWS::ElasticLoadBalancingV2::ListenerRule': ['ListenerArn'],
  'AWS::Elasticsearch::Domain': ['ElasticsearchVersion', 'EncryptionAtRestOptions.KmsKeyId'],
  'AWS::Events::Rule': ['Name'],
  'AWS::IAM::Role': ['RoleName'],
  'AWS::Kinesis::Stream': ['Name'],
  'AWS::Lambda::Alias': ['FunctionName', 'Name'],
  'AWS::Lambda::EventInvokeConfig': ['Qualifier'],
  'AWS::Lambda::Function': ['FunctionName', 'TenancyConfig'],
  'AWS::Lambda::LayerVersion': [
    'CompatibleArchitectures',
    'CompatibleRuntimes',
    'Content',
    'Description',
    'LayerName',
    'LicenseInfo',
  ],
  'AWS::Lambda::Version': [
    'CodeSha256',
    'Description',
    'FunctionName',
    'ProvisionedConcurrencyConfig',
    'RuntimePolicy',
  ],
  'AWS::Logs::LogGroup': ['LogGroupName'],
  'AWS::RDS::DBProxy': ['DBProxyName', 'EngineFamily', 'VpcSubnetIds'],
  'AWS::RDS::DBProxyEndpoint': ['DBProxyEndpointName', 'DBProxyName', 'VpcSubnetIds'],
  'AWS::RDS::DBProxyTargetGroup': ['DBProxyName', 'TargetGroupName'],
  'AWS::Route53Resolver::ResolverRule': ['DomainName'],
  'AWS::S3::Bucket': ['BucketName', 'BucketNamePrefix'],
  'AWS::S3Tables::Table': [
    'IcebergMetadata',
    'OpenTableFormat',
    'TableBucketARN',
    'WithoutMetadata',
  ],
  'AWS::SNS::Topic': ['TopicName'],
  'AWS::SQS::Queue': ['QueueName'],
  'AWS::SSM::Document': ['Name'],
  'AWS::SSM::Parameter': ['Name'],
  'AWS::SageMaker::Domain': ['VpcId'],
  'AWS::SecretsManager::Secret': ['Name'],
  'AWS::StepFunctions::StateMachine': ['StateMachineName'],
  'AWS::WAFv2::RuleGroup': ['Capacity'],
};

/** Properties with a default whose declaration CloudFormation replaced for, or failed on. */
const REPLACED_BY_CLOUDFORMATION: ReadonlySet<string> = new Set([
  'AWS::EC2::Instance#EnclaveOptions',
  'AWS::EC2::Instance#HibernationOptions',
  'AWS::EC2::Subnet#Ipv6Native',
  'AWS::ECS::TaskDefinition#NetworkMode',
  'AWS::ElastiCache::ReplicationGroup#NumNodeGroups',
  'AWS::FSx::FileSystem#LustreConfiguration.DeploymentType',
  'AWS::FSx::FileSystem#OpenZFSConfiguration.RootVolumeConfiguration.CopyTagsToSnapshots',
  'AWS::FSx::FileSystem#OpenZFSConfiguration.RootVolumeConfiguration.DataCompressionType',
  'AWS::FSx::FileSystem#OpenZFSConfiguration.RootVolumeConfiguration.ReadOnly',
  'AWS::S3::Bucket#BucketNamespace',
  'AWS::SQS::Queue#FifoQueue',
  'AWS::SSM::Document#DocumentType',
  'AWS::StepFunctions::StateMachine#StateMachineType',
]);

/** Not measured, so they keep replacing. A read shows the ACM method only when it is declared. */
const UNMEASURED: ReadonlySet<string> = new Set([
  'AWS::CertificateManager::Certificate#ValidationMethod',
  'AWS::RDS::DBProxy#EndpointNetworkType',
  'AWS::RDS::DBProxy#TargetConnectionNetworkType',
  'AWS::RDS::DBProxyEndpoint#EndpointNetworkType',
  'AWS::S3Tables::Table#StorageClassConfiguration',
  'AWS::FSx::FileSystem#LustreConfiguration.CopyTagsToBackups',
  'AWS::FSx::FileSystem#LustreConfiguration.DriveCacheType',
  'AWS::FSx::FileSystem#LustreConfiguration.ExportPath',
  'AWS::FSx::FileSystem#LustreConfiguration.ImportPath',
  'AWS::FSx::FileSystem#LustreConfiguration.ImportedFileChunkSize',
  'AWS::FSx::FileSystem#OpenZFSConfiguration.DeploymentType',
  'AWS::FSx::FileSystem#OpenZFSConfiguration.EndpointIpAddressRange',
  'AWS::FSx::FileSystem#OpenZFSConfiguration.PreferredSubnetId',
  'AWS::FSx::FileSystem#OpenZFSConfiguration.RootVolumeConfiguration.NfsExports',
  'AWS::FSx::FileSystem#OpenZFSConfiguration.RootVolumeConfiguration.RecordSizeKiB',
  'AWS::FSx::FileSystem#OpenZFSConfiguration.RootVolumeConfiguration.UserAndGroupQuotas',
  'AWS::FSx::FileSystem#OntapConfiguration.DeploymentType',
  'AWS::FSx::FileSystem#OntapConfiguration.EndpointIpAddressRange',
  'AWS::FSx::FileSystem#OntapConfiguration.PreferredSubnetId',
  'AWS::FSx::FileSystem#WindowsConfiguration.ActiveDirectoryId',
  'AWS::FSx::FileSystem#WindowsConfiguration.CopyTagsToBackups',
  'AWS::FSx::FileSystem#WindowsConfiguration.DeploymentType',
  'AWS::FSx::FileSystem#WindowsConfiguration.PreferredSubnetId',
  'AWS::FSx::FileSystem#WindowsConfiguration.SelfManagedActiveDirectoryConfiguration.DomainName',
  'AWS::FSx::FileSystem#WindowsConfiguration.SelfManagedActiveDirectoryConfiguration.FileSystemAdministratorsGroup',
  'AWS::FSx::FileSystem#WindowsConfiguration.SelfManagedActiveDirectoryConfiguration.OrganizationalUnitDistinguishedName',
]);

describe('population (#9339)', () => {
  const rows = [
    ...[...REPLACEMENT_EVIDENCE].filter(([, row]) => row.verdict === 'replace').map(([key]) => key),
    ...[...new ReplacementRulesRegistry().rules].flatMap(([type, rule]) =>
      [...rule.replacementProperties].map((property) => `${type}#${property}`)
    ),
  ];
  const noDefault = Object.entries(NO_CONSTANT_DEFAULT).flatMap(([type, properties]) =>
    properties.map((property) => `${type}#${property}`)
  );

  it('every hand-listed replacement is decided', () => {
    const decided = [
      ...DECLARED_DEFAULTS.keys(),
      ...noDefault,
      ...REPLACED_BY_CLOUDFORMATION,
      ...UNMEASURED,
    ];
    expect(new Set(rows).size).toBeGreaterThan(120);
    expect([...new Set(rows)].filter((key) => !decided.includes(key))).toEqual([]);
    expect(decided.filter((key, i) => decided.indexOf(key) !== i)).toEqual([]);
    const stale = decided.filter((key) => !rows.includes(key) && !DECLARED_DEFAULTS.has(key));
    expect(stale).toEqual([]);
  });
});
