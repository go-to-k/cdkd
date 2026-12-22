import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { S3Client } from '@aws-sdk/client-s3';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';
import type { DriftOutcome } from '../../../src/cli/commands/drift/outcome.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import {
  ObservedCapture,
  pruneMembersSiblingsStoppedWriting,
} from '../../../src/deployment/deploy-engine/observed-capture.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import { resourcesWithoutRedactedSiblingMembers } from '../../../src/deployment/sibling-redacted-baselines.js';
import {
  REDACTED_SIBLING_SPECS,
  stripRedactedSiblingMembers,
  withoutRedactedSiblingMembers,
} from '../../../src/provisioning/sibling-owned-members/redacted-siblings.js';
import {
  SIBLING_WRITE_PAIRS,
  siblingOwnedRevertDesired,
} from '../../../src/provisioning/sibling-owned-members.js';
import { hasUnexplainedMember } from '../../../src/provisioning/sibling-owned-members/unexplained-members.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8931: every parent a sibling record writes into, against every path that prints,
 * sends or stores the parent's readback, with the sibling's value redacted in state.
 */

const REFERENCE = '{{resolve:secretsmanager:s:SecretString}}';
const REDACTIONS = [REFERENCE, '***'];
type Bag = Record<string, unknown>;

interface PairCase {
  parentId?: string;
  parentProperties?: Bag;
  /** The sibling's properties, with its hidden value spelled `hidden`. */
  child: (hidden: string) => Bag;
  childId?: string;
  /** What AWS reports for the sibling's member, holding `secret`. */
  live: (secret: string) => unknown;
  secret?: string;
  oldSecret?: string;
  /** A member that cannot be the sibling's; absent for a key the sibling owns whole. */
  stranger?: unknown;
}

const PARENT = 'parent-1';
const inlinePolicy = (names: Bag): PairCase => ({
  child: (hidden) => ({ ...names, PolicyName: 'sib', PolicyDocument: { Sid: hidden } }),
  live: (secret) => ({ PolicyName: 'sib', PolicyDocument: { Sid: secret } }),
  stranger: { PolicyName: 'other', PolicyDocument: { Sid: 'x' } },
});
const sgRule = (peer: Bag, stranger: Bag): PairCase => ({
  child: (hidden) => ({ GroupId: PARENT, IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: hidden }),
  live: (secret) => ({ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: secret, ...peer }),
  secret: '198.51.100.7/32',
  oldSecret: '198.51.100.99/32',
  stranger,
});

const CASES: Record<string, PairCase> = {
  'AWS::ECS::ClusterCapacityProviderAssociations|AWS::ECS::Cluster|CapacityProviders': {
    child: (h) => ({ Cluster: PARENT, CapacityProviders: [h], DefaultCapacityProviderStrategy: [] }),
    live: (s) => [s],
  },
  'AWS::ECS::ClusterCapacityProviderAssociations|AWS::ECS::Cluster|DefaultCapacityProviderStrategy':
    {
      child: (h) => ({ Cluster: PARENT, DefaultCapacityProviderStrategy: [{ CapacityProvider: h }] }),
      live: (s) => [{ CapacityProvider: s }],
    },
  'AWS::SNS::Subscription|AWS::SNS::Topic|Subscription': {
    child: (h) => ({ TopicArn: PARENT, Protocol: 'https', Endpoint: h }),
    live: (s) => ({ Protocol: 'https', Endpoint: s }),
    stranger: { Protocol: 'email', Endpoint: 'ops@example.com' },
  },
  'AWS::AutoScaling::LifecycleHook|AWS::AutoScaling::AutoScalingGroup|LifecycleHookSpecificationList':
    {
      child: (h) => ({ AutoScalingGroupName: PARENT, NotificationMetadata: h }),
      childId: `${PARENT}|hook`,
      live: (s) => ({ LifecycleHookName: 'hook', NotificationMetadata: s }),
      stranger: { LifecycleHookName: 'other', NotificationMetadata: 'm' },
    },
  'AWS::EMR::InstanceGroupConfig|AWS::EMR::Cluster|Instances.TaskInstanceGroups': {
    child: (h) => ({
      JobFlowId: PARENT,
      InstanceRole: 'TASK',
      Name: 'task',
      InstanceType: 'm5.xlarge',
      Configurations: [{ ConfigurationProperties: { password: h } }],
    }),
    live: (s) => ({
      Name: 'task',
      InstanceType: 'm5.xlarge',
      Configurations: [{ ConfigurationProperties: { password: s } }],
    }),
    stranger: { Name: 'other', InstanceType: 'm5.xlarge' },
  },
  'AWS::EMR::InstanceFleetConfig|AWS::EMR::Cluster|Instances.TaskInstanceFleets': {
    child: (h) => ({ ClusterId: PARENT, InstanceFleetType: 'TASK', Name: 'f', Configurations: h }),
    live: (s) => ({ Name: 'f', Configurations: s }),
    stranger: { Name: 'other' },
  },
  // The member is the volume id itself, so any volume the instance does not declare may be it.
  'AWS::EC2::VolumeAttachment|AWS::EC2::Instance|Volumes': {
    parentProperties: { Volumes: [{ VolumeId: 'vol-own', Device: '/dev/sdf' }] },
    child: (h) => ({ InstanceId: PARENT, VolumeId: h, Device: '/dev/sdg' }),
    live: (s) => ({ VolumeId: s, Device: '/dev/sdg' }),
    stranger: { VolumeId: 'vol-own', Device: '/dev/sdf' },
  },
  'AWS::EC2::NetworkInterfaceAttachment|AWS::EC2::Instance|NetworkInterfaces': {
    parentProperties: { NetworkInterfaces: [{ NetworkInterfaceId: 'eni-own', DeviceIndex: '0' }] },
    child: (h) => ({ InstanceId: PARENT, NetworkInterfaceId: h, DeviceIndex: '1' }),
    live: (s) => ({ NetworkInterfaceId: s, DeviceIndex: '1' }),
    stranger: { NetworkInterfaceId: 'eni-own', DeviceIndex: '0' },
  },
  'AWS::EC2::EIPAssociation|AWS::EC2::EIP|InstanceId': {
    parentId: '203.0.113.9|eipalloc-1',
    child: (h) => ({ AllocationId: 'eipalloc-1', InstanceId: h }),
    live: (s) => s,
  },
  'AWS::Route53::QueryLoggingConfig|AWS::Route53::HostedZone|QueryLoggingConfig': {
    child: (h) => ({ HostedZoneId: `/hostedzone/${PARENT}`, CloudWatchLogsLogGroupArn: h }),
    live: (s) => ({ CloudWatchLogsLogGroupArn: s }),
  },
  'AWS::AccessAnalyzer::ArchiveRule|AWS::AccessAnalyzer::Analyzer|ArchiveRules': {
    child: (h) => ({ AnalyzerName: PARENT, RuleName: 'r', Filter: { principal: { Eq: [h] } } }),
    live: (s) => ({ RuleName: 'r', Filter: [{ Property: 'principal', Eq: [s] }] }),
    stranger: { RuleName: 'other', Filter: [] },
  },
  'AWS::IAM::Policy|AWS::IAM::Role|Policies': inlinePolicy({ Roles: [PARENT] }),
  'AWS::IAM::Policy|AWS::IAM::User|Policies': inlinePolicy({ Users: [PARENT] }),
  'AWS::IAM::Policy|AWS::IAM::Group|Policies': inlinePolicy({ Groups: [PARENT] }),
  'AWS::IAM::RolePolicy|AWS::IAM::Role|Policies': inlinePolicy({ RoleName: PARENT }),
  'AWS::IAM::UserPolicy|AWS::IAM::User|Policies': inlinePolicy({ UserName: PARENT }),
  'AWS::IAM::GroupPolicy|AWS::IAM::Group|Policies': inlinePolicy({ GroupName: PARENT }),
  'AWS::IAM::UserToGroupAddition|AWS::IAM::User|Groups': {
    parentProperties: { Groups: ['own-group'] },
    child: (h) => ({ GroupName: h, Users: [PARENT] }),
    live: (s) => s,
    stranger: 'own-group',
  },
  'Custom::S3BucketNotifications|AWS::S3::Bucket|NotificationConfiguration': {
    child: (h) => ({ BucketName: PARENT, NotificationConfiguration: { TopicConfigurations: [h] } }),
    live: (s) => ({ TopicConfigurations: [{ TopicArn: s }] }),
  },
  'AWS::Events::EventBusPolicy|AWS::Events::EventBus|Policy': {
    child: (h) => ({ EventBusName: PARENT, StatementId: 's', Statement: { Principal: h } }),
    live: (s) => ({ Statement: [{ Sid: 's', Principal: s }] }),
  },
  'AWS::EC2::SubnetCidrBlock|AWS::EC2::Subnet|Ipv6CidrBlock': {
    child: (h) => ({ SubnetId: PARENT, Ipv6CidrBlock: h }),
    live: (s) => s,
  },
  'AWS::EC2::VPCEncryptionControl|AWS::EC2::VPC|VpcEncryptionControl': {
    child: (h) => ({ VpcId: PARENT, Mode: h }),
    live: (s) => ({ Mode: s }),
  },
  'AWS::EC2::SecurityGroupIngress|AWS::EC2::SecurityGroup|SecurityGroupIngress': sgRule(
    {},
    { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, SourceSecurityGroupId: 'sg-2' }
  ),
  'AWS::EC2::SecurityGroupEgress|AWS::EC2::SecurityGroup|SecurityGroupEgress': sgRule(
    {},
    { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, DestinationSecurityGroupId: 'sg-2' }
  ),
};

/** Pairs that need no rule here, each with why a sibling's secret cannot reach the parent. */
const RECORDED_ID = 'the member is the recorded physical id of a record, held in clear there';
const KEPT: Record<string, string> = {
  'AWS::IAM::ManagedPolicy|AWS::IAM::Role|ManagedPolicyArns': RECORDED_ID,
  'AWS::IAM::ManagedPolicy|AWS::IAM::User|ManagedPolicyArns': RECORDED_ID,
  'AWS::IAM::ManagedPolicy|AWS::IAM::Group|ManagedPolicyArns': RECORDED_ID,
  'AWS::IAM::Role / User / Group|AWS::IAM::ManagedPolicy|Roles': RECORDED_ID,
  'AWS::IAM::Role / User / Group|AWS::IAM::ManagedPolicy|Users': RECORDED_ID,
  'AWS::IAM::Role / User / Group|AWS::IAM::ManagedPolicy|Groups': RECORDED_ID,
  'AWS::RDS::DBCluster|AWS::RDS::GlobalCluster|SourceDBClusterIdentifier': RECORDED_ID,
  'AWS::DocDB::DBCluster|AWS::DocDB::GlobalCluster|SourceDBClusterIdentifier': RECORDED_ID,
  'AWS::Neptune::DBCluster|AWS::Neptune::GlobalCluster|SourceDBClusterIdentifier': RECORDED_ID,
  'AWS::EC2::VolumeAttachment|AWS::EC2::Instance|BlockDeviceMappings':
    'the read reports only the devices the instance declares',
};
const keyOf = (p: { child: string; parent: string; key: string }): string =>
  `${p.child}|${p.parent}|${p.key}`;
/** The live value is a number its scaler sets, not the recorded one. */
const SCALED = [
  'AWS::ApplicationAutoScaling::ScalableTarget (appstream:fleet:DesiredCapacity)|AWS::AppStream::Fleet|ComputeCapacity.DesiredInstances',
  'AWS::ApplicationAutoScaling::ScalableTarget (cassandra:table:ReadCapacityUnits)|AWS::Cassandra::Table|BillingMode.ProvisionedThroughput.ReadCapacityUnits',
  'AWS::ApplicationAutoScaling::ScalableTarget (cassandra:table:WriteCapacityUnits)|AWS::Cassandra::Table|BillingMode.ProvisionedThroughput.WriteCapacityUnits',
  'AWS::ApplicationAutoScaling::ScalableTarget (dynamodb:index:ReadCapacityUnits)|AWS::DynamoDB::Table|GlobalSecondaryIndexes[IndexName].ProvisionedThroughput.ReadCapacityUnits',
  'AWS::ApplicationAutoScaling::ScalableTarget (dynamodb:index:WriteCapacityUnits)|AWS::DynamoDB::Table|GlobalSecondaryIndexes[IndexName].ProvisionedThroughput.WriteCapacityUnits',
  'AWS::ApplicationAutoScaling::ScalableTarget (dynamodb:table:ReadCapacityUnits)|AWS::DynamoDB::Table|ProvisionedThroughput.ReadCapacityUnits',
  'AWS::ApplicationAutoScaling::ScalableTarget (dynamodb:table:WriteCapacityUnits)|AWS::DynamoDB::Table|ProvisionedThroughput.WriteCapacityUnits',
  'AWS::ApplicationAutoScaling::ScalableTarget (ec2:spot-fleet-request:TargetCapacity)|AWS::EC2::SpotFleet|SpotFleetRequestConfigData.TargetCapacity',
  'AWS::ApplicationAutoScaling::ScalableTarget (ecs:service:DesiredCount)|AWS::ECS::Service|DesiredCount',
  'AWS::ApplicationAutoScaling::ScalableTarget (elasticache:cache-cluster:Nodes)|AWS::ElastiCache::CacheCluster|NumCacheNodes',
  'AWS::ApplicationAutoScaling::ScalableTarget (elasticache:replication-group:NodeGroups)|AWS::ElastiCache::ReplicationGroup|NumNodeGroups',
  'AWS::ApplicationAutoScaling::ScalableTarget (elasticache:replication-group:Replicas)|AWS::ElastiCache::ReplicationGroup|ReplicasPerNodeGroup',
  'AWS::ApplicationAutoScaling::ScalableTarget (elasticmapreduce:instancegroup:InstanceCount)|AWS::EMR::InstanceGroupConfig|InstanceCount',
  'AWS::ApplicationAutoScaling::ScalableTarget (kafka:broker-storage:VolumeSize)|AWS::MSK::Cluster|BrokerNodeGroupInfo.StorageInfo.EBSStorageInfo.VolumeSize',
  'AWS::ApplicationAutoScaling::ScalableTarget (lambda:function:ProvisionedConcurrency)|AWS::Lambda::Alias|ProvisionedConcurrencyConfig.ProvisionedConcurrentExecutions',
  'AWS::ApplicationAutoScaling::ScalableTarget (lambda:function:ProvisionedConcurrency)|AWS::Lambda::Version|ProvisionedConcurrencyConfig.ProvisionedConcurrentExecutions',
  'AWS::ApplicationAutoScaling::ScalableTarget (sagemaker:inference-component:DesiredCopyCount)|AWS::SageMaker::InferenceComponent|RuntimeConfig.CopyCount',
  'AWS::ApplicationAutoScaling::ScalableTarget (workspaces:workspacespool:DesiredUserSessions)|AWS::WorkSpaces::WorkspacesPool|Capacity.DesiredUserSessions',
  'AWS::AutoScaling::ScalingPolicy|AWS::AutoScaling::AutoScalingGroup|DesiredCapacity',
  'AWS::AutoScaling::ScheduledAction|AWS::AutoScaling::AutoScalingGroup|DesiredCapacity / MinSize / MaxSize',
  'AWS::ECS::CapacityProvider|AWS::AutoScaling::AutoScalingGroup|DesiredCapacity',
];

function put(path: string, value: unknown): Bag {
  return path
    .split('.')
    .reverse()
    .reduce<unknown>((inner, segment) => ({ [segment]: inner }), value) as Bag;
}

function scenario(pair: string, hidden: string) {
  const [childType, parentType, key] = pair.split('|') as [string, string, string];
  const c = CASES[pair]!;
  const secret = c.secret ?? 'SECRET-NEW-VALUE';
  const oldSecret = c.oldSecret ?? 'SECRET-OLD-VALUE';
  const own = c.stranger === undefined ? [] : [c.stranger];
  const bag = (...members: unknown[]): Bag =>
    put(key, c.stranger === undefined ? members[0] : [...own, ...members]);
  const parentId = c.parentId ?? PARENT;
  const child: ResourceState = {
    physicalId: c.childId ?? 'child-1',
    resourceType: childType,
    properties: c.child(hidden),
    attributes: {},
    dependencies: [],
  };
  const parent = (observedProperties: Bag, cc = false): ResourceState => ({
    physicalId: parentId,
    resourceType: parentType,
    properties: c.parentProperties ?? {},
    observedProperties,
    attributes: {},
    dependencies: [],
    ...(cc && { provisionedBy: 'cc-api' as const }),
  });
  return {
    key,
    listed: c.stranger !== undefined,
    parentType,
    parentId,
    child,
    parent,
    clean: c.stranger === undefined ? {} : bag(),
    live: bag(c.live(secret)),
    old: bag(c.live(oldSecret)),
    member: c.live(secret),
    stranger: c.stranger,
    added: JSON.parse(
      JSON.stringify(c.stranger ?? null)
        .replace('"other"', '"added"')
        .replace('ops@', 'added@')
        .replaceAll('22', '23')
        .replace('sg-2', 'sg-3')
    ) as unknown,
    properties: c.parentProperties ?? {},
    leaks: (value: unknown): boolean => {
      const text = JSON.stringify(value) ?? '';
      return text.includes(secret) || text.includes(oldSecret);
    },
  };
}

const provider = {} as unknown as ResourceProvider;
const drift = (parent: ResourceState, child: ResourceState, aws: Bag, info = vi.fn()) =>
  computeDriftChanges({
    resource: parent,
    logicalId: 'Parent',
    provider,
    logger: { info },
    comparisonBaseline: parent.observedProperties!,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
    readContext: buildReadCurrentStateContext(
      { resources: { Parent: parent, Child: child } },
      'Parent'
    ),
  });

const send = vi.fn();
async function savedBody(state: Partial<StackState>): Promise<StackState> {
  const backend = new S3StateBackend({ send, config: { region: async () => 'us-east-1' } } as unknown as S3Client, {
    bucket: 'b',
    prefix: 'cdkd',
  });
  vi.spyOn(
    backend as unknown as { ensureClientForBucket: () => Promise<void> },
    'ensureClientForBucket'
  ).mockResolvedValue(undefined);
  await backend.saveState('S', 'us-east-1', {
    version: 18,
    stackName: 'S',
    resources: {},
    outputs: {},
    lastModified: 0,
    ...state,
  } as StackState);
  const puts = send.mock.calls.map(([c]) => c as unknown).filter((c) => c instanceof PutObjectCommand);
  const body = puts.find((p) => String(p.input.Key).endsWith('state.json'))!.input.Body;
  return JSON.parse(String(body)) as StackState;
}

beforeEach(() => {
  send.mockResolvedValue({ ETag: '"1"' });
});

describe('population', () => {
  it('gives every pair whose child writes into a parent a verdict', () => {
    const pairs = SIBLING_WRITE_PAIRS.filter((p) => p.verdict !== 'none');
    const undecided = pairs
      .filter((p) => !(keyOf(p) in CASES) && !(keyOf(p) in KEPT) && !SCALED.includes(keyOf(p)))
      .map(keyOf);
    expect(undecided).toEqual([]);
    expect(REDACTED_SIBLING_SPECS.map(keyOf).sort()).toEqual(Object.keys(CASES).sort());
    const known = new Set(pairs.map(keyOf));
    expect([...Object.keys(CASES), ...Object.keys(KEPT), ...SCALED].filter((k) => !known.has(k))).toEqual([]);
  });

  it('has one writer of state.json, the one that applies the rule', () => {
    const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((f) =>
      f.endsWith('.ts')
    );
    const writers = files.filter((f) => {
      const text = readFileSync(join('src', f), 'utf8');
      return text.includes('new PutObjectCommand(') && text.includes('stateBodyText(');
    });
    expect(writers).toEqual(['state/s3-state-backend/state-record.ts']);
    expect(readFileSync(join('src', writers[0]!), 'utf8')).toContain(
      'withoutSeenRedactedSiblings('
    );
  });
});

describe.each(Object.keys(CASES))('%s', (pair) => {
  describe.each(REDACTIONS)('sibling holding %s', (hidden) => {
    it('drift neither reports nor prints the member, and still reports another one', async () => {
      const s = scenario(pair, hidden);
      expect(await drift(s.parent(s.clean, true), s.child, s.live)).toEqual([]);
      if (!s.listed) return;
      // An undeclared member that AWS lost is never drift, so add one where the pair can tell it.
      const aws =
        Object.keys(s.properties).length > 0
          ? put(s.key, [s.member])
          : put(s.key, [s.stranger, s.added, s.member]);
      const changes = await drift(s.parent(s.clean, true), s.child, aws);
      expect(changes.length).toBeGreaterThan(0);
      expect(s.leaks(changes)).toBe(false);
    });

    it('drift prints nothing of a baseline an older cdkd wrote', async () => {
      const s = scenario(pair, hidden);
      for (const recorded of [s.live, s.old]) {
        expect(await drift(s.parent(recorded, true), s.child, s.live)).toEqual([]);
        const changes = await drift(s.parent(recorded, true), s.child, put(s.key, []));
        expect(s.leaks(changes)).toBe(false);
      }
    });

    it('a state write leaves the member out and keeps the parent own one', async () => {
      const s = scenario(pair, hidden);
      for (const recorded of [s.live, s.old]) {
        send.mockClear();
        const body = await savedBody({
          resources: { Parent: s.parent(recorded), Child: s.child },
          orphans: [{ logicalId: 'Gone', state: s.parent(recorded) }] as unknown as NonNullable<
            StackState['orphans']
          >,
        });
        expect(s.leaks(body)).toBe(false);
        if (s.listed) {
          expect(JSON.stringify(body.resources['Parent']!.observedProperties)).toContain(
            JSON.stringify(s.stranger)
          );
        }
      }
    });

    it('a deploy that deletes the sibling drops the member its capture read', () => {
      const s = scenario(pair, hidden);
      const next = { Parent: s.parent(s.live) };
      pruneMembersSiblingsStoppedWriting({ Parent: s.parent(s.clean), Child: s.child }, next);
      expect(s.leaks(next)).toBe(false);
    });

    it('a rollback leaves the member out of the baseline it reads again', async () => {
      const s = scenario(pair, hidden);
      const restored = s.parent(s.clean);
      const record = await withRefreshedObservedBaseline(restored, {
        provider: { readCurrentState: async () => s.live } as unknown as ResourceProvider,
        op: { logicalId: 'Parent', resourceType: s.parentType },
        desiredProps: s.properties,
        restored,
        stateResources: { Child: s.child },
        secrets: new Map(),
        noEcho: { substituted: [] },
        mask: (text: string) => text,
        logger: { debug: () => {} },
        inScope: <T>(fn: () => Promise<T>) => fn(),
        capture: undefined,
        publicTokens: new Set(),
      } as unknown as Parameters<typeof withRefreshedObservedBaseline>[1]);
      expect(s.leaks(record)).toBe(false);
      if (s.listed) {
        expect(JSON.stringify(record.observedProperties)).toContain(JSON.stringify(s.stranger));
      }
    });

    it('a revert keeps the live member and never sends an older recorded one', () => {
      const s = scenario(pair, hidden);
      const parent = s.parent(s.old, true);
      const desired = siblingOwnedRevertDesired(
        s.parentType,
        s.parentId,
        s.old,
        s.live,
        s.properties,
        buildReadCurrentStateContext({ resources: { Parent: parent, Child: s.child } }, 'Parent')
      );
      // A key the sibling owns whole is not sent at all, so its live value stays.
      expect(desired).toEqual(s.listed ? s.live : {});
    });
  });

  it('changes nothing when no sibling is redacted', () => {
    const s = scenario(pair, 'plain');
    const resources = { Parent: s.parent(s.live), Child: s.child };
    expect(resourcesWithoutRedactedSiblingMembers(resources)).toBe(resources);
  });
});

describe('a sibling that hides which parent it writes to', () => {
  const save = (parent: ResourceState, child: ResourceState) =>
    resourcesWithoutRedactedSiblingMembers({ Parent: parent, Child: child })['Parent']!;

  it('may own a member of any parent', () => {
    const s = scenario('AWS::SNS::Subscription|AWS::SNS::Topic|Subscription', REFERENCE);
    const child = { ...s.child, properties: { ...s.child.properties, TopicArn: '***' } };
    expect(s.leaks(save(s.parent(s.live), child))).toBe(false);
  });

  it('leaves a readable IAM grant reported', async () => {
    const s = scenario('AWS::IAM::RolePolicy|AWS::IAM::Role|Policies', 'plain');
    const child = { ...s.child, properties: { ...s.child.properties, RoleName: '***' } };
    expect(await drift(s.parent(s.clean, true), child, s.live)).toHaveLength(1);
  });

  it('claims nothing when it readably names another parent', () => {
    const s = scenario('AWS::SNS::Subscription|AWS::SNS::Topic|Subscription', REFERENCE);
    const child = { ...s.child, properties: { ...s.child.properties, TopicArn: 'other' } };
    const parent = s.parent(s.live);
    expect(save(parent, child)).toBe(parent);
  });
});

describe('security group rules', () => {
  const pair = 'AWS::EC2::SecurityGroupIngress|AWS::EC2::SecurityGroup|SecurityGroupIngress';
  const rule = (extra: Bag): Bag => ({ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, ...extra });
  const stored = (child: Bag, live: Bag, properties: Bag = {}, key = 'SecurityGroupIngress') => {
    const s = scenario(pair.replaceAll('SecurityGroupIngress', key), REFERENCE);
    const parent = { ...s.parent({ [key]: [live] }), properties };
    const record = { ...s.child, properties: { GroupId: PARENT, ...child } };
    return resourcesWithoutRedactedSiblingMembers({ Parent: parent, Child: record })['Parent']!
      .observedProperties![key];
  };
  const A = '198.51.100.7/32';

  it.each<[string, Bag, Bag, boolean]>([
    ['same ports', rule({ CidrIp: '***' }), rule({ CidrIp: A }), false],
    ['another port', rule({ CidrIp: '***' }), { ...rule({ CidrIp: A }), FromPort: 80 }, true],
    ['another protocol', rule({ CidrIp: '***' }), { ...rule({ CidrIp: A }), IpProtocol: 'udp' }, true],
    ['a protocol number', { ...rule({ CidrIp: '***' }), IpProtocol: 6 }, rule({ CidrIp: A }), false],
    ['another kind of peer', rule({ CidrIp: '***' }), rule({ CidrIpv6: '2001:db8::/64' }), true],
    ['a hidden port', { ...rule({ CidrIp: A }), FromPort: '***' }, rule({ CidrIp: A }), false],
    ['a hidden port, another peer', { ...rule({ CidrIp: A }), FromPort: '***' }, rule({ CidrIp: '10.0.0.0/8' }), true],
    ['a hidden protocol', { ...rule({ CidrIp: A }), IpProtocol: '***' }, { IpProtocol: '-1', CidrIp: A }, false],
    ['a portless protocol', { ...rule({ CidrIp: '***' }), IpProtocol: '-1' }, { IpProtocol: '-1', CidrIp: A }, false],
    ['a hidden group name', rule({ SourceSecurityGroupName: '***' }), rule({ SourceSecurityGroupId: 'sg-9' }), false],
    ['a hidden description', rule({ CidrIp: A, Description: '***' }), rule({ CidrIp: A, Description: 's' }), false],
  ])('%s: kept=%4$s', (_label, child, live, kept) => {
    expect(stored(child, live)).toEqual(kept ? [live] : []);
  });

  it('matches a sibling that names its group by name', () => {
    const child = { ...rule({ CidrIp: '***' }), GroupId: undefined, GroupName: 'g' };
    expect(stored(child, rule({ CidrIp: A }), { GroupName: 'g' })).toEqual([]);
    expect(stored(child, rule({ CidrIp: A }), { GroupName: 'other' })).toHaveLength(1);
  });

  it('keeps a rule the group declares and the default egress AWS adds', () => {
    const inline = rule({ CidrIp: A });
    expect(stored(rule({ CidrIp: '***' }), inline, { SecurityGroupIngress: [inline] })).toEqual([inline]);
    const egress = { IpProtocol: '-1', CidrIp: '0.0.0.0/0' };
    const child = { IpProtocol: '-1', CidrIp: '***' };
    expect(stored(child, egress, {}, 'SecurityGroupEgress')).toEqual([egress]);
    const described = { ...child, Description: '***' };
    const live = { ...egress, Description: 's3cret' };
    expect(stored(described, live, {}, 'SecurityGroupEgress')).toEqual([]);
    expect(stored(described, egress, {}, 'SecurityGroupEgress')).toEqual([egress]);
  });

  it('keeps the group own redacted rule and compares it by its resolved value', async () => {
    const own = rule({ CidrIp: '{{resolve:secretsmanager:own:SecretString}}' });
    expect(stored(rule({ CidrIp: REFERENCE }), own, { SecurityGroupIngress: [own] })).toEqual([own]);
    const s = scenario(pair, REFERENCE);
    const parent = {
      ...s.parent({ SecurityGroupIngress: [own] }, true),
      properties: { SecurityGroupIngress: [own] },
    };
    const compare = (aws: Bag) =>
      computeDriftChanges({
        resource: parent,
        logicalId: 'Parent',
        provider,
        comparisonBaseline: { SecurityGroupIngress: [rule({ CidrIp: '10.0.0.1/32' })] },
        aws,
        resolvePrincipalUniqueId: async () => undefined,
        readContext: buildReadCurrentStateContext(
          { resources: { Parent: parent, Child: s.child } },
          'Parent'
        ),
      });
    const mine = rule({ CidrIp: '10.0.0.1/32' });
    expect(await compare({ SecurityGroupIngress: [mine, rule({ CidrIp: A })] })).toEqual([]);
    const lost = await compare({ SecurityGroupIngress: [rule({ CidrIp: A })] });
    expect(lost).toHaveLength(1);
    expect(JSON.stringify(lost)).not.toContain(A);
  });

  it('tells the user which record limits the comparison, without the value', async () => {
    const s = scenario(pair, REFERENCE);
    const info = vi.fn();
    await drift(s.parent(s.clean, true), s.child, s.live, info);
    const text = info.mock.calls.flat().map(String).join('\n');
    expect(text).toContain('SecurityGroupIngress is compared only in part');
    expect(text).toContain('Child');
    expect(s.leaks(text)).toBe(false);
    expect(text).not.toContain('resolve:');
  });
});

describe('members a sibling may own only by part of its record', () => {
  const claim = (pair: string, child: Bag, properties: Bag, live: unknown) => {
    const s = scenario(pair, REFERENCE);
    const parent = { ...s.parent(put(s.key, live), true), properties };
    const record = { ...s.child, physicalId: 'child-1', properties: child };
    const context = buildReadCurrentStateContext({ resources: { Parent: parent, Child: record } }, 'Parent');
    return {
      stored: () =>
        resourcesWithoutRedactedSiblingMembers({ Parent: parent, Child: record })['Parent']!
          .observedProperties,
      reported: (baseline: unknown) =>
        drift({ ...parent, observedProperties: put(s.key, baseline) }, record, put(s.key, live)),
      reverted: (baseline: unknown) =>
        siblingOwnedRevertDesired(s.parentType, s.parentId, put(s.key, baseline), put(s.key, live), properties, context),
    };
  };

  it('leaves an unnamed inline EMR task group out when a named sibling hides its configuration', () => {
    const group = { InstanceType: 'm5.xlarge', Configurations: [{ P: 'SECRET' }] };
    const c = claim(
      'AWS::EMR::InstanceGroupConfig|AWS::EMR::Cluster|Instances.TaskInstanceGroups',
      { JobFlowId: PARENT, InstanceRole: 'TASK', Name: 'task', InstanceType: 'm5.xlarge', Configurations: REFERENCE },
      { Instances: { TaskInstanceGroups: [{ InstanceType: 'm5.xlarge' }] } },
      [{ Name: 'task', ...group }]
    );
    expect(JSON.stringify(c.stored())).not.toContain('SECRET');
  });

  it('gives a rule by group name and one by a hidden group id to neither side', () => {
    const base = { IpProtocol: 'tcp', FromPort: 443, ToPort: 443 };
    const c = claim(
      'AWS::EC2::SecurityGroupIngress|AWS::EC2::SecurityGroup|SecurityGroupIngress',
      { GroupId: PARENT, ...base, SourceSecurityGroupId: REFERENCE },
      { SecurityGroupIngress: [{ ...base, SourceSecurityGroupName: 'peer' }] },
      [{ ...base, SourceSecurityGroupId: 'sg-own' }, { ...base, SourceSecurityGroupId: 'sg-SECRET' }]
    );
    expect(JSON.stringify(c.stored())).not.toContain('sg-SECRET');
  });

  it('tells network interfaces apart by device index', () => {
    const live = [
      { NetworkInterfaceId: 'eni-a', DeviceIndex: '0' },
      { NetworkInterfaceId: 'eni-SECRET', DeviceIndex: '1' },
    ];
    const c = claim(
      'AWS::EC2::NetworkInterfaceAttachment|AWS::EC2::Instance|NetworkInterfaces',
      { InstanceId: PARENT, NetworkInterfaceId: REFERENCE, DeviceIndex: '1' },
      { NetworkInterfaces: [{ DeviceIndex: '0' }] },
      live
    );
    expect(c.stored()).toEqual({ NetworkInterfaces: [live[0]] });
  });

  it('keeps a readable IAM policy whose record hides only its principals', async () => {
    const live = [{ PolicyName: 'p', PolicyDocument: { Sid: 'live' } }];
    const c = claim(
      'AWS::IAM::Policy|AWS::IAM::Role|Policies',
      { Roles: ['***'], Users: ['***'], PolicyName: 'p', PolicyDocument: { Sid: 'recorded' } },
      {},
      live
    );
    expect(c.stored()).toEqual({ Policies: live });
    expect(await c.reported([])).toHaveLength(1);
  });

  it('stores nothing of an inline policy a redacted sibling names too', () => {
    const c = claim(
      'AWS::IAM::Policy|AWS::IAM::Role|Policies',
      { Roles: [PARENT], PolicyName: 'p', PolicyDocument: { Sid: REFERENCE } },
      { Policies: [{ PolicyName: 'p', PolicyDocument: { Sid: 'own' } }] },
      [{ PolicyName: 'p', PolicyDocument: { Sid: 'SECRET' } }]
    );
    expect(JSON.stringify(c.stored())).not.toContain('SECRET');
  });

  describe('an event bus that declares a policy beside a separate one', () => {
    const mine = { Sid: 'own', Principal: 'a' };
    const secret = { Sid: 'sib', Condition: 'SECRET' };
    const bus = (statementId: string, statements: unknown[]) =>
      claim(
        'AWS::Events::EventBusPolicy|AWS::Events::EventBus|Policy',
        { EventBusName: PARENT, StatementId: statementId, Condition: REFERENCE },
        { Policy: { Statement: [mine] } },
        { Statement: statements }
      );

    it('leaves the separate statement out, and still compares its own', async () => {
      const c = bus('sib', [mine, secret]);
      expect(c.stored()).toEqual({ Policy: { Statement: [mine] } });
      expect(await c.reported({ Statement: [mine] })).toEqual([]);
      const changed = bus('sib', [{ ...mine, Principal: 'b' }, secret]);
      const changes = await changed.reported({ Statement: [mine] });
      expect(changes).toHaveLength(1);
      expect(JSON.stringify(changes)).not.toContain('SECRET');
      expect(changed.reverted({ Statement: [mine] })).toEqual({ Policy: { Statement: [mine, secret] } });
    });

    it('keeps the separate statement when the recorded policy is JSON text', () => {
      const desired = bus('sib', [mine, secret]).reverted(JSON.stringify({ Statement: [mine] }));
      expect(desired).toEqual({ Policy: { Statement: [mine, secret] } });
    });

    it('stores a policy recorded as JSON text as JSON text', () => {
      const s2 = scenario('AWS::Events::EventBusPolicy|AWS::Events::EventBus|Policy', REFERENCE);
      const parent = {
        ...s2.parent({ Policy: JSON.stringify({ Statement: [mine, secret] }) }),
        properties: { Policy: { Statement: [mine] } },
      };
      const child = { ...s2.child, properties: { EventBusName: PARENT, StatementId: 'sib', Condition: REFERENCE } };
      const stored = resourcesWithoutRedactedSiblingMembers({ Parent: parent, Child: child })['Parent']!;
      expect(stored.observedProperties).toEqual({ Policy: JSON.stringify({ Statement: [mine] }) });
    });

    it('leaves the whole policy out when the statement id is hidden', async () => {
      const c = bus('***', [mine, secret]);
      expect(c.stored()).toEqual({});
      expect(await c.reported({ Statement: [mine] })).toEqual([]);
    });
  });

  it('leaves a moved rule out of a readback the provider did not filter', () => {
    const own = { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: '10.0.0.0/8' };
    const at = (port: number, CidrIp: string) => ({ IpProtocol: 'tcp', FromPort: port, ToPort: port, CidrIp });
    const s = scenario('AWS::EC2::SecurityGroupIngress|AWS::EC2::SecurityGroup|SecurityGroupIngress', REFERENCE);
    const context = { ccApiRead: true, siblings: { Child: s.child } } as never;
    const kept = withoutRedactedSiblingMembers(
      s.parentType,
      s.parentId,
      { SecurityGroupIngress: [own, at(443, '192.0.2.1/32'), at(9443, '198.51.100.7/32')] },
      {},
      { Child: s.child },
      { previous: { SecurityGroupIngress: [own] }, context }
    );
    expect(kept).toEqual({ SecurityGroupIngress: [own] });
  });

  it('leaves out a rule whose address changed under a redacted description', () => {
    const at = (extra: Bag): Bag => ({ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, ...extra });
    const s = scenario('AWS::EC2::SecurityGroupIngress|AWS::EC2::SecurityGroup|SecurityGroupIngress', REFERENCE);
    const child = {
      ...s.child,
      properties: { GroupId: PARENT, ...at({ CidrIp: '10.1.0.0/16', Description: '***' }) },
    };
    const context = { ccApiRead: true, siblings: { Child: child } } as never;
    const plain = at({ CidrIp: '10.2.0.0/16' });
    const v6 = at({ CidrIpv6: '2001:db8::/64', Description: 'mine' });
    const live = { SecurityGroupIngress: [plain, v6, at({ CidrIp: '10.3.0.0/16', Description: 's3cret' })] };
    const read = { previous: undefined, context };
    expect(
      withoutRedactedSiblingMembers(s.parentType, s.parentId, live, {}, { Child: child }, read)
    ).toEqual({ SecurityGroupIngress: [plain, v6] });
    const compared = stripRedactedSiblingMembers(s.parentType, s.parentId, {}, live, {}, context);
    expect(JSON.stringify(compared.aws)).not.toContain('s3cret');
  });

  it("leaves a moved rule out of the baseline a deploy's own capture installs", async () => {
    const s = scenario('AWS::EC2::SecurityGroupIngress|AWS::EC2::SecurityGroup|SecurityGroupIngress', REFERENCE);
    const moved = { IpProtocol: 'tcp', FromPort: 9443, ToPort: 9443, CidrIp: '198.51.100.7/32' };
    const capture = new ObservedCapture({
      logger: { debug: () => {}, warn: () => {} },
      options: { captureObservedState: true, dryRun: false },
      resolver: {} as never,
      providerRegistry: {} as never,
      printingSecretsFor: () => undefined,
      fingerprintNoEchoValues: () => undefined,
      provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
    });
    const live = { readCurrentState: async () => ({ SecurityGroupIngress: [moved] }) };
    const context = { afterOwnWrite: true, siblings: { Child: s.child } } as never;
    capture.kickOffObservedCapture(live as never, 'Parent', PARENT, s.parentType, {}, context);
    const { observedProperties: _none, ...bare } = s.parent({}, true);
    const next: Record<string, ResourceState> = { Parent: bare };
    await capture.drainObservedCaptures(next, {});
    expect(next['Parent']!.observedProperties).toEqual({ SecurityGroupIngress: [] });
  });

  it('puts a live member back into a desired bag that lost its container', () => {
    const s = scenario('AWS::EMR::InstanceFleetConfig|AWS::EMR::Cluster|Instances.TaskInstanceFleets', REFERENCE);
    const context = buildReadCurrentStateContext({ resources: { Child: s.child } }, 'Parent');
    const live = put(s.key, [s.member]);
    expect(siblingOwnedRevertDesired(s.parentType, s.parentId, {}, live, {}, context)).toEqual(live);
    expect(() =>
      siblingOwnedRevertDesired(s.parentType, s.parentId, { Instances: 'x' }, live, {}, context)
    ).toThrow('cannot be kept');
  });
});

describe('unsettled properties', () => {
  it('are compared without the sibling member', async () => {
    const s = scenario('AWS::EC2::SecurityGroupIngress|AWS::EC2::SecurityGroup|SecurityGroupIngress', REFERENCE);
    const parent = {
      ...s.parent(s.clean, true),
      properties: s.clean,
      unsettledProperties: [s.key],
    } as ResourceState;
    const outcomes: DriftOutcome[] = [];
    await compareDriftReadback({
      region: 'us-east-1',
      resolvePrincipalUniqueId: async () => undefined,
      outcomes,
      logger: { info: () => {}, warn: () => {}, debug: () => {} } as never,
      secretResolvers: {} as never,
      producerRegions: { regions: [] } as never,
      stackSecretNames: new Map(),
      resource: parent,
      logicalId: 'Parent',
      provider,
      secrets: new Map(),
      printing: new Map(),
      aws: put(s.key, [s.stranger, s.added, s.member]),
      readContext: buildReadCurrentStateContext(
        { resources: { Parent: parent, Child: s.child } },
        'Parent'
      ),
    });
    const [outcome] = outcomes;
    expect(outcome?.kind).toBe('drifted');
    expect(s.leaks((outcome as { changes: unknown }).changes)).toBe(false);
  });
});

describe('records a state no longer lists', () => {
  const pair = 'AWS::SNS::Subscription|AWS::SNS::Topic|Subscription';
  const backendOver = (objects: Record<string, unknown>) => {
    const bodies = new Map(Object.entries(objects).map(([k, v]) => [k, JSON.stringify(v)]));
    const saved: StackState[] = [];
    const s3 = vi.fn(async (cmd: { constructor: { name: string }; input: Bag }) => {
      const key = String(cmd.input['Key']);
      if (cmd.constructor.name === 'PutObjectCommand' && key.endsWith('/state.json')) {
        saved.push(JSON.parse(String(cmd.input['Body'])) as StackState);
        return { ETag: '"2"' };
      }
      const body = bodies.get(key);
      if (body === undefined) throw Object.assign(new Error('no'), { name: 'NoSuchKey' });
      return { ETag: '"1"', Body: { transformToString: async () => body } };
    });
    const backend = new S3StateBackend(
      { send: s3, config: { region: async () => 'us-east-1' } } as unknown as S3Client,
      { bucket: 'b', prefix: 'cdkd' }
    );
    vi.spyOn(backend as unknown as { ensureClientForBucket: () => Promise<void> }, 'ensureClientForBucket').mockResolvedValue(undefined);
    return { backend, saved };
  };
  const stateOf = (stackName: string, resources: Record<string, ResourceState>): StackState =>
    ({ version: 18, stackName, region: 'us-east-1', resources, outputs: {}, lastModified: 0 }) as StackState;

  it('heals a baseline in the very save that drops the sibling record', async () => {
    const s = scenario(pair, REFERENCE);
    const state = stateOf('S', { Parent: s.parent(s.live), Child: s.child });
    const { backend, saved } = backendOver({ 'cdkd/S/us-east-1/state.json': state });
    const loaded = (await backend.getState('S', 'us-east-1'))!.state;
    await backend.saveState('S', 'us-east-1', { ...loaded, resources: { Parent: loaded.resources['Parent']! } });
    expect(s.leaks(saved)).toBe(false);
  });

  it('heals a baseline from a record another stack holds once that was read', async () => {
    const s = scenario(pair, REFERENCE);
    const other = stateOf('Other', { Child: s.child });
    const { backend, saved } = backendOver({ 'cdkd/Other/us-east-1/state.json': other });
    await backend.getState('Other', 'us-east-1', { readOnly: true });
    await backend.saveState('S', 'us-east-1', stateOf('S', { Parent: s.parent(s.live) }));
    expect(s.leaks(saved)).toBe(false);
  });

  it('heals an IAM baseline from a record of another region, and no regional one', async () => {
    const save = async (pairOf: string) => {
      const s = scenario(pairOf, REFERENCE);
      const other = stateOf('Other', { Child: s.child });
      const { backend, saved } = backendOver({ 'cdkd/Other/eu-west-1/state.json': other });
      await backend.getState('Other', 'eu-west-1', { readOnly: true });
      await backend.saveState('S', 'us-east-1', stateOf('S', { Parent: s.parent(s.live) }));
      return s.leaks(saved);
    };
    expect(await save('AWS::IAM::RolePolicy|AWS::IAM::Role|Policies')).toBe(false);
    expect(await save(pair)).toBe(true);
  });

  it('do not take a member the parent now declares', async () => {
    const live = [{ PolicyName: 'sib', PolicyDocument: { Sid: 'readable' } }];
    const s = scenario('AWS::IAM::RolePolicy|AWS::IAM::Role|Policies', REFERENCE);
    const parent = { ...s.parent({ Policies: live }), properties: { Policies: live } };
    const next = { Parent: parent };
    pruneMembersSiblingsStoppedWriting({ Parent: s.parent(s.clean), Child: s.child }, next);
    expect(next.Parent.observedProperties).toEqual({ Policies: live });
    const state = stateOf('S', { Parent: s.parent(s.clean), Child: s.child });
    const { backend, saved } = backendOver({ 'cdkd/S/us-east-1/state.json': state });
    await backend.getState('S', 'us-east-1');
    await backend.saveState('S', 'us-east-1', stateOf('S', next));
    expect(saved[0]!.resources['Parent']!.observedProperties).toEqual({ Policies: live });
    // While the separate record still exists, the member may be its own.
    expect(
      s.leaks(resourcesWithoutRedactedSiblingMembers({ Parent: { ...parent, observedProperties: s.live }, Child: s.child }))
    ).toBe(false);
  });

  it.each(['orphans', 'supersededResources'] as const)('are siblings when kept in %s', (list) => {
    const s = scenario(pair, REFERENCE);
    const context = buildReadCurrentStateContext(
      { resources: {}, [list]: [{ logicalId: 'Child', state: s.child }] },
      'Parent'
    );
    expect(Object.keys(context.siblings!)).toEqual([`Child (${list}[0])`]);
  });
});

describe('a readback no known record explains', () => {
  it.each(Object.keys(CASES))('finds the member of an unknown sibling unexplained: %s', (key) => {
    const s = scenario(key, REFERENCE);
    const known = (siblings: Record<string, ResourceState>) =>
      hasUnexplainedMember(s.parentType, s.parentId, s.live, { ...s.properties, ...s.clean }, siblings);
    expect(known({})).toBe(true);
    expect(known({ Child: s.child })).toBe(false);
  });

  it('is not a bucket with the event bridge flag off', () => {
    const live = { NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: false } } };
    expect(hasUnexplainedMember('AWS::S3::Bucket', 'b', live, {}, {})).toBe(false);
  });
});
