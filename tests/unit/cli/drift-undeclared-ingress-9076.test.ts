import { describe, expect, it } from 'vite-plus/test';
import { refuseCcGroupRevertChangingRules } from '../../../src/provisioning/providers/ec2/sg-revert-guard.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import {
  customWriterRevertRefusal,
  siblingRecordEntries,
  unattributableIngressRevertRefusal,
} from '../../../src/cli/commands/drift/revert-sibling.js';
import { createCrossStackWriterLoader } from '../../../src/deployment/cross-stack-writers.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import { siblingOwnedRevertDesired } from '../../../src/provisioning/sibling-owned-members.js';
import { withoutOutsideMembers } from '../../../src/deployment/outside-members.js';
import { siblingWrittenKeys } from '../../../src/provisioning/cc-unset-at-capture.js';
import { SIBLING_WRITE_PAIRS } from '../../../src/provisioning/sibling-owned-members/pairs.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import type { ReadCurrentStateContext } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#9076: a rule added by hand to a group that declares no inline ingress was never
 * reported, because another resource type can write the list. Drift and the baseline a later
 * deploy or rollback stores are driven from ONE table, so neither can hide what the other reports.
 */
type Bag = Record<string, unknown>;
type Siblings = NonNullable<ReadCurrentStateContext['siblings']>;

const GROUP = 'sg-0123456789abcdef0';
const NAME = 'the-group';
const HAND = { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: '0.0.0.0/0' };
const OWN = { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '10.0.0.0/16' };
const SECRET = '{{resolve:secretsmanager:s:SecretString}}';

const sibling = (resourceType: string, properties: Bag): Siblings[string] => ({
  resourceType,
  physicalId: 'x',
  properties,
  attributes: {},
});
const rule = (properties: Bag): Siblings[string] =>
  sibling('AWS::EC2::SecurityGroupIngress', properties);
const emr = (instances: unknown): Siblings[string] =>
  sibling('AWS::EMR::Cluster', { Instances: instances });

const record = (properties: Bag, observed: Bag): ResourceState => ({
  physicalId: GROUP,
  resourceType: 'AWS::EC2::SecurityGroup',
  properties,
  observedProperties: observed,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});

const provider = new EC2Provider();

async function drifted(
  live: unknown[],
  siblings: Siblings | undefined,
  recorded: unknown[] = [],
  extra: Partial<ResourceState> = {},
  properties: Bag = {}
): Promise<string[]> {
  const observed = { GroupName: NAME, SecurityGroupIngress: recorded };
  const changes = await computeDriftChanges({
    resource: { ...record(properties, observed), ...extra },
    logicalId: 'Sg',
    provider,
    comparisonBaseline: observed,
    aws: { GroupName: NAME, SecurityGroupIngress: live },
    resolvePrincipalUniqueId: async () => undefined,
    ...(siblings !== undefined && { readContext: { siblings } }),
  });
  return changes.map((c) => c.path);
}

/** What the next deploy or rollback that updates the group records. */
const stored = (live: unknown[], siblings: Siblings | undefined): unknown =>
  withoutOutsideMembers(
    record({}, {}),
    { GroupName: NAME, SecurityGroupIngress: live },
    { GroupName: NAME, SecurityGroupIngress: [] },
    siblings === undefined ? undefined : { siblings }
  )['SecurityGroupIngress'];

const REPORTED: Array<[string, unknown[], Siblings]> = [
  ['nothing else writes the group', [HAND], {}],
  ['a separate rule is there too', [OWN, HAND], { R: rule({ GroupId: GROUP, ...OWN }) }],
  ['only another group has a separate rule', [HAND], { R: rule({ GroupId: 'sg-other', ...HAND }) }],
  ['a rule names another group by name', [HAND], { R: rule({ GroupName: 'other', ...OWN }) }],
  [
    'an EMR cluster names other groups',
    [HAND],
    { E: emr({ EmrManagedMasterSecurityGroup: 'sg-a', EmrManagedSlaveSecurityGroup: 'sg-b' }) },
  ],
  ['an EMR cluster names no group', [HAND], { E: emr({}) }],
];

const QUIET: Array<[string, unknown[], Siblings]> = [
  ['the only live rule is a separate one', [OWN], { R: rule({ GroupId: GROUP, ...OWN }) }],
  [
    'a rule names the group by name',
    [OWN],
    { R: rule({ GroupName: NAME, ...OWN }) },
  ],
  ['a rule whose group is redacted', [OWN], { R: rule({ GroupId: SECRET, ...OWN }) }],
  ['a rule that names no group', [OWN], { R: rule({ ...OWN }) }],
  [
    'a rule whose peer AWS reads back by id',
    [{ IpProtocol: 'tcp', FromPort: 1, ToPort: 1, SourceSecurityGroupId: 'sg-peer' }],
    {
      R: rule({
        GroupId: GROUP,
        IpProtocol: 'tcp',
        FromPort: 1,
        ToPort: 1,
        SourceSecurityGroupName: 'peer',
      }),
    },
  ],
  [
    'a rule whose ports cannot be read',
    [OWN],
    { R: rule({ GroupId: GROUP, ...OWN, FromPort: 'x' }) },
  ],
  [
    'a rule with two sources, which AWS holds as two rules',
    [OWN, { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIpv6: '::/0' }],
    { R: rule({ GroupId: GROUP, ...OWN, CidrIpv6: '::/0' }) },
  ],
  [
    'a rule of all traffic sent with ports, which AWS drops',
    [{ IpProtocol: '-1', CidrIp: '10.0.0.0/16' }],
    { R: rule({ GroupId: GROUP, IpProtocol: '-1', FromPort: 0, ToPort: 65535, CidrIp: '10.0.0.0/16' }) },
  ],
  [
    'a rule of another protocol sent with ports',
    [{ IpProtocol: '50', CidrIp: '10.0.0.0/16' }],
    { R: rule({ GroupId: GROUP, IpProtocol: '50', FromPort: 0, ToPort: 0, CidrIp: '10.0.0.0/16' }) },
  ],
  ...(
    ['EmrManagedMasterSecurityGroup', 'EmrManagedSlaveSecurityGroup', 'ServiceAccessSecurityGroup'] as const
  ).map((key): [string, unknown[], Siblings] => [
    `an EMR cluster manages the group as ${key}`,
    [HAND],
    { E: emr({ [key]: GROUP }) },
  ]),
  [
    'an EMR cluster whose group is redacted',
    [HAND],
    { E: emr({ EmrManagedMasterSecurityGroup: SECRET }) },
  ],
  ['an EMR cluster whose Instances is unreadable', [HAND], { E: emr('***') }],
];

describe('an ingress rule added to a group that declares none (#9076)', () => {
  it.each(REPORTED)('is drift: %s', async (_label, live, siblings) => {
    expect(await drifted(live, siblings)).toEqual(['SecurityGroupIngress']);
  });

  it.each(REPORTED)('and the next write does not record it: %s', (_label, live, siblings) => {
    expect(stored(live, siblings)).toEqual(live.filter((r) => r !== HAND));
  });

  it('is drift where an update recorded the list as another writer’s', async () => {
    const siblings = { R: rule({ GroupId: GROUP, ...OWN }) };
    const extra = { undeclaredWrittenKeys: ['SecurityGroupIngress'] };
    expect(await drifted([OWN, HAND], siblings, [OWN], extra)).toEqual(['SecurityGroupIngress']);
    expect(await drifted([OWN], siblings, [OWN], extra)).toEqual([]);
  });

  it('is not drift once recorded, and its later removal is not either', async () => {
    expect(await drifted([HAND], {}, [HAND])).toEqual([]);
    expect(await drifted([], {}, [HAND])).toEqual([]);
  });

  it('leaves a declared list to the ordinary comparison', async () => {
    const properties = { SecurityGroupIngress: [OWN] };
    expect(await drifted([OWN, HAND], undefined, [OWN], {}, properties)).toEqual([
      'SecurityGroupIngress',
    ]);
  });
});

describe('a rule cdkd cannot tell from another writer’s stays quiet (#9076)', () => {
  it.each(QUIET)('%s', async (_label, live, siblings) => {
    expect(await drifted(live, siblings)).toEqual([]);
    expect(stored(live, siblings)).toEqual(live);
  });

  it('no record of the other resources', async () => {
    expect(await drifted([HAND], undefined)).toEqual([]);
    expect(stored([HAND], undefined)).toEqual([HAND]);
  });
});

/** Quiet because cdkd knows whose the rule is, so a hand-added one beside it can go. */
const ATTRIBUTABLE = new Set(['a rule of all traffic sent with ports, which AWS drops']);

describe('--revert never removes a rule something else may own (#9076)', () => {
  const report = (
    resources: Record<string, Partial<ResourceState>>,
    recorded: unknown[] = [OWN],
    state: Bag = {}
  ): Parameters<typeof customWriterRevertRefusal>[1] =>
    ({
      state: {
        resources: {
          Sg: record({}, { GroupName: NAME, SecurityGroupIngress: recorded }),
          ...resources,
        },
        ...state,
      },
    }) as never;
  const outcome = {
    logicalId: 'Sg',
    changes: [{ path: 'SecurityGroupIngress', stateValue: [OWN], awsValue: [OWN, HAND] }],
  };

  it.each(['orphans', 'supersededResources'])(
    'a separate rule left in AWS under %s stops a Cloud Control group',
    (key) => {
      const kept = { ...rule({ GroupId: GROUP, ...OWN }), dependencies: [] };
      const entries = siblingRecordEntries(
        report({}, [OWN], { [key]: [{ logicalId: 'R', state: kept }] }),
        'Sg'
      );
      const live = { SecurityGroupIngress: [{ ...OWN, FromPort: 444, ToPort: 444 }] };
      const send = (): void =>
        refuseCcGroupRevertChangingRules(
          'Sg', GROUP, 'AWS::EC2::SecurityGroup', { SecurityGroupIngress: [] }, live, entries, NAME
        );
      expect(send).toThrow('replaces the whole list');
    }
  );

  it.each([
    ['depends on the group', { dependencies: ['Sg'], properties: {} }],
    ['names the group by name', { dependencies: [], properties: { Create: `{"GroupName":"${NAME}"}` } }],
    ['holds a redacted value', { dependencies: [], properties: { G: '***' } }],
    ['names the group', { dependencies: [], properties: { Create: `{"GroupId":"${GROUP}"}` } }],
  ])('a custom resource that %s, over a recorded rule', (_label, extra) => {
    const writer = { resourceType: 'Custom::AWS', physicalId: 'c', ...extra };
    expect(customWriterRevertRefusal(outcome, report({ C: writer }))).toContain('Custom::AWS');
    expect(customWriterRevertRefusal(outcome, report({}))).toBeUndefined();
    for (const G of [`my-${NAME}-2`, `/${NAME}/version`, `${NAME}.prod`, `{"Name":"/${NAME}"}`]) {
      const other = { ...writer, dependencies: [], properties: { G } };
      expect(customWriterRevertRefusal(outcome, report({ C: other })), G).toBeUndefined();
    }
  });

  it('a writer cdkd cannot tell apart that appeared after a rule was recorded', () => {
    for (const [label, , siblings] of QUIET.slice(1)) {
      const refusal = unattributableIngressRevertRefusal(outcome, report(siblings));
      expect(refusal !== undefined, label).toBe(!ATTRIBUTABLE.has(label));
    }
    for (const [label, , siblings] of REPORTED) {
      expect(unattributableIngressRevertRefusal(outcome, report(siblings)), label).toBeUndefined();
    }
  });

  it('a custom resource that only names a resource leaves the revert of its other keys alone', () => {
    const tagged = { ...outcome, changes: [{ path: 'Tags', stateValue: [], awsValue: [{ Key: 'k', Value: 'v' }] }] };
    const names = { resourceType: 'Custom::AWS', physicalId: 'c', dependencies: [], properties: { G: GROUP } };
    const untagged = report({ C: names });
    untagged.state.resources['Sg']!.observedProperties = { Tags: [] };
    expect(customWriterRevertRefusal(tagged, untagged)).toBeUndefined();
    names.dependencies = ['Sg'] as never;
    expect(customWriterRevertRefusal(tagged, untagged)).toContain('depends on this resource');
  });

  it.each(['orphans', 'supersededResources'])('another stack leaves a separate rule under %s', async (key) => {
    const kept = { logicalId: 'R', state: { ...rule({ GroupId: GROUP, ...OWN }), dependencies: [] } };
    const load = createCrossStackWriterLoader(
      { getState: async () => ({ state: { resources: {}, [key]: [kept] }, etag: 'e' }) } as never,
      [{ stackName: 'Other', region: 'us-east-1' }]
    );
    const { siblings } = await load('Own', 'us-east-1', { resources: { Sg: record({}, {}) } } as never);
    expect(await drifted([OWN], siblings as Siblings)).toEqual([]);
    expect(await drifted([OWN, HAND], siblings as Siblings)).toEqual(['SecurityGroupIngress']);
  });

  it.each([
    ['the snapshot', { GroupName: NAME }, [HAND], ['SecurityGroupIngress']],
    ['the read', { GroupName: NAME, SecurityGroupIngress: [] }, undefined, []],
    ['both', { GroupName: NAME }, undefined, []],
  ])('an empty list left out of %s, as Cloud Control may', async (_label, observed, live, expected) => {
    const changes = await computeDriftChanges({
      resource: record({}, observed),
      logicalId: 'Sg',
      provider,
      comparisonBaseline: observed,
      aws: { GroupName: NAME, ...(live && { SecurityGroupIngress: live }) },
      resolvePrincipalUniqueId: async () => undefined,
      readContext: { siblings: {} },
    });
    expect(changes.map((c) => c.path)).toEqual(expected);
    if (live === undefined) return;
    const aws = { GroupName: NAME, SecurityGroupIngress: [OWN, HAND] };
    const siblings = { R: rule({ GroupId: GROUP, ...OWN }) };
    expect(
      siblingOwnedRevertDesired('AWS::EC2::SecurityGroup', GROUP, observed, aws, {}, { siblings })['SecurityGroupIngress']
    ).toEqual([OWN]);
  });

  it.each(['orphans', 'supersededResources'])('a separate rule left in AWS under %s', async (key) => {
    const kept = { logicalId: 'R', state: { ...rule({ GroupId: GROUP, ...OWN }), dependencies: [] } };
    const state = { resources: { Sg: record({}, {}) }, [key]: [kept] };
    const { siblings } = buildReadCurrentStateContext(state as never, 'Sg');
    expect(await drifted([OWN], siblings)).toEqual([]);
    expect(await drifted([OWN, HAND], siblings)).toEqual(['SecurityGroupIngress']);
  });
});

/**
 * Every whole top-level key another resource type writes is skipped while undeclared and recorded
 * empty. Each needs a decision here: `compared`, or why an addition stays unreported.
 */
const COMPARED = 'compared';
const IAM = 'compared by the undeclared-grant rule (#6627)';
const LIVE = 'a scaler or service moves the value at run time, so AWS is right';
const ATTACHED = 'services attach these by themselves (EBS, ECS, load balancers)';
const SETTING = 'one value, not a list: a change cannot be told from the other resource’s write';
const UNCOMPARED = 'undeclaredUncomparedDriftKeys, documented: any writer in any stack';
const on = (type: string, keys: readonly string[], verdict: string): [string, string][] =>
  keys.map((key) => [`${type}.${key}`, verdict]);

const VERDICTS: Readonly<Record<string, string>> = Object.fromEntries([
  ...on('AWS::EC2::SecurityGroup', ['SecurityGroupIngress'], COMPARED),
  ...on('AWS::EC2::SecurityGroup', ['SecurityGroupEgress'], 'separateEgressComparedKeys: AWS adds a default'),
  ...on('AWS::IAM::Role', ['ManagedPolicyArns', 'Policies'], IAM),
  ...on('AWS::IAM::Group', ['ManagedPolicyArns', 'Policies'], IAM),
  ...on('AWS::IAM::User', ['Groups', 'ManagedPolicyArns', 'Policies'], IAM),
  ...on('AWS::IAM::ManagedPolicy', ['Groups', 'Roles', 'Users'], UNCOMPARED),
  ...on('AWS::S3::Bucket', ['NotificationConfiguration'], UNCOMPARED),
  ...on('AWS::Events::EventBus', ['Policy'], 'compared by statement, drift-event-bus-statements-9082.test.ts'),
  ...['RDS', 'DocDB', 'Neptune'].flatMap((service) =>
    on(`AWS::${service}::GlobalCluster`, ['SourceDBClusterIdentifier'], UNCOMPARED)
  ),
  ...on('AWS::AccessAnalyzer::Analyzer', ['ArchiveRules'], 'compared by rule name, drift-undeclared-archive-rules-9082.test.ts'),
  ...on(
    'AWS::AutoScaling::AutoScalingGroup',
    ['DesiredCapacity', 'MaxSize', 'MinSize'],
    LIVE
  ),
  ...on('AWS::AutoScaling::AutoScalingGroup', ['LifecycleHookSpecificationList'], 'CodeDeploy adds its own hooks'),
  ...on('AWS::ECS::Service', ['DesiredCount'], LIVE),
  ...on('AWS::EMR::InstanceGroupConfig', ['InstanceCount'], LIVE),
  ...on('AWS::ElastiCache::CacheCluster', ['NumCacheNodes'], LIVE),
  ...on('AWS::ElastiCache::ReplicationGroup', ['NumNodeGroups', 'ReplicasPerNodeGroup'], LIVE),
  ...on('AWS::EC2::Instance', ['BlockDeviceMappings', 'NetworkInterfaces', 'Volumes'], ATTACHED),
  ...on('AWS::EC2::EIP', ['InstanceId'], SETTING),
  ...on('AWS::EC2::Subnet', ['Ipv6CidrBlock'], SETTING),
  ...on('AWS::EC2::VPC', ['VpcEncryptionControl'], SETTING),
  ...on('AWS::Route53::HostedZone', ['QueryLoggingConfig'], SETTING),
  ...on('AWS::ECS::Cluster', ['CapacityProviders', 'DefaultCapacityProviderStrategy'], SETTING),
  ...on('AWS::SNS::Topic', ['Subscription'], 'subscribers add themselves, and a revert would cut them off'),
]);

describe('every undeclared key another resource type writes has a verdict (#9076)', () => {
  const population = [...siblingWrittenKeys()].flatMap(([type, keys]) =>
    [...keys].map((key) => `${type}.${key}`)
  );

  it('and no verdict is stale', () => {
    expect(population.sort()).toEqual(Object.keys(VERDICTS).sort());
  });

  it('and each writer of the compared list is one the attribution knows', () => {
    const writers = SIBLING_WRITE_PAIRS.filter(
      (pair) =>
        pair.parent === 'AWS::EC2::SecurityGroup' &&
        pair.verdict !== 'none' &&
        pair.key.split('/').some((part) => part.trim() === 'SecurityGroupIngress')
    ).map((pair) => `${pair.child} ${pair.verdict}`);
    // EMR writes its rules itself, so it has no row.
    expect(writers).toEqual(['AWS::EC2::SecurityGroupIngress helper']);
  });
});
