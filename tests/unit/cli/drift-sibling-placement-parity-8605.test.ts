import { describe, it, expect } from 'vite-plus/test';
import { createCrossStackWriterLoader } from '../../../src/cli/commands/drift/cross-stack-writers.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import {
  SIBLING_WRITE_PAIRS,
  formatOwnedPath,
  scalingOwnedPaths,
  siblingOwnedRevertDesired,
  stripSiblingOwnedParentMembers,
  SIBLING_OWNED_ROWS,
  withoutLostUndeclaredMembers,
} from '../../../src/provisioning/sibling-owned-members.js';
import { undeclaredUncomparedDriftKeys } from '../../../src/cli/commands/drift/baseline-keys.js';
import { unsetAtCaptureDriftKeys } from '../../../src/provisioning/cc-unset-at-capture.js';
import type { ReadCurrentStateContext } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { SCALING_TARGET_SAMPLES } from '../provisioning/_scaling-target-samples.js';

/**
 * go-to-k/cdkd#8605, the class test: for EVERY pair `SIBLING_WRITE_PAIRS`
 * records as writing (any verdict but `none`), a writer recorded by ANOTHER
 * stack of the bucket's region decides drift and `--revert` exactly as the
 * same writer recorded by the drifted stack. The other-stack writer comes in
 * through the real loader (`createCrossStackWriterLoader`), so its gate is
 * exercised per parent type.
 *
 * Every pair needs a sample here: a new pair fails until it gets one. A pair
 * whose rule is TYPE-LEVEL (it never looks at which resource writes) is
 * placement-free by construction; its sample asserts that rule instead.
 */

type Writer = { resourceType: string; physicalId?: string; properties: Record<string, unknown> };
interface ContextSample {
  kind: 'context';
  parentId: string;
  properties: Record<string, unknown>;
  writer: Writer;
  baseline: Record<string, unknown>;
  aws: Record<string, unknown>;
}
interface TypeLevelSample {
  kind: 'type-level';
  rule: 'undeclared-uncompared' | 'unset-at-capture';
}
type Sample = ContextSample | TypeLevelSample;

const ROLE = 'p1';
const DOC = { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'sqs:*', Resource: '*' }] };
const inline = (field: string): Sample => ({
  kind: 'context',
  parentId: ROLE,
  properties: {},
  writer: {
    resourceType: 'AWS::IAM::Policy',
    physicalId: 'P',
    properties: { PolicyName: 'P', PolicyDocument: DOC, [field]: [ROLE] },
  },
  baseline: { Policies: [] },
  aws: { Policies: [{ PolicyName: 'P', PolicyDocument: DOC }] },
});
const standalone = (type: string, field: string): Sample => ({
  ...(inline('Roles') as ContextSample),
  writer: {
    resourceType: type,
    physicalId: `P|${ROLE}`,
    properties: { PolicyName: 'P', PolicyDocument: DOC, [field]: ROLE },
  },
});
const managed = (field: string): Sample => ({
  kind: 'context',
  parentId: ROLE,
  properties: {},
  writer: {
    resourceType: 'AWS::IAM::ManagedPolicy',
    physicalId: 'arn:aws:iam::111111111111:policy/m',
    properties: { PolicyDocument: DOC, [field]: [ROLE] },
  },
  baseline: { ManagedPolicyArns: [] },
  aws: { ManagedPolicyArns: ['arn:aws:iam::111111111111:policy/m'] },
});
const ecsAssociation: Sample = {
  kind: 'context',
  parentId: 'c1',
  properties: { ClusterName: 'c1' },
  writer: {
    resourceType: 'AWS::ECS::ClusterCapacityProviderAssociations',
    physicalId: 'a',
    properties: {
      Cluster: 'c1',
      CapacityProviders: ['FARGATE'],
      DefaultCapacityProviderStrategy: [{ CapacityProvider: 'FARGATE', Weight: 1 }],
    },
  },
  baseline: { ClusterName: 'c1', CapacityProviders: [], DefaultCapacityProviderStrategy: [] },
  aws: {
    ClusterName: 'c1',
    CapacityProviders: ['FARGATE'],
    DefaultCapacityProviderStrategy: [{ CapacityProvider: 'FARGATE', Weight: 1 }],
  },
};
const ASG_SIZES = { DesiredCapacity: '2', MinSize: '1', MaxSize: '4' };
const asgWriter = (resourceType: string, properties: Record<string, unknown>): Sample => ({
  kind: 'context',
  parentId: 'asg1',
  properties: ASG_SIZES,
  writer: { resourceType, physicalId: 'w', properties },
  baseline: ASG_SIZES,
  aws: { ...ASG_SIZES, DesiredCapacity: '3' },
});
const sgRule = (type: string, rule: Record<string, unknown>, key: string): Sample => ({
  kind: 'context',
  parentId: 'sg-0aaaaaaaaaaaaaaaa',
  properties: { [key]: [] },
  writer: { resourceType: type, physicalId: 'r', properties: { GroupId: 'sg-0aaaaaaaaaaaaaaaa', ...rule } },
  baseline: { [key]: [] },
  aws: { [key]: [rule] },
});

const SAMPLES: Record<string, Sample> = {
  'AWS::ECS::ClusterCapacityProviderAssociations|AWS::ECS::Cluster|CapacityProviders': ecsAssociation,
  'AWS::ECS::ClusterCapacityProviderAssociations|AWS::ECS::Cluster|DefaultCapacityProviderStrategy':
    ecsAssociation,
  'AWS::SNS::Subscription|AWS::SNS::Topic|Subscription': {
    kind: 'context',
    parentId: 'arn:aws:sns:us-east-1:111111111111:t',
    properties: {},
    writer: {
      resourceType: 'AWS::SNS::Subscription',
      physicalId: 's',
      properties: {
        TopicArn: 'arn:aws:sns:us-east-1:111111111111:t',
        Protocol: 'sqs',
        Endpoint: 'arn:aws:sqs:us-east-1:111111111111:q',
      },
    },
    baseline: { Subscription: [] },
    aws: { Subscription: [{ Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:111111111111:q' }] },
  },
  'AWS::AutoScaling::LifecycleHook|AWS::AutoScaling::AutoScalingGroup|LifecycleHookSpecificationList': {
    kind: 'context',
    parentId: 'asg1',
    properties: {},
    writer: {
      resourceType: 'AWS::AutoScaling::LifecycleHook',
      physicalId: 'h',
      properties: {
        AutoScalingGroupName: 'asg1',
        LifecycleHookName: 'h',
        LifecycleTransition: 'autoscaling:EC2_INSTANCE_LAUNCHING',
      },
    },
    baseline: { LifecycleHookSpecificationList: [] },
    aws: {
      LifecycleHookSpecificationList: [
        { LifecycleHookName: 'h', LifecycleTransition: 'autoscaling:EC2_INSTANCE_LAUNCHING' },
      ],
    },
  },
  'AWS::EMR::InstanceGroupConfig|AWS::EMR::Cluster|Instances.TaskInstanceGroups': {
    kind: 'context',
    parentId: 'j-1',
    properties: {},
    writer: {
      resourceType: 'AWS::EMR::InstanceGroupConfig',
      physicalId: 'ig-1',
      properties: { JobFlowId: 'j-1', InstanceRole: 'TASK', Name: 't', InstanceType: 'm5.xlarge', InstanceCount: 1 },
    },
    baseline: { Instances: { TaskInstanceGroups: [] } },
    aws: { Instances: { TaskInstanceGroups: [{ Name: 't', InstanceType: 'm5.xlarge', InstanceCount: 1 }] } },
  },
  'AWS::EMR::InstanceFleetConfig|AWS::EMR::Cluster|Instances.TaskInstanceFleets': {
    kind: 'context',
    parentId: 'j-1',
    properties: {},
    writer: {
      resourceType: 'AWS::EMR::InstanceFleetConfig',
      physicalId: 'if-1',
      properties: { ClusterId: 'j-1', InstanceFleetType: 'TASK', Name: 'f' },
    },
    baseline: { Instances: { TaskInstanceFleets: [] } },
    aws: { Instances: { TaskInstanceFleets: [{ Name: 'f' }] } },
  },
  'AWS::EC2::VolumeAttachment|AWS::EC2::Instance|Volumes': {
    kind: 'context',
    parentId: 'i-1',
    properties: {},
    writer: {
      resourceType: 'AWS::EC2::VolumeAttachment',
      physicalId: 'va',
      properties: { InstanceId: 'i-1', VolumeId: 'vol-1', Device: '/dev/sdf' },
    },
    baseline: { Volumes: [] },
    aws: { Volumes: [{ VolumeId: 'vol-1', Device: '/dev/sdf' }] },
  },
  'AWS::EC2::NetworkInterfaceAttachment|AWS::EC2::Instance|NetworkInterfaces': {
    kind: 'context',
    parentId: 'i-1',
    properties: {},
    writer: {
      resourceType: 'AWS::EC2::NetworkInterfaceAttachment',
      physicalId: 'na',
      properties: { InstanceId: 'i-1', NetworkInterfaceId: 'eni-1', DeviceIndex: '1' },
    },
    baseline: { NetworkInterfaces: [] },
    aws: { NetworkInterfaces: [{ NetworkInterfaceId: 'eni-1', DeviceIndex: '1' }] },
  },
  'AWS::EC2::EIPAssociation|AWS::EC2::EIP|InstanceId': {
    kind: 'context',
    parentId: '1.2.3.4|eipalloc-1',
    properties: {},
    writer: {
      resourceType: 'AWS::EC2::EIPAssociation',
      physicalId: 'eipassoc-1',
      properties: { AllocationId: 'eipalloc-1', InstanceId: 'i-1' },
    },
    baseline: {},
    aws: { InstanceId: 'i-1' },
  },
  'AWS::Route53::QueryLoggingConfig|AWS::Route53::HostedZone|QueryLoggingConfig': {
    kind: 'context',
    parentId: 'Z1',
    properties: {},
    writer: {
      resourceType: 'AWS::Route53::QueryLoggingConfig',
      physicalId: 'q',
      properties: { HostedZoneId: 'Z1', CloudWatchLogsLogGroupArn: 'arn:aws:logs:us-east-1:111111111111:log-group:l' },
    },
    baseline: {},
    aws: { QueryLoggingConfig: { CloudWatchLogsLogGroupArn: 'arn:aws:logs:us-east-1:111111111111:log-group:l' } },
  },
  'AWS::AccessAnalyzer::ArchiveRule|AWS::AccessAnalyzer::Analyzer|ArchiveRules': {
    kind: 'context',
    parentId: 'arn:aws:access-analyzer:us-east-1:111111111111:analyzer/an',
    properties: {},
    writer: {
      resourceType: 'AWS::AccessAnalyzer::ArchiveRule',
      physicalId: 'r',
      properties: { AnalyzerName: 'an', RuleName: 'r', Filter: [] },
    },
    baseline: { ArchiveRules: [] },
    aws: { ArchiveRules: [{ RuleName: 'r', Filter: [] }] },
  },
  'AWS::IAM::Policy|AWS::IAM::Role|Policies': inline('Roles'),
  'AWS::IAM::Policy|AWS::IAM::User|Policies': inline('Users'),
  'AWS::IAM::Policy|AWS::IAM::Group|Policies': inline('Groups'),
  'AWS::IAM::RolePolicy|AWS::IAM::Role|Policies': standalone('AWS::IAM::RolePolicy', 'RoleName'),
  'AWS::IAM::UserPolicy|AWS::IAM::User|Policies': standalone('AWS::IAM::UserPolicy', 'UserName'),
  'AWS::IAM::GroupPolicy|AWS::IAM::Group|Policies': standalone('AWS::IAM::GroupPolicy', 'GroupName'),
  'AWS::IAM::ManagedPolicy|AWS::IAM::Role|ManagedPolicyArns': managed('Roles'),
  'AWS::IAM::ManagedPolicy|AWS::IAM::User|ManagedPolicyArns': managed('Users'),
  'AWS::IAM::ManagedPolicy|AWS::IAM::Group|ManagedPolicyArns': managed('Groups'),
  'AWS::IAM::UserToGroupAddition|AWS::IAM::User|Groups': {
    kind: 'context',
    parentId: ROLE,
    properties: {},
    writer: {
      resourceType: 'AWS::IAM::UserToGroupAddition',
      physicalId: `g|${ROLE}`,
      properties: { GroupName: 'g', Users: [ROLE] },
    },
    baseline: { Groups: [] },
    aws: { Groups: ['g'] },
  },
  'AWS::EC2::SecurityGroupIngress|AWS::EC2::SecurityGroup|SecurityGroupIngress': sgRule(
    'AWS::EC2::SecurityGroupIngress',
    { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, SourceSecurityGroupId: 'sg-0bbbbbbbbbbbbbbbb' },
    'SecurityGroupIngress'
  ),
  'AWS::EC2::SecurityGroupEgress|AWS::EC2::SecurityGroup|SecurityGroupEgress': sgRule(
    'AWS::EC2::SecurityGroupEgress',
    { IpProtocol: 'tcp', FromPort: 8080, ToPort: 8080, DestinationSecurityGroupId: 'sg-0bbbbbbbbbbbbbbbb' },
    'SecurityGroupEgress'
  ),
  'AWS::AutoScaling::ScalingPolicy|AWS::AutoScaling::AutoScalingGroup|DesiredCapacity': asgWriter(
    'AWS::AutoScaling::ScalingPolicy',
    { AutoScalingGroupName: 'asg1' }
  ),
  'AWS::ECS::CapacityProvider|AWS::AutoScaling::AutoScalingGroup|DesiredCapacity': asgWriter(
    'AWS::ECS::CapacityProvider',
    {
      AutoScalingGroupProvider: {
        AutoScalingGroupArn:
          'arn:aws:autoscaling:us-east-1:111111111111:autoScalingGroup:u:autoScalingGroupName/asg1',
      },
    }
  ),
  'AWS::AutoScaling::ScheduledAction|AWS::AutoScaling::AutoScalingGroup|DesiredCapacity / MinSize / MaxSize':
    asgWriter('AWS::AutoScaling::ScheduledAction', { AutoScalingGroupName: 'asg1', MinSize: 1 }),
  'AWS::IAM::Role / User / Group|AWS::IAM::ManagedPolicy|Roles': { kind: 'type-level', rule: 'undeclared-uncompared' },
  'AWS::IAM::Role / User / Group|AWS::IAM::ManagedPolicy|Users': { kind: 'type-level', rule: 'undeclared-uncompared' },
  'AWS::IAM::Role / User / Group|AWS::IAM::ManagedPolicy|Groups': { kind: 'type-level', rule: 'undeclared-uncompared' },
  'AWS::RDS::DBCluster|AWS::RDS::GlobalCluster|SourceDBClusterIdentifier': {
    kind: 'type-level',
    rule: 'undeclared-uncompared',
  },
  'AWS::DocDB::DBCluster|AWS::DocDB::GlobalCluster|SourceDBClusterIdentifier': {
    kind: 'type-level',
    rule: 'undeclared-uncompared',
  },
  'AWS::Neptune::DBCluster|AWS::Neptune::GlobalCluster|SourceDBClusterIdentifier': {
    kind: 'type-level',
    rule: 'undeclared-uncompared',
  },
  'Custom::S3BucketNotifications|AWS::S3::Bucket|NotificationConfiguration': {
    kind: 'type-level',
    rule: 'undeclared-uncompared',
  },
  'AWS::Events::EventBusPolicy|AWS::Events::EventBus|Policy': { kind: 'type-level', rule: 'undeclared-uncompared' },
  'AWS::EC2::VolumeAttachment|AWS::EC2::Instance|BlockDeviceMappings': {
    kind: 'type-level',
    rule: 'undeclared-uncompared',
  },
  'AWS::EC2::SubnetCidrBlock|AWS::EC2::Subnet|Ipv6CidrBlock': { kind: 'type-level', rule: 'unset-at-capture' },
  'AWS::EC2::VPCEncryptionControl|AWS::EC2::VPC|VpcEncryptionControl': {
    kind: 'type-level',
    rule: 'unset-at-capture',
  },
};

const SCALABLE_TARGET = 'AWS::ApplicationAutoScaling::ScalableTarget';
const scalingDimension = (child: string): string | undefined =>
  /^AWS::ApplicationAutoScaling::ScalableTarget \((.+)\)$/.exec(child)?.[1];

/** The writing pairs, each with its sample (a scalable target's built from the shared table). */
const PAIRS = SIBLING_WRITE_PAIRS.filter((p) => p.verdict !== 'none').map((p) => {
  const key = `${p.child}|${p.parent}|${p.key}`;
  const dimension = scalingDimension(p.child);
  if (dimension === undefined) return { key, pair: p, sample: SAMPLES[key] };
  const s = SCALING_TARGET_SAMPLES[`${dimension}|${p.parent}`];
  const sample: Sample | undefined = s && {
    kind: 'context',
    parentId: s.physicalId,
    properties: s.properties ?? {},
    writer: {
      resourceType: SCALABLE_TARGET,
      physicalId: 'tgt',
      properties: { ResourceId: s.resourceId, ScalableDimension: dimension, ServiceNamespace: 'x' },
    },
    baseline: {},
    aws: {},
  };
  return { key, pair: p, sample };
});

const stateOf = (resources: Record<string, unknown>): StackState =>
  ({ resources }) as unknown as StackState;

/** What drift and `--revert` decide for the parent under `ctx`, owner labels left out. */
function decide(parent: string, s: ContextSample, ctx: ReadCurrentStateContext) {
  return {
    compared: stripSiblingOwnedParentMembers(parent, s.parentId, s.baseline, s.aws, s.properties, ctx),
    desired: siblingOwnedRevertDesired(parent, s.parentId, s.baseline, s.aws, s.properties, ctx),
    scalerOwned: scalingOwnedPaths(parent, s.parentId, s.properties, ctx).map((o) => formatOwnedPath(o.path)),
  };
}

describe('every writing pair has a sample', () => {
  it('a sample per pair, and no sample for a pair the table lacks', () => {
    expect(PAIRS.length).toBeGreaterThan(50);
    expect(PAIRS.filter((p) => p.sample === undefined).map((p) => p.key)).toEqual([]);
    const keys = new Set(PAIRS.map((p) => p.key));
    expect(Object.keys(SAMPLES).filter((k) => !keys.has(k))).toEqual([]);
  });
});

describe('a writer in another stack decides as the same writer in the drifted stack', () => {
  it.each(PAIRS.map((p) => [p.key, p] as const))('%s', async (_key, { pair, sample }) => {
    if (sample === undefined) return;
    if (sample.kind === 'type-level') {
      // The rule never looks at the writer, so its placement cannot matter.
      const key = pair.key.split(' / ')[0]!;
      if (sample.rule === 'undeclared-uncompared') {
        expect(undeclaredUncomparedDriftKeys(pair.parent, {})).toContain(key);
      } else {
        const compared = unsetAtCaptureDriftKeys(
          pair.parent,
          { observedProperties: {}, properties: {}, ccUnsetKeysAtCapture: [key] },
          { [key]: 'a-value-another-resource-wrote' }
        );
        expect(compared).not.toContain(key);
      }
      return;
    }
    const parent = { resourceType: pair.parent, physicalId: sample.parentId, properties: sample.properties };
    const same = buildReadCurrentStateContext(stateOf({ Parent: parent, Writer: sample.writer }), 'Parent');
    const alone = buildReadCurrentStateContext(stateOf({ Parent: parent }), 'Parent');
    const load = createCrossStackWriterLoader(
      {
        getState: async (name: string) =>
          name === 'Cons' ? ({ state: stateOf({ Writer: sample.writer }), etag: 'e' } as never) : null,
      } as never,
      [
        { stackName: 'Prod', region: 'us-east-1' },
        { stackName: 'Cons', region: 'us-east-1' },
      ]
    );
    const loaded = await load('Prod', 'us-east-1', stateOf({ Parent: parent }));
    const other = buildReadCurrentStateContext(stateOf({ Parent: parent }), 'Parent', loaded.siblings);

    expect(decide(pair.parent, sample, other)).toEqual(decide(pair.parent, sample, same));
    // Without the writer the parent decides otherwise: the sample exercises the pair.
    expect(decide(pair.parent, sample, alone)).not.toEqual(decide(pair.parent, sample, same));
    // A baseline that ABSORBED the writer's member (captured by a read that
    // saw no other-stack writers: a deploy, \`cdkd state refresh-observed\`,
    // \`cdkd import\`, a rollback's refresh) decides the same either way too.
    const absorbed = { ...sample, baseline: { ...sample.baseline, ...sample.aws } };
    expect(decide(pair.parent, absorbed, other)).toEqual(decide(pair.parent, absorbed, same));
  });
});

/**
 * go-to-k/cdkd#8605: a member a writer stopped writing is never added back.
 * Over every member-identity row and both security-group rule lists: a
 * recorded member the template does not declare and AWS no longer holds
 * leaves the baseline (the writer may live in another stack, whose deploy
 * cannot prune this one's baseline); declared, it stays and `--revert`
 * restores it. IAM principals keep their own one-way rule (#6627).
 */
describe('a member its writer stopped writing is not added back', () => {
  const rows = [
    ...SIBLING_OWNED_ROWS.filter((r) => r.identity !== undefined).map((r) => `${r.child}|${r.parent}|${r.key}`),
    'AWS::EC2::SecurityGroupIngress|AWS::EC2::SecurityGroup|SecurityGroupIngress',
    'AWS::EC2::SecurityGroupEgress|AWS::EC2::SecurityGroup|SecurityGroupEgress',
  ];
  it.each(rows)('%s', (key) => {
    const sample = SAMPLES[key];
    expect(sample?.kind).toBe('context');
    const s = sample as ContextSample;
    const parent = key.split('|')[1]!;
    const recorded = s.aws; // the baseline that held the member
    const live = s.baseline; // AWS without it
    const undeclared = withoutLostUndeclaredMembers(parent, recorded, live, {});
    const declared = withoutLostUndeclaredMembers(parent, recorded, live, recorded);
    if (parent.startsWith('AWS::IAM::')) {
      expect(undeclared).toBe(recorded);
    } else {
      expect(undeclared).toEqual(live);
      expect(declared).toBe(recorded);
    }
  });
});

describe('the one-way rule keeps what it cannot place', () => {
  const T = 'AWS::SNS::Topic';
  const own = { Protocol: 'email', Endpoint: 'ops@example.com' };
  const lost = { Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:111111111111:gone' };

  it('drops only the lost undeclared member of a list that also holds a declared one', () => {
    expect(
      withoutLostUndeclaredMembers(T, { Subscription: [own, lost] }, { Subscription: [] }, { Subscription: [own] })
    ).toEqual({ Subscription: [own] });
  });

  it.each([
    ['a declared member with a dynamic reference', { Subscription: [{ Protocol: 'email', Endpoint: '{{resolve:ssm:/x}}' }] }],
    ['a declared member with a mask', { Subscription: [{ Protocol: 'email', Endpoint: '***' }] }],
    ['a declared member with no identity', { Subscription: [{ Protocol: 'email' }] }],
  ])('keeps the whole list beside %s', (_l, declared) => {
    const baseline = { Subscription: [own, lost] };
    expect(withoutLostUndeclaredMembers(T, baseline, { Subscription: [own] }, declared)).toBe(baseline);
  });

  it('keeps the other keys of a nested container (EMR Instances)', () => {
    const group = { Name: 't', InstanceType: 'm5.xlarge', InstanceCount: 1 };
    const baseline = { Instances: { TaskInstanceGroups: [group], Ec2SubnetId: 'subnet-1' } };
    expect(
      withoutLostUndeclaredMembers('AWS::EMR::Cluster', baseline, { Instances: { TaskInstanceGroups: [] } }, {})
    ).toEqual({ Instances: { TaskInstanceGroups: [], Ec2SubnetId: 'subnet-1' } });
  });
});
