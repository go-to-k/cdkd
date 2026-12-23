import { describe, it, expect } from 'vite-plus/test';
import {
  SIBLING_OWNED_ROWS,
  SIBLING_WRITE_PAIRS,
  siblingOwnedRevertDesired,
  stripSiblingOwnedParentMembers,
  tableMembersSiblingsStoppedWriting,
  withoutStoppedTableMembers,
} from '../../../src/provisioning/sibling-owned-members.js';
import { pruneMembersSiblingsStoppedWriting } from '../../../src/deployment/deploy-engine/observed-capture.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { applyLifecycleHooksDiff } from '../../../src/provisioning/providers/asg/update-lists.js';
import {
  isLeafCertifiedBag,
  isSameGenerationBag,
  markLeafCertifiedBag,
  markSameGenerationBag,
} from '../../../src/deployment/secret-redaction.js';

/**
 * go-to-k/cdkd#6610: the table of child types that write into a parent's
 * property, per pair. End to end through `cdkd drift` / `--revert`:
 * `tests/unit/cli/drift-sibling-owned-members-6610.test.ts`.
 */

type Siblings = Record<string, { resourceType: string; physicalId?: string; properties: Record<string, unknown> }>;
const ctx = (siblings: Siblings) => ({ siblings });

const CLUSTER = 'my-cluster';
const association = (cluster: unknown = CLUSTER) => ({
  resourceType: 'AWS::ECS::ClusterCapacityProviderAssociations',
  physicalId: 'assoc',
  properties: {
    Cluster: cluster,
    CapacityProviders: ['FARGATE', 'FARGATE_SPOT'],
    DefaultCapacityProviderStrategy: [{ CapacityProvider: 'FARGATE', Weight: 1 }],
  },
});
const clusterBag = (providers: string[]) => ({
  ClusterName: CLUSTER,
  CapacityProviders: providers,
  DefaultCapacityProviderStrategy: providers.map((p) => ({ CapacityProvider: p, Weight: 1 })),
  ClusterSettings: [],
});

const TOPIC = 'arn:aws:sns:us-east-1:123456789012:topic';
const INLINE = { Protocol: 'email', Endpoint: 'ops@example.com' };
const SIB = { Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:123456789012:q' };
const STRANGER = { Protocol: 'email', Endpoint: 'evil@example.com' };
const subscription = (props: Record<string, unknown> = SIB, topic: unknown = TOPIC) => ({
  resourceType: 'AWS::SNS::Subscription',
  physicalId: 'sub-arn',
  properties: { TopicArn: topic, ...props },
});

const ROLE = 'my-role';
const policy = (name: string) => ({ PolicyName: name, PolicyDocument: { Version: '2012-10-17' } });

describe('SIBLING_WRITE_PAIRS', () => {
  it('records every table row as a `table` verdict and no pair twice', () => {
    const keys = SIBLING_WRITE_PAIRS.map((p) => `${p.child}|${p.parent}|${p.key}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(SIBLING_WRITE_PAIRS.filter((p) => p.verdict === 'table')).toHaveLength(
      SIBLING_OWNED_ROWS.length
    );
  });
});

describe('ECS cluster <- ClusterCapacityProviderAssociations (whole key)', () => {
  it.each([
    ['by name', CLUSTER],
    ['by ARN', `arn:aws:ecs:us-east-1:123456789012:cluster/${CLUSTER}`],
  ])('drops both lists from both sides when an association names the cluster %s', (_l, ref) => {
    const out = stripSiblingOwnedParentMembers(
      'AWS::ECS::Cluster',
      CLUSTER,
      clusterBag(['FARGATE']),
      clusterBag(['FARGATE', 'FARGATE_SPOT']),
      { ClusterName: CLUSTER },
      ctx({ Assoc: association(ref) })
    );
    expect(out.baseline).toEqual({ ClusterName: CLUSTER, ClusterSettings: [] });
    expect(out.aws).toEqual({ ClusterName: CLUSTER, ClusterSettings: [] });
  });

  it.each([
    ['no association', {}],
    ['an association naming another cluster', { Assoc: association('other') }],
  ])('keeps comparing the lists with %s', (_l, siblings) => {
    const baseline = clusterBag(['FARGATE']);
    const aws = clusterBag(['FARGATE', 'FARGATE_SPOT']);
    const out = stripSiblingOwnedParentMembers(
      'AWS::ECS::Cluster',
      CLUSTER,
      baseline,
      aws,
      { ClusterName: CLUSTER },
      ctx(siblings as Siblings)
    );
    expect(out.baseline).toBe(baseline);
    expect(out.aws).toBe(aws);
  });

  it('leaves both lists out when a redacted association target may be this cluster', () => {
    const out = stripSiblingOwnedParentMembers(
      'AWS::ECS::Cluster',
      CLUSTER,
      clusterBag(['FARGATE']),
      clusterBag(['FARGATE', 'FARGATE_SPOT']),
      { ClusterName: CLUSTER },
      ctx({ Assoc: association('{{resolve:ssm:/c}}') })
    );
    expect(out.baseline).toEqual({ ClusterName: CLUSTER, ClusterSettings: [] });
    expect(out.aws).toEqual({ ClusterName: CLUSTER, ClusterSettings: [] });
  });

  it('keeps comparing a list the cluster template declares itself', () => {
    const out = stripSiblingOwnedParentMembers(
      'AWS::ECS::Cluster',
      CLUSTER,
      clusterBag(['FARGATE']),
      clusterBag(['FARGATE', 'FARGATE_SPOT']),
      { ClusterName: CLUSTER, CapacityProviders: ['FARGATE'] },
      ctx({ Assoc: association() })
    );
    expect(out.baseline['CapacityProviders']).toEqual(['FARGATE']);
    expect(out.aws['CapacityProviders']).toEqual(['FARGATE', 'FARGATE_SPOT']);
    expect(out.aws['DefaultCapacityProviderStrategy']).toBeUndefined();
  });

  it('--revert drops the stale lists from the desired bag (the overlay sends the live ones)', () => {
    const live = clusterBag(['FARGATE', 'FARGATE_SPOT']);
    const desired = siblingOwnedRevertDesired(
      'AWS::ECS::Cluster',
      CLUSTER,
      { ...clusterBag(['FARGATE']), ClusterSettings: [{ Name: 'containerInsights', Value: 'enabled' }] },
      live,
      { ClusterName: CLUSTER },
      ctx({ Assoc: association() })
    );
    expect(desired['CapacityProviders']).toBeUndefined();
    expect(desired['DefaultCapacityProviderStrategy']).toBeUndefined();
    expect(desired['ClusterSettings']).toEqual([{ Name: 'containerInsights', Value: 'enabled' }]);
  });
});

describe('SNS topic <- AWS::SNS::Subscription (members by Protocol + Endpoint)', () => {
  it('drops the sibling subscription from both sides, and only it', () => {
    const out = stripSiblingOwnedParentMembers(
      'AWS::SNS::Topic',
      TOPIC,
      { Subscription: [INLINE, SIB] },
      { Subscription: [INLINE, SIB, STRANGER] },
      { Subscription: [INLINE] },
      ctx({ Sub: subscription() })
    );
    expect(out.baseline).toEqual({ Subscription: [INLINE] });
    expect(out.aws).toEqual({ Subscription: [INLINE, STRANGER] });
  });

  it.each([
    ['a subscription on another topic', { Sub: subscription(SIB, `${TOPIC}-other`) }],
    ['a subscription with another endpoint', { Sub: subscription({ ...SIB, Endpoint: 'x' }) }],
    ['no sibling at all', {}],
  ])('keeps the subscription compared with %s', (_l, siblings) => {
    const aws = { Subscription: [INLINE, SIB] };
    const out = stripSiblingOwnedParentMembers(
      'AWS::SNS::Topic',
      TOPIC,
      { Subscription: [INLINE] },
      aws,
      { Subscription: [INLINE] },
      ctx(siblings as Siblings)
    );
    expect(out.aws).toBe(aws);
  });

  it('leaves out a subscription that may be the one with a redacted endpoint', () => {
    const out = stripSiblingOwnedParentMembers(
      'AWS::SNS::Topic',
      TOPIC,
      { Subscription: [INLINE] },
      { Subscription: [INLINE, SIB] },
      { Subscription: [INLINE] },
      ctx({ Sub: subscription({ ...SIB, Endpoint: '***' }) })
    );
    expect(out.aws).toEqual({ Subscription: [INLINE] });
  });

  it('keeps a subscription the topic template ALSO declares inline', () => {
    const out = stripSiblingOwnedParentMembers(
      'AWS::SNS::Topic',
      TOPIC,
      { Subscription: [INLINE, SIB] },
      { Subscription: [INLINE] },
      { Subscription: [INLINE, SIB] },
      ctx({ Sub: subscription() })
    );
    expect(out.baseline).toEqual({ Subscription: [INLINE, SIB] });
  });

  it('--revert keeps the LIVE sibling subscription in the desired list', () => {
    const desired = siblingOwnedRevertDesired(
      'AWS::SNS::Topic',
      TOPIC,
      { Subscription: [INLINE, SIB] },
      { Subscription: [SIB, STRANGER] },
      { Subscription: [INLINE] },
      ctx({ Sub: subscription() })
    );
    // At its live position, so a provider pairing items by position finds it there.
    expect(desired).toEqual({ Subscription: [SIB, INLINE] });
  });

  it('--revert does not re-add a sibling subscription the readback lacks', () => {
    const desired = siblingOwnedRevertDesired(
      'AWS::SNS::Topic',
      TOPIC,
      { Subscription: [INLINE, SIB] },
      { Subscription: [] },
      { Subscription: [INLINE] },
      ctx({ Sub: subscription() })
    );
    expect(desired).toEqual({ Subscription: [INLINE] });
  });
});

describe('IAM principal <- AWS::IAM::Policy / RolePolicy / UserPolicy / GroupPolicy (inline Policies)', () => {
  const PRINCIPALS = [
    ['AWS::IAM::Role', 'Roles', 'AWS::IAM::RolePolicy', 'RoleName'],
    ['AWS::IAM::User', 'Users', 'AWS::IAM::UserPolicy', 'UserName'],
    ['AWS::IAM::Group', 'Groups', 'AWS::IAM::GroupPolicy', 'GroupName'],
  ] as const;
  const siblingsFor = (field: string, standalone: string, nameField: string) => [
    ['an AWS::IAM::Policy', { resourceType: 'AWS::IAM::Policy', properties: { ...policy('P'), [field]: [ROLE] } }],
    [standalone, { resourceType: standalone, properties: { ...policy('P'), [nameField]: ROLE } }],
  ] as const;

  for (const [type, field, standalone, nameField] of PRINCIPALS) {
    for (const [label, sibling] of siblingsFor(field, standalone, nameField)) {
      it(`${type}: drops ${label}'s policy from both sides`, () => {
        const out = stripSiblingOwnedParentMembers(
          type,
          ROLE,
          { Policies: [policy('Own'), policy('P')] },
          { Policies: [policy('Own'), policy('P'), policy('Stranger')] },
          { Policies: [policy('Own')] },
          ctx({ Pol: sibling })
        );
        expect(out.baseline).toEqual({ Policies: [policy('Own')] });
        expect(out.aws).toEqual({ Policies: [policy('Own'), policy('Stranger')] });
      });
    }
  }

  it('a sibling owns only the document it recorded: an edited live document stays compared', () => {
    const edited = { PolicyName: 'P', PolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] } };
    const aws = { Policies: [edited] };
    const out = stripSiblingOwnedParentMembers(
      'AWS::IAM::Role',
      ROLE,
      { Policies: [] },
      aws,
      {},
      ctx({ Pol: { resourceType: 'AWS::IAM::Policy', properties: { ...policy('P'), Roles: [ROLE] } } })
    );
    expect(out.aws).toBe(aws);
  });

  it('a document recorded as a JSON string matches the live object, keys in any order', () => {
    const recorded = '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"s3:GetObject","Resource":"*"}]}';
    const live = { Statement: [{ Resource: '*', Action: 's3:GetObject', Effect: 'Allow' }], Version: '2012-10-17' };
    const out = stripSiblingOwnedParentMembers(
      'AWS::IAM::Role',
      ROLE,
      { Policies: [] },
      { Policies: [{ PolicyDocument: live, PolicyName: 'P' }] },
      {},
      ctx({ Pol: { resourceType: 'AWS::IAM::Policy', properties: { PolicyName: 'P', PolicyDocument: recorded, Roles: [ROLE] } } })
    );
    expect(out.aws).toEqual({ Policies: [] });
  });

  it('an old baseline holding the sibling policy under another document leaves it, when the SDK readback dropped the name', () => {
    const stale = { PolicyName: 'P', PolicyDocument: { Version: '2008-10-17' } };
    const context = ctx({ Pol: { resourceType: 'AWS::IAM::Policy', properties: { ...policy('P'), Roles: [ROLE] } } });
    const out = stripSiblingOwnedParentMembers('AWS::IAM::Role', ROLE, { Policies: [policy('Own'), stale] }, { Policies: [policy('Own')] }, { Policies: [policy('Own')] }, context);
    expect(out.baseline).toEqual({ Policies: [policy('Own')] });
    expect(
      siblingOwnedRevertDesired('AWS::IAM::Role', ROLE, { Policies: [policy('Own'), stale] }, { Policies: [policy('Own')] }, { Policies: [policy('Own')] }, context)
    ).toEqual({ Policies: [policy('Own')] });
  });

  it('a policy the principal template declares itself is not dropped by name', () => {
    const own = { PolicyName: 'P', PolicyDocument: { Version: '2008-10-17' } };
    const baseline = { Policies: [own] };
    const out = stripSiblingOwnedParentMembers('AWS::IAM::Role', ROLE, baseline, { Policies: [] }, { Policies: [own] }, ctx({ Pol: { resourceType: 'AWS::IAM::Policy', properties: { ...policy('P'), Roles: [ROLE] } } }));
    expect(out.baseline).toBe(baseline);
  });

  it('a readback that still holds the name decides by document: a stale baseline copy stays compared', () => {
    const stale = { PolicyName: 'P', PolicyDocument: { Version: '2008-10-17' } };
    const baseline = { Policies: [stale] };
    const out = stripSiblingOwnedParentMembers('AWS::IAM::Role', ROLE, baseline, { Policies: [stale] }, {}, ctx({ Pol: { resourceType: 'AWS::IAM::Policy', properties: { ...policy('P'), Roles: [ROLE] } } }));
    expect(out.baseline).toBe(baseline);
  });

  it('a sibling policy whose document changed in a deploy leaves the old document in no baseline', () => {
    const old = { PolicyName: 'P', PolicyDocument: { Version: '2008-10-17' } };
    const role = { resourceType: 'AWS::IAM::Role', physicalId: ROLE, properties: {}, observedProperties: { Policies: [old] } } as ResourceState;
    const next: Record<string, ResourceState> = {
      Role: role,
      Pol: { resourceType: 'AWS::IAM::Policy', physicalId: 'p', properties: { ...policy('P'), Roles: [ROLE] } } as ResourceState,
    };
    const previous = { Role: role, Pol: { resourceType: 'AWS::IAM::Policy', physicalId: 'p', properties: { ...old, Roles: [ROLE] } } as ResourceState };
    expect(pruneMembersSiblingsStoppedWriting(previous, next)).toBe(1);
    expect(next['Role']!.observedProperties).toEqual({ Policies: [] });
  });

  it('a UserPolicy does not reach a role of the same name', () => {
    const aws = { Policies: [policy('P')] };
    const out = stripSiblingOwnedParentMembers(
      'AWS::IAM::Role',
      ROLE,
      { Policies: [] },
      aws,
      {},
      ctx({ Pol: { resourceType: 'AWS::IAM::UserPolicy', properties: { ...policy('P'), UserName: ROLE } } })
    );
    expect(out.aws).toBe(aws);
  });

  it('--revert drops a sibling policy an old baseline holds, so update() does not re-put it', () => {
    const desired = siblingOwnedRevertDesired(
      'AWS::IAM::Role',
      ROLE,
      { Policies: [policy('Own'), policy('P')] },
      { Policies: [policy('Own')] },
      { Policies: [policy('Own')] },
      ctx({ Pol: { resourceType: 'AWS::IAM::Policy', properties: { ...policy('P'), Roles: [ROLE] } } })
    );
    expect(desired).toEqual({ Policies: [policy('Own')] });
  });

  it('a removed AWS::IAM::Policy leaves the role baseline', () => {
    const role = { resourceType: 'AWS::IAM::Role', physicalId: ROLE, properties: {}, observedProperties: { Policies: [policy('P')] } } as ResourceState;
    const next: Record<string, ResourceState> = { Role: role };
    const pol = { resourceType: 'AWS::IAM::Policy', physicalId: 'p', properties: { ...policy('P'), Roles: [ROLE] } } as ResourceState;
    expect(pruneMembersSiblingsStoppedWriting({ Role: role, Pol: pol }, next)).toBe(1);
    expect(next['Role']!.observedProperties).toEqual({ Policies: [] });
  });
});

const ASG = 'my-asg';
const hook = (name: string) => ({ LifecycleHookName: name, LifecycleTransition: 'autoscaling:EC2_INSTANCE_LAUNCHING' });

describe('ASG <- AWS::AutoScaling::LifecycleHook (members by LifecycleHookName)', () => {
  it.each([
    ['a named hook', { AutoScalingGroupName: ASG, ...hook('H') }, 'hook-cc-id'],
    ['a generated name, read from its Cloud Control id', { AutoScalingGroupName: ASG, LifecycleTransition: 'x' }, `${ASG}|H`],
  ])('drops %s from both sides', (_l, props, physicalId) => {
    const out = stripSiblingOwnedParentMembers(
      'AWS::AutoScaling::AutoScalingGroup',
      ASG,
      { LifecycleHookSpecificationList: [hook('Own'), hook('H')] },
      { LifecycleHookSpecificationList: [hook('Own'), hook('H'), hook('Stranger')] },
      { LifecycleHookSpecificationList: [hook('Own')] },
      ctx({ Hook: { resourceType: 'AWS::AutoScaling::LifecycleHook', physicalId, properties: props } })
    );
    expect(out.baseline).toEqual({ LifecycleHookSpecificationList: [hook('Own')] });
    expect(out.aws).toEqual({ LifecycleHookSpecificationList: [hook('Own'), hook('Stranger')] });
  });

  it('a generated name read from an id naming ANOTHER group owns nothing', () => {
    const aws = { LifecycleHookSpecificationList: [hook('H')] };
    const out = stripSiblingOwnedParentMembers(
      'AWS::AutoScaling::AutoScalingGroup',
      ASG,
      { LifecycleHookSpecificationList: [] },
      aws,
      {},
      ctx({ Hook: { resourceType: 'AWS::AutoScaling::LifecycleHook', physicalId: 'other|H', properties: { AutoScalingGroupName: ASG } } })
    );
    expect(out.aws).toBe(aws);
  });

  it('--revert keeps the live sibling hook at its live position', () => {
    const desired = siblingOwnedRevertDesired(
      'AWS::AutoScaling::AutoScalingGroup',
      ASG,
      { LifecycleHookSpecificationList: [hook('Own')] },
      { LifecycleHookSpecificationList: [hook('H'), hook('Own'), hook('Stranger')] },
      { LifecycleHookSpecificationList: [hook('Own')] },
      ctx({ Hook: { resourceType: 'AWS::AutoScaling::LifecycleHook', physicalId: 'x', properties: { AutoScalingGroupName: ASG, ...hook('H') } } })
    );
    expect(desired).toEqual({ LifecycleHookSpecificationList: [hook('H'), hook('Own')] });
  });
});

const JOB = 'j-ABC';
const taskGroup = (name: string) => ({ Name: name, InstanceType: 'm5.xlarge', InstanceCount: 1 });

describe('EMR cluster <- InstanceGroupConfig / InstanceFleetConfig (nested Instances lists)', () => {
  const groupSibling = (props: Record<string, unknown> = {}) => ({
    resourceType: 'AWS::EMR::InstanceGroupConfig',
    physicalId: 'ig-1',
    properties: { JobFlowId: JOB, InstanceRole: 'TASK', ...taskGroup('Sib'), ...props },
  });

  it('drops a sibling TASK group from both sides, removing a list it empties', () => {
    const out = stripSiblingOwnedParentMembers(
      'AWS::EMR::Cluster',
      JOB,
      { Name: 'c', Instances: { CoreInstanceGroup: { InstanceCount: 2 } } },
      { Name: 'c', Instances: { CoreInstanceGroup: { InstanceCount: 2 }, TaskInstanceGroups: [taskGroup('Sib')] } },
      { Instances: { CoreInstanceGroup: { InstanceCount: 2 } } },
      ctx({ Group: groupSibling() })
    );
    expect(out.aws).toEqual({ Name: 'c', Instances: { CoreInstanceGroup: { InstanceCount: 2 } } });
    expect(out.baseline).toEqual(out.aws);
  });

  it.each([
    ['an unnamed group', groupSibling({ Name: undefined })],
    ['a group of another cluster', groupSibling({ JobFlowId: 'j-OTHER' })],
  ])('keeps the group compared for %s', (_l, sibling) => {
    const aws = { Instances: { TaskInstanceGroups: [taskGroup('Sib')] } };
    expect(stripSiblingOwnedParentMembers('AWS::EMR::Cluster', JOB, {}, aws, {}, ctx({ Group: sibling })).aws).toBe(aws);
  });

  it('a second group of the same name and type is nobody\'s: one written copy drops one member', () => {
    const out = stripSiblingOwnedParentMembers(
      'AWS::EMR::Cluster',
      JOB,
      { Instances: {} },
      { Instances: { TaskInstanceGroups: [taskGroup('Sib'), { ...taskGroup('Sib'), InstanceCount: 9 }] } },
      {},
      ctx({ Group: groupSibling() })
    );
    expect(out.aws).toEqual({ Instances: { TaskInstanceGroups: [{ ...taskGroup('Sib'), InstanceCount: 9 }] } });
    const desired = siblingOwnedRevertDesired(
      'AWS::EMR::Cluster',
      JOB,
      { Instances: {} },
      { Instances: { TaskInstanceGroups: [taskGroup('Sib'), { ...taskGroup('Sib'), InstanceCount: 9 }] } },
      {},
      ctx({ Group: groupSibling() })
    );
    expect(desired).toEqual({ Instances: { TaskInstanceGroups: [taskGroup('Sib')] } });
  });

  it('two sibling groups of one identity own two copies, less one the cluster declares', () => {
    const two = ctx({ G1: groupSibling(), G2: { ...groupSibling(), physicalId: 'ig-2' } });
    const live = { Instances: { TaskInstanceGroups: [taskGroup('Sib'), taskGroup('Sib')] } };
    expect(stripSiblingOwnedParentMembers('AWS::EMR::Cluster', JOB, {}, live, {}, two).aws).toEqual({ Instances: {} });
    expect(
      stripSiblingOwnedParentMembers('AWS::EMR::Cluster', JOB, {}, live, { Instances: { TaskInstanceGroups: [taskGroup('Sib')] } }, two).aws
    ).toEqual({ Instances: { TaskInstanceGroups: [taskGroup('Sib')] } });
  });

  it('--revert re-adds no copy the desired bag already holds', () => {
    const desired = siblingOwnedRevertDesired(
      'AWS::EMR::Cluster',
      JOB,
      { Instances: { TaskInstanceGroups: [taskGroup('Sib'), taskGroup('Sib')] } },
      { Instances: { TaskInstanceGroups: [taskGroup('Sib'), taskGroup('Sib')] } },
      {},
      ctx({ Group: groupSibling() })
    );
    expect(desired).toEqual({ Instances: { TaskInstanceGroups: [taskGroup('Sib'), taskGroup('Sib')] } });
  });

  it('removing one of two same-identity sibling groups prunes one copy, not both', () => {
    const cluster = { resourceType: 'AWS::EMR::Cluster', physicalId: JOB, properties: {}, observedProperties: { Instances: { TaskInstanceGroups: [taskGroup('Sib'), taskGroup('Sib')] } } } as ResourceState;
    const g2 = { ...groupSibling(), physicalId: 'ig-2' } as ResourceState;
    const next: Record<string, ResourceState> = { Cluster: cluster, G2: g2 };
    expect(pruneMembersSiblingsStoppedWriting({ Cluster: cluster, G1: groupSibling() as ResourceState, G2: g2 }, next)).toBe(1);
    expect(next['Cluster']!.observedProperties).toEqual({ Instances: { TaskInstanceGroups: [taskGroup('Sib')] } });
  });

  it('drops a sibling TASK fleet, and keeps a stranger task group', () => {
    const fleet = { resourceType: 'AWS::EMR::InstanceFleetConfig', properties: { ClusterId: JOB, InstanceFleetType: 'TASK', Name: 'F' } };
    const out = stripSiblingOwnedParentMembers(
      'AWS::EMR::Cluster',
      JOB,
      { Instances: {} },
      { Instances: { TaskInstanceFleets: [{ Name: 'F', TargetOnDemandCapacity: 1 }], TaskInstanceGroups: [taskGroup('Stranger')] } },
      {},
      ctx({ Fleet: fleet })
    );
    expect(out.aws).toEqual({ Instances: { TaskInstanceGroups: [taskGroup('Stranger')] } });
  });

  it('--revert puts the live sibling group back where the read lists it', () => {
    const desired = siblingOwnedRevertDesired(
      'AWS::EMR::Cluster',
      JOB,
      { Instances: { CoreInstanceGroup: { InstanceCount: 2 } } },
      { Instances: { CoreInstanceGroup: { InstanceCount: 3 }, TaskInstanceGroups: [taskGroup('Sib')] } },
      {},
      ctx({ Group: groupSibling() })
    );
    expect(desired).toEqual({
      Instances: { CoreInstanceGroup: { InstanceCount: 2 }, TaskInstanceGroups: [taskGroup('Sib')] },
    });
  });

  it('a removed group leaves the cluster baseline, and the emptied list with it', () => {
    const cluster = { resourceType: 'AWS::EMR::Cluster', physicalId: JOB, properties: {}, observedProperties: { Instances: { TaskInstanceGroups: [taskGroup('Sib')] } } } as ResourceState;
    const next: Record<string, ResourceState> = { Cluster: cluster };
    expect(pruneMembersSiblingsStoppedWriting({ Cluster: cluster, Group: groupSibling() as ResourceState }, next)).toBe(1);
    expect(next['Cluster']!.observedProperties).toEqual({ Instances: {} });
  });
});

const EIP = '203.0.113.10|eipalloc-0abc';
const eipAssociation = (props: Record<string, unknown>) => ({
  resourceType: 'AWS::EC2::EIPAssociation',
  physicalId: 'eipassoc-1',
  properties: { InstanceId: 'i-new', ...props },
});

describe('EC2 EIP <- EIPAssociation (whole key, Cloud Control readback)', () => {
  it.each([
    ['its AllocationId', { AllocationId: 'eipalloc-0abc' }],
    ['its public IP', { EIP: '203.0.113.10' }],
  ])('drops InstanceId from both sides when an association names the address by %s', (_l, props) => {
    const out = stripSiblingOwnedParentMembers(
      'AWS::EC2::EIP',
      EIP,
      { Domain: 'vpc', InstanceId: 'i-old' },
      { Domain: 'vpc', InstanceId: 'i-new' },
      { Domain: 'vpc' },
      ctx({ Assoc: eipAssociation(props) })
    );
    expect(out).toEqual({ baseline: { Domain: 'vpc' }, aws: { Domain: 'vpc' } });
  });

  it('keeps InstanceId compared for an association naming another address, or a declared one', () => {
    const aws = { Domain: 'vpc', InstanceId: 'i-new' };
    expect(
      stripSiblingOwnedParentMembers('AWS::EC2::EIP', EIP, aws, aws, { Domain: 'vpc' }, ctx({ Assoc: eipAssociation({ AllocationId: 'eipalloc-other' }) })).aws
    ).toBe(aws);
    expect(
      stripSiblingOwnedParentMembers('AWS::EC2::EIP', EIP, aws, aws, { InstanceId: 'i-new' }, ctx({ Assoc: eipAssociation({ AllocationId: 'eipalloc-0abc' }) })).aws
    ).toBe(aws);
  });

  it('--revert drops a stale InstanceId from the desired bag', () => {
    const desired = siblingOwnedRevertDesired(
      'AWS::EC2::EIP',
      EIP,
      { Domain: 'vpc', InstanceId: 'i-old' },
      { Domain: 'vpc', InstanceId: 'i-new' },
      { Domain: 'vpc' },
      ctx({ Assoc: eipAssociation({ EIP: '203.0.113.10' }) })
    );
    expect(desired).toEqual({ Domain: 'vpc' });
  });

  it('an association replaced by one naming the address the other way stops nothing', () => {
    const eip = { resourceType: 'AWS::EC2::EIP', physicalId: EIP, properties: {} } as ResourceState;
    expect(
      tableMembersSiblingsStoppedWriting(
        { Assoc: eipAssociation({ EIP: '203.0.113.10' }) as ResourceState },
        { Eip: eip, Assoc2: eipAssociation({ AllocationId: 'eipalloc-0abc' }) as ResourceState }
      ).size
    ).toBe(0);
  });

  it('a removed association drops InstanceId from the recorded baseline', () => {
    const eip = { resourceType: 'AWS::EC2::EIP', physicalId: EIP, properties: { Domain: 'vpc' }, observedProperties: { Domain: 'vpc', InstanceId: 'i-old' } } as ResourceState;
    const next: Record<string, ResourceState> = { Eip: eip };
    expect(pruneMembersSiblingsStoppedWriting({ Eip: eip, Assoc: eipAssociation({ AllocationId: 'eipalloc-0abc' }) as ResourceState }, next)).toBe(1);
    expect(next['Eip']!.observedProperties).toEqual({ Domain: 'vpc' });
  });
});

// go-to-k/cdkd#8241: found by the spec-derived population
// (`sibling-owned-population-8241.test.ts`).
const ZONE = 'Z0123456789ABC';
const LOG_GROUP = 'arn:aws:logs:us-east-1:123456789012:log-group:/aws/route53/example.com';
const queryLogging = (zone: unknown = ZONE) => ({
  resourceType: 'AWS::Route53::QueryLoggingConfig',
  physicalId: 'qlc-1',
  properties: { HostedZoneId: zone, CloudWatchLogsLogGroupArn: LOG_GROUP },
});

describe('Route 53 hosted zone <- AWS::Route53::QueryLoggingConfig (whole key)', () => {
  it.each([
    ['its id', ZONE],
    ['its /hostedzone/ id', `/hostedzone/${ZONE}`],
  ])('drops QueryLoggingConfig from both sides when a config names the zone by %s', (_l, zone) => {
    const out = stripSiblingOwnedParentMembers(
      'AWS::Route53::HostedZone',
      ZONE,
      { Name: 'example.com.', QueryLoggingConfig: {} },
      { Name: 'example.com.', QueryLoggingConfig: { CloudWatchLogsLogGroupArn: LOG_GROUP } },
      { Name: 'example.com' },
      ctx({ Qlc: queryLogging(zone) })
    );
    expect(out).toEqual({ baseline: { Name: 'example.com.' }, aws: { Name: 'example.com.' } });
  });

  it('matches a zone recorded under its /hostedzone/ id (an import)', () => {
    const out = stripSiblingOwnedParentMembers(
      'AWS::Route53::HostedZone',
      `/hostedzone/${ZONE}`,
      { QueryLoggingConfig: {} },
      { QueryLoggingConfig: { CloudWatchLogsLogGroupArn: LOG_GROUP } },
      {},
      ctx({ Qlc: queryLogging() })
    );
    expect(out).toEqual({ baseline: {}, aws: {} });
  });

  it('keeps QueryLoggingConfig compared for a config naming another zone, or a zone declaring its own', () => {
    const aws = { QueryLoggingConfig: { CloudWatchLogsLogGroupArn: LOG_GROUP } };
    const strip = (props: Record<string, unknown>, zone: string) =>
      stripSiblingOwnedParentMembers('AWS::Route53::HostedZone', ZONE, aws, aws, props, ctx({ Qlc: queryLogging(zone) })).aws;
    expect(strip({}, 'ZOTHER')).toBe(aws);
    expect(strip(aws, ZONE)).toBe(aws);
  });

  it('--revert sends no QueryLoggingConfig removal for the sibling config', () => {
    const desired = siblingOwnedRevertDesired(
      'AWS::Route53::HostedZone',
      ZONE,
      { Name: 'example.com.', QueryLoggingConfig: {} },
      { Name: 'example.com.', QueryLoggingConfig: { CloudWatchLogsLogGroupArn: LOG_GROUP } },
      { Name: 'example.com' },
      ctx({ Qlc: queryLogging() })
    );
    expect(desired).toEqual({ Name: 'example.com.' });
  });

  it("a removed config leaves the zone baseline at the read's `{}`", () => {
    const zone = { resourceType: 'AWS::Route53::HostedZone', physicalId: ZONE, properties: { Name: 'example.com' }, observedProperties: { Name: 'example.com.', QueryLoggingConfig: { CloudWatchLogsLogGroupArn: LOG_GROUP } } } as ResourceState;
    const next: Record<string, ResourceState> = { Zone: zone };
    expect(pruneMembersSiblingsStoppedWriting({ Zone: zone, Qlc: queryLogging() as ResourceState }, next)).toBe(1);
    expect(next['Zone']!.observedProperties).toEqual({ Name: 'example.com.', QueryLoggingConfig: {} });
    const unwritten = { QueryLoggingConfig: {} };
    const stopped = tableMembersSiblingsStoppedWriting({ Qlc: queryLogging() as ResourceState }, { Zone: zone });
    expect(withoutStoppedTableMembers(unwritten, stopped.get('Zone')!, {})).toBe(unwritten);
  });
});

const ANALYZER = 'arn:aws:access-analyzer:us-east-1:123456789012:analyzer/my-analyzer';
const RULE = { RuleName: 'archive-sibling', Filter: [{ Property: 'isPublic', Eq: ['false'] }] };
const OWN_RULE = { RuleName: 'archive-own', Filter: [{ Property: 'resourceType', Eq: ['AWS::S3::Bucket'] }] };
const STRAY_RULE = { RuleName: 'stray', Filter: [] };
// A standalone rule's Filter is a map (the analyzer's inline rules hold a list).
const archiveRule = (analyzer: unknown = ANALYZER, ruleName: string | null = RULE.RuleName) => ({
  resourceType: 'AWS::AccessAnalyzer::ArchiveRule',
  physicalId: 'rule-1',
  properties: {
    AnalyzerName: analyzer,
    ...(ruleName === null ? {} : { RuleName: ruleName }),
    Filter: { isPublic: { Eq: ['false'] } },
  },
});

describe('Access Analyzer analyzer <- AWS::AccessAnalyzer::ArchiveRule (members by RuleName)', () => {
  it.each([
    ['its ARN', ANALYZER],
    ['its name', 'my-analyzer'],
  ])('drops the sibling rule from both sides when it names the analyzer by %s', (_l, analyzer) => {
    const out = stripSiblingOwnedParentMembers(
      'AWS::AccessAnalyzer::Analyzer',
      ANALYZER,
      { ArchiveRules: [OWN_RULE] },
      { ArchiveRules: [OWN_RULE, RULE, STRAY_RULE] },
      { ArchiveRules: [OWN_RULE] },
      ctx({ Rule: archiveRule(analyzer) })
    );
    expect(out).toEqual({ baseline: { ArchiveRules: [OWN_RULE] }, aws: { ArchiveRules: [OWN_RULE, STRAY_RULE] } });
  });

  it('keeps the rule compared for another analyzer, a rule with no name, or one the analyzer declares', () => {
    const aws = { ArchiveRules: [RULE] };
    const strip = (props: Record<string, unknown>, sibling: ReturnType<typeof archiveRule>) =>
      stripSiblingOwnedParentMembers('AWS::AccessAnalyzer::Analyzer', ANALYZER, aws, aws, props, ctx({ Rule: sibling })).aws;
    expect(strip({}, archiveRule('other-analyzer'))).toBe(aws);
    expect(strip({}, archiveRule(ANALYZER, null))).toBe(aws);
    expect(strip({ ArchiveRules: [RULE] }, archiveRule())).toBe(aws);
  });

  it('--revert keeps the live sibling rule and removes only the stray one', () => {
    const desired = siblingOwnedRevertDesired(
      'AWS::AccessAnalyzer::Analyzer',
      ANALYZER,
      { ArchiveRules: [OWN_RULE] },
      { ArchiveRules: [OWN_RULE, RULE, STRAY_RULE] },
      { ArchiveRules: [OWN_RULE] },
      ctx({ Rule: archiveRule() })
    );
    expect(desired).toEqual({ ArchiveRules: [OWN_RULE, RULE] });
  });

  it('a removed rule leaves the analyzer baseline', () => {
    const analyzer = { resourceType: 'AWS::AccessAnalyzer::Analyzer', physicalId: ANALYZER, properties: {}, observedProperties: { ArchiveRules: [RULE] } } as ResourceState;
    const next: Record<string, ResourceState> = { Analyzer: analyzer };
    expect(pruneMembersSiblingsStoppedWriting({ Analyzer: analyzer, Rule: archiveRule() as ResourceState }, next)).toBe(1);
    expect(next['Analyzer']!.observedProperties).toEqual({ ArchiveRules: [] });
  });
});

describe('tableMembersSiblingsStoppedWriting', () => {
  const rec = (resourceType: string, physicalId: string, properties: Record<string, unknown>, extra: Partial<ResourceState> = {}): ResourceState =>
    ({ resourceType, physicalId, properties, ...extra }) as ResourceState;

  it('a removed standalone subscription leaves the topic baseline', () => {
    const topic = rec('AWS::SNS::Topic', TOPIC, { Subscription: [INLINE] }, {
      observedProperties: { Subscription: [INLINE, SIB] },
    });
    const previous = { Topic: topic, Sub: rec('AWS::SNS::Subscription', 's', { TopicArn: TOPIC, ...SIB }) };
    const next: Record<string, ResourceState> = { Topic: topic };
    expect(pruneMembersSiblingsStoppedWriting(previous, next)).toBe(1);
    expect(next['Topic']!.observedProperties).toEqual({ Subscription: [INLINE] });
  });

  it('a removed association leaves the cluster baseline lists empty', () => {
    const cluster = rec('AWS::ECS::Cluster', CLUSTER, { ClusterName: CLUSTER }, {
      observedProperties: clusterBag(['FARGATE']),
    });
    const previous = { Cluster: cluster, Assoc: association() as ResourceState };
    const next: Record<string, ResourceState> = { Cluster: cluster };
    expect(pruneMembersSiblingsStoppedWriting(previous, next)).toBe(1);
    expect(next['Cluster']!.observedProperties).toEqual({
      ...clusterBag([]),
      ClusterSettings: [],
    });
  });

  it('a removed association leaves a list the cluster template declares itself', () => {
    const cluster = rec('AWS::ECS::Cluster', CLUSTER, { CapacityProviders: ['FARGATE'] }, {
      observedProperties: clusterBag(['FARGATE']),
    });
    const next: Record<string, ResourceState> = { Cluster: cluster };
    pruneMembersSiblingsStoppedWriting({ Cluster: cluster, Assoc: association() as ResourceState }, next);
    expect(next['Cluster']!.observedProperties!['CapacityProviders']).toEqual(['FARGATE']);
    expect(next['Cluster']!.observedProperties!['DefaultCapacityProviderStrategy']).toEqual([]);
  });

  it('an association still naming the cluster, or a retained one, stops nothing', () => {
    const cluster = rec('AWS::ECS::Cluster', CLUSTER, {}, { observedProperties: clusterBag(['FARGATE']) });
    const changed = { ...association(), properties: { ...association().properties, CapacityProviders: ['FARGATE'] } } as ResourceState;
    expect(tableMembersSiblingsStoppedWriting({ Assoc: association() as ResourceState }, { Cluster: cluster, Assoc: changed }).size).toBe(0);
    const retained = { ...association(), deletionPolicy: 'Retain' } as ResourceState;
    expect(tableMembersSiblingsStoppedWriting({ Assoc: retained }, { Cluster: cluster }).size).toBe(0);
  });

  it('a subscription moved to another endpoint drops only the old endpoint', () => {
    const topic = rec('AWS::SNS::Topic', TOPIC, {}, { observedProperties: { Subscription: [SIB, STRANGER] } });
    const stopped = tableMembersSiblingsStoppedWriting(
      { Sub: rec('AWS::SNS::Subscription', 's', { TopicArn: TOPIC, ...SIB }) },
      { Topic: topic, Sub: rec('AWS::SNS::Subscription', 's2', { TopicArn: TOPIC, ...SIB, Endpoint: 'new' }) }
    );
    expect(withoutStoppedTableMembers(topic.observedProperties!, stopped.get('Topic')!, {})).toEqual({
      Subscription: [STRANGER],
    });
  });
});

describe('review round 4 (go-to-k/cdkd#6614)', () => {
  const polSibling = (doc: unknown = { Version: '2012-10-17' }) => ({
    resourceType: 'AWS::IAM::Policy',
    properties: { PolicyName: 'X', PolicyDocument: doc, Roles: [ROLE] },
  });
  const recorded = { PolicyName: 'X', PolicyDocument: { Version: '2012-10-17' } };
  const edited = { PolicyName: 'X', PolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] } };

  it('M1: a Cloud Control readback holding the sibling policy under an edited document keeps the pair compared', () => {
    const out = stripSiblingOwnedParentMembers('AWS::IAM::Role', ROLE, { Policies: [recorded] }, { Policies: [edited] }, {}, ctx({ Pol: polSibling() }));
    expect(out.baseline).toEqual({ Policies: [recorded] });
    expect(out.aws).toEqual({ Policies: [edited] });
  });

  it('M1: --revert keeps the recorded document in the desired bag, so the update restores it', () => {
    const desired = siblingOwnedRevertDesired('AWS::IAM::Role', ROLE, { Policies: [recorded] }, { Policies: [edited] }, {}, ctx({ Pol: polSibling() }));
    expect(desired).toEqual({ Policies: [recorded] });
  });

  it('M1: an unchanged live document still leaves both sides', () => {
    const out = stripSiblingOwnedParentMembers('AWS::IAM::Role', ROLE, { Policies: [recorded] }, { Policies: [recorded] }, {}, ctx({ Pol: polSibling() }));
    expect(out).toEqual({ baseline: { Policies: [] }, aws: { Policies: [] } });
  });

  it('n2: a re-added member goes after its nearest earlier live neighbour the desired bag holds', () => {
    const desired = siblingOwnedRevertDesired(
      'AWS::AutoScaling::AutoScalingGroup',
      ASG,
      { LifecycleHookSpecificationList: [hook('Own')] },
      { LifecycleHookSpecificationList: [hook('Stranger'), hook('H'), hook('Own')] },
      { LifecycleHookSpecificationList: [hook('Own')] },
      ctx({ Hook: { resourceType: 'AWS::AutoScaling::LifecycleHook', physicalId: 'x', properties: { AutoScalingGroupName: ASG, ...hook('H') } } })
    );
    expect(desired).toEqual({ LifecycleHookSpecificationList: [hook('H'), hook('Own')] });
  });

  describe('t1: pruneMembersSiblingsStoppedWriting wiring for a table row', () => {
    const topic = () =>
      ({ resourceType: 'AWS::SNS::Topic', physicalId: TOPIC, properties: { Subscription: [INLINE] }, observedProperties: { Subscription: [INLINE, SIB] } }) as ResourceState;
    const sub = (id = 's') => ({ resourceType: 'AWS::SNS::Subscription', physicalId: id, properties: { TopicArn: TOPIC, ...SIB } }) as ResourceState;

    it.each([
      ['kept', { retainedOldOnReplacement: new Set(['Sub']), replacedOldMaySurvive: new Map() }],
      ['unconfirmed', { retainedOldOnReplacement: new Set<string>(), replacedOldMaySurvive: new Map([['Sub', 'unconfirmed']]) }],
    ])('a replaced subscription whose old resource may survive (%s) stops nothing', (_l, replacementRun) => {
      const t = topic();
      const next: Record<string, ResourceState> = { Topic: t, Sub: { ...sub('s2'), properties: { TopicArn: TOPIC, ...SIB, Endpoint: 'new' } } as ResourceState };
      expect(pruneMembersSiblingsStoppedWriting({ Topic: t, Sub: sub() }, next, replacementRun)).toBe(0);
      expect(next['Topic']).toBe(t);
    });

    it("a removed subscription under the template's DeletionPolicy Retain stops nothing", () => {
      const t = topic();
      const next: Record<string, ResourceState> = { Topic: t };
      const template = { Resources: { Sub: { Type: 'AWS::SNS::Subscription', DeletionPolicy: 'Retain' } } } as unknown as CloudFormationTemplate;
      // The record carries no policy, so the template's is read.
      expect(pruneMembersSiblingsStoppedWriting({ Topic: t, Sub: sub() }, next, undefined, template)).toBe(0);
      expect(pruneMembersSiblingsStoppedWriting({ Topic: t, Sub: sub() }, { Topic: t })).toBe(1);
      const replaced: Record<string, ResourceState> = { Topic: t, Sub: { ...sub('s2'), properties: { TopicArn: TOPIC, ...SIB, Endpoint: 'new' } } as ResourceState };
      const retainTemplate = { Resources: { Sub: { Type: 'AWS::SNS::Subscription', UpdateReplacePolicy: 'Retain' } } } as unknown as CloudFormationTemplate;
      expect(pruneMembersSiblingsStoppedWriting({ Topic: t, Sub: sub() }, replaced, undefined, retainTemplate)).toBe(0);
    });

    it.each([true, false])('carries the same-generation mark over (marked: %s)', (marked) => {
      const t = topic();
      if (marked) markSameGenerationBag(t.observedProperties!);
      const next: Record<string, ResourceState> = { Topic: t };
      pruneMembersSiblingsStoppedWriting({ Topic: t, Sub: sub() }, next);
      expect(next['Topic']!.observedProperties).toEqual({ Subscription: [INLINE] });
      expect(isSameGenerationBag(next['Topic']!.observedProperties)).toBe(marked);
    });

    it('carries the leaf-certified mark over too', () => {
      const t = topic();
      markLeafCertifiedBag(t.observedProperties!);
      const next: Record<string, ResourceState> = { Topic: t };
      pruneMembersSiblingsStoppedWriting({ Topic: t, Sub: sub() }, next);
      expect(isLeafCertifiedBag(next['Topic']!.observedProperties)).toBe(true);
    });
  });

  it('t2: a removed standalone hook leaves the ASG baseline; a hook the group declares stays', () => {
    const asg = (declared: unknown[]) =>
      ({ resourceType: 'AWS::AutoScaling::AutoScalingGroup', physicalId: ASG, properties: { LifecycleHookSpecificationList: declared }, observedProperties: { LifecycleHookSpecificationList: [hook('Own'), hook('H')] } }) as ResourceState;
    const h = { resourceType: 'AWS::AutoScaling::LifecycleHook', physicalId: `${ASG}|H`, properties: { AutoScalingGroupName: ASG, ...hook('H') } } as ResourceState;
    const a = asg([hook('Own')]);
    const next: Record<string, ResourceState> = { Asg: a };
    expect(pruneMembersSiblingsStoppedWriting({ Asg: a, Hook: h }, next)).toBe(1);
    expect(next['Asg']!.observedProperties).toEqual({ LifecycleHookSpecificationList: [hook('Own')] });
    const declares = asg([hook('Own'), hook('H')]);
    const next2: Record<string, ResourceState> = { Asg: declares };
    expect(pruneMembersSiblingsStoppedWriting({ Asg: declares, Hook: h }, next2)).toBe(0);
    const aws = { LifecycleHookSpecificationList: [hook('H')] };
    expect(
      stripSiblingOwnedParentMembers('AWS::AutoScaling::AutoScalingGroup', ASG, aws, aws, { LifecycleHookSpecificationList: [hook('H')] }, ctx({ Hook: h })).aws
    ).toBe(aws);
  });

  describe('t3: EMR fleets', () => {
    const fleet = (type = 'TASK') => ({ resourceType: 'AWS::EMR::InstanceFleetConfig', physicalId: 'if-1', properties: { ClusterId: JOB, InstanceFleetType: type, Name: 'F' } });
    const live = { Instances: { TaskInstanceFleets: [{ Name: 'F', TargetOnDemandCapacity: 1 }] } };

    it('a non-TASK fleet owns nothing', () => {
      expect(stripSiblingOwnedParentMembers('AWS::EMR::Cluster', JOB, {}, live, {}, ctx({ F: fleet('CORE') })).aws).toBe(live);
    });

    it('--revert puts the live sibling fleet back into the desired Instances', () => {
      expect(siblingOwnedRevertDesired('AWS::EMR::Cluster', JOB, { Instances: { Ec2SubnetId: 's' } }, live, {}, ctx({ F: fleet() }))).toEqual({
        Instances: { Ec2SubnetId: 's', TaskInstanceFleets: [{ Name: 'F', TargetOnDemandCapacity: 1 }] },
      });
    });

    it('a removed fleet leaves the cluster baseline', () => {
      const cluster = { resourceType: 'AWS::EMR::Cluster', physicalId: JOB, properties: {}, observedProperties: { Instances: { TaskInstanceFleets: [{ Name: 'F' }] } } } as ResourceState;
      const next: Record<string, ResourceState> = { Cluster: cluster };
      expect(pruneMembersSiblingsStoppedWriting({ Cluster: cluster, F: fleet() as ResourceState }, next)).toBe(1);
      expect(next['Cluster']!.observedProperties).toEqual({ Instances: {} });
    });
  });

  describe('t4: standalone policy prune and a redacted sibling document', () => {
    it.each([
      ['AWS::IAM::RolePolicy', 'AWS::IAM::Role', 'RoleName'],
      ['AWS::IAM::UserPolicy', 'AWS::IAM::User', 'UserName'],
      ['AWS::IAM::GroupPolicy', 'AWS::IAM::Group', 'GroupName'],
    ])('a removed %s leaves the principal baseline', (childType, parentType, field) => {
      const principal = { resourceType: parentType, physicalId: ROLE, properties: {}, observedProperties: { Policies: [policy('P')] } } as ResourceState;
      const next: Record<string, ResourceState> = { Pr: principal };
      const child = { resourceType: childType, physicalId: 'c', properties: { ...policy('P'), [field]: ROLE } } as ResourceState;
      expect(pruneMembersSiblingsStoppedWriting({ Pr: principal, C: child }, next)).toBe(1);
      expect(next['Pr']!.observedProperties).toEqual({ Policies: [] });
    });

    it.each([
      ['a mask', '***'],
      ['a dynamic reference', { Statement: [{ Resource: '{{resolve:ssm:/arn}}' }] }],
    ])('a sibling whose recorded document is %s owns the policy of its name', (_l, doc) => {
      const aws = { Policies: [policy('X'), policy('Y')] };
      expect(stripSiblingOwnedParentMembers('AWS::IAM::Role', ROLE, aws, aws, {}, ctx({ Pol: polSibling(doc) })).aws).toEqual({ Policies: [policy('Y')] });
    });

    it.each([
      ['unparsable JSON', '{not json'],
    ])('a sibling whose recorded document is %s owns nothing', (_l, doc) => {
      const aws = { Policies: [policy('X')] };
      expect(stripSiblingOwnedParentMembers('AWS::IAM::Role', ROLE, aws, aws, {}, ctx({ Pol: polSibling(doc) })).aws).toBe(aws);
    });
  });

  describe('t5: remaining branches', () => {
    it('an emptied list the cluster template declares stays as [] (emptyMeansAbsent applies to undeclared lists only)', () => {
      const out = stripSiblingOwnedParentMembers(
        'AWS::EMR::Cluster',
        JOB,
        {},
        { Instances: { TaskInstanceGroups: [taskGroup('Sib')] } },
        { Instances: { TaskInstanceGroups: [] } },
        ctx({ Group: { resourceType: 'AWS::EMR::InstanceGroupConfig', properties: { JobFlowId: JOB, InstanceRole: 'TASK', ...taskGroup('Sib') } } })
      );
      expect(out.aws).toEqual({ Instances: { TaskInstanceGroups: [] } });
    });

    it('--revert leaves a desired bag without the Instances container alone', () => {
      const desired = { Name: 'c' };
      expect(
        siblingOwnedRevertDesired('AWS::EMR::Cluster', JOB, desired, { Instances: { TaskInstanceGroups: [taskGroup('Sib')] } }, {}, ctx({ Group: { resourceType: 'AWS::EMR::InstanceGroupConfig', properties: { JobFlowId: JOB, InstanceRole: 'TASK', ...taskGroup('Sib') } } }))
      ).toBe(desired);
    });

    it('--revert keeps InstanceId when the association names another address', () => {
      const desired = { Domain: 'vpc', InstanceId: 'i-old' };
      expect(
        siblingOwnedRevertDesired('AWS::EC2::EIP', EIP, desired, { Domain: 'vpc', InstanceId: 'i-new' }, {}, ctx({ Assoc: eipAssociation({ AllocationId: 'eipalloc-other' }) }))
      ).toBe(desired);
    });

    it.each([
      ['AWS::EC2::VolumeAttachment', 'Volumes', 'VolumeId', 'vol-1'],
      ['AWS::EC2::NetworkInterfaceAttachment', 'NetworkInterfaces', 'NetworkInterfaceId', 'eni-1'],
    ])('a Cloud Control instance read drops the %s member from both sides', (childType, key, idField, id) => {
      const member = { [idField]: id, Device: '/dev/sdf', DeviceIndex: '1' };
      const out = stripSiblingOwnedParentMembers(
        'AWS::EC2::Instance',
        'i-1',
        { [key]: [] },
        { [key]: [member, { [idField]: 'stranger' }] },
        {},
        ctx({ A: { resourceType: childType, properties: { InstanceId: 'i-1', [idField]: id } } })
      );
      expect(out.aws).toEqual({ [key]: [{ [idField]: 'stranger' }] });
    });
  });
});

describe('t2: --revert through the ASG provider keeps a sibling hook', () => {
  it('applyLifecycleHooksDiff sends no DeleteLifecycleHook for the sibling hook the desired bag got back', async () => {
    const sent: string[] = [];
    const live = [hook('H'), hook('Own'), hook('Stranger')];
    const desired = siblingOwnedRevertDesired(
      'AWS::AutoScaling::AutoScalingGroup',
      ASG,
      { LifecycleHookSpecificationList: [hook('Own')] },
      { LifecycleHookSpecificationList: live },
      { LifecycleHookSpecificationList: [hook('Own')] },
      ctx({ Hook: { resourceType: 'AWS::AutoScaling::LifecycleHook', physicalId: 'x', properties: { AutoScalingGroupName: ASG, ...hook('H') } } })
    );
    const deleted: string[] = [];
    const recordingProvider = {
      getClient: () => ({
        send: async (cmd: { constructor: { name: string }; input: { LifecycleHookName?: string } }) => {
          sent.push(cmd.constructor.name);
          if (cmd.constructor.name === 'DeleteLifecycleHookCommand') deleted.push(cmd.input.LifecycleHookName ?? '');
          return {};
        },
      }),
    };
    await applyLifecycleHooksDiff.call(
      recordingProvider as never,
      ASG,
      desired['LifecycleHookSpecificationList'] as unknown[],
      live
    );
    expect(deleted).toEqual(['Stranger']);
    expect(sent.filter((n) => n === 'PutLifecycleHookCommand')).toEqual([]);
  });
});

describe('the helper pairs on a Cloud Control readback: --revert re-adds their live members', () => {
  const GROUP = 'sg-0aaaaaaaaaaaaaaaa';
  const PEER = 'sg-0bbbbbbbbbbbbbbbb';
  const inline = { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '10.0.0.0/16' };
  const sibRule = { IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432, SourceSecurityGroupId: PEER };
  const stranger = { IpProtocol: 'tcp', FromPort: 9999, ToPort: 9999, CidrIp: '10.9.0.0/16' };
  const sgCtx = ctx({ Rule: { resourceType: 'AWS::EC2::SecurityGroupIngress', properties: { GroupId: GROUP, ...sibRule } } });

  it('a security group keeps the sibling rule a Cloud Control readback holds', () => {
    const desired = siblingOwnedRevertDesired(
      'AWS::EC2::SecurityGroup',
      GROUP,
      { SecurityGroupIngress: [inline] },
      { SecurityGroupIngress: [inline, { ...sibRule, SourceSecurityGroupOwnerId: '123456789012' }, stranger] },
      { SecurityGroupIngress: [inline] },
      sgCtx
    );
    expect(desired).toEqual({ SecurityGroupIngress: [inline, { ...sibRule, SourceSecurityGroupOwnerId: '123456789012' }] });
  });

  it('the SDK readback (which already dropped the rule) leaves the desired bag as it was', () => {
    const before = { SecurityGroupIngress: [inline] };
    expect(siblingOwnedRevertDesired('AWS::EC2::SecurityGroup', GROUP, before, { SecurityGroupIngress: [inline, stranger] }, { SecurityGroupIngress: [inline] }, sgCtx)).toEqual(before);
  });

  it('a role keeps a sibling managed policy ARN, and a user a sibling group in any case', () => {
    const ARN = 'arn:aws:iam::123456789012:policy/Mp';
    expect(
      siblingOwnedRevertDesired('AWS::IAM::Role', ROLE, { ManagedPolicyArns: ['own'] }, { ManagedPolicyArns: ['own', ARN, 'stranger'] }, { ManagedPolicyArns: ['own'] }, ctx({ Mp: { resourceType: 'AWS::IAM::ManagedPolicy', physicalId: ARN, properties: { Roles: [ROLE] } } }))
    ).toEqual({ ManagedPolicyArns: ['own', ARN] });
    expect(
      siblingOwnedRevertDesired('AWS::IAM::User', 'u', { Groups: [] }, { Groups: ['Admins'] }, { Groups: [] }, ctx({ Add: { resourceType: 'AWS::IAM::UserToGroupAddition', properties: { GroupName: 'admins', Users: ['U'] } } }))
    ).toEqual({ Groups: ['Admins'] });
  });
});
