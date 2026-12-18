import { describe, it, expect } from 'vite-plus/test';
import { ScalableDimension } from '@aws-sdk/client-application-auto-scaling';
import {
  SIBLING_WRITE_PAIRS,
  formatOwnedPath,
  scalingOwnedDifferences,
  scalingOwnedPaths,
  siblingOwnedRevertDesired,
  stripSiblingOwnedParentMembers,
} from '../../../src/provisioning/sibling-owned-members.js';
import { SCALABLE_DIMENSION_VERDICTS } from '../../../src/provisioning/sibling-owned-members/scaling-owned.js';
import { SCALING_TARGET_SAMPLES } from './_scaling-target-samples.js';

/**
 * go-to-k/cdkd#7510: a property a scaler record of the stack (an Application
 * Auto Scaling `ScalableTarget`, an EC2 Auto Scaling policy or scheduled
 * action) writes on another resource compares and reverts at its LIVE value.
 * End to end through `cdkd drift` / `--revert`:
 * `tests/unit/cli/drift-scaling-owned-7510.test.ts`.
 */

type Siblings = Record<string, { resourceType: string; physicalId?: string; properties: Record<string, unknown> }>;
const ctx = (siblings: Siblings) => ({ siblings });
const TARGET = 'AWS::ApplicationAutoScaling::ScalableTarget';
const target = (ResourceId: unknown, ScalableDimension: string) => ({
  resourceType: TARGET,
  physicalId: 'tgt',
  properties: { ResourceId, ScalableDimension, ServiceNamespace: 'x', MinCapacity: 2, MaxCapacity: 4 },
});

const TABLE = 'MyTable-ABC';
const tableBag = (read: number, write: number, gsiWrite = 1) => ({
  TableName: TABLE,
  BillingMode: 'PROVISIONED',
  ProvisionedThroughput: { ReadCapacityUnits: read, WriteCapacityUnits: write },
  GlobalSecondaryIndexes: [
    { IndexName: 'other', ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 1 } },
    { IndexName: 'gsi', ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: gsiWrite } },
  ],
});

describe('SCALABLE_DIMENSION_VERDICTS', () => {
  it('classifies every ScalableDimension the SDK defines, once', () => {
    const dims = SCALABLE_DIMENSION_VERDICTS.map((v) => v.dimension);
    expect(new Set(dims).size).toBe(dims.length);
    expect([...dims].sort()).toEqual([...Object.values(ScalableDimension)].sort());
  });

  it('gives each `none` verdict its evidence, and each mapped one a target', () => {
    for (const v of SCALABLE_DIMENSION_VERDICTS) {
      if (v.targets.length === 0) expect(v.evidence, v.dimension).toBeTruthy();
      for (const t of v.targets) expect(t.evidence, v.dimension).toBeTruthy();
    }
  });

  it('records every dimension in SIBLING_WRITE_PAIRS with the live-owned / none verdict', () => {
    for (const v of SCALABLE_DIMENSION_VERDICTS) {
      const pairs = SIBLING_WRITE_PAIRS.filter((p) => p.child === `${TARGET} (${v.dimension})`);
      expect(pairs.length, v.dimension).toBe(Math.max(1, v.targets.length));
      expect(pairs.every((p) => p.verdict === (v.targets.length ? 'live-owned' : 'none'))).toBe(true);
    }
    const asg = SIBLING_WRITE_PAIRS.filter(
      (p) => p.parent === 'AWS::AutoScaling::AutoScalingGroup' && p.verdict === 'live-owned'
    );
    expect(asg.map((p) => p.child).sort()).toEqual([
      'AWS::AutoScaling::ScalingPolicy',
      'AWS::AutoScaling::ScheduledAction',
      'AWS::ECS::CapacityProvider',
    ]);
  });
});

describe('DynamoDB table <- ScalableTarget (dynamodb:table:*)', () => {
  const write = ctx({ W: target(`table/${TABLE}`, 'dynamodb:table:WriteCapacityUnits') });

  it('drift compares the scaled write capacity at its live value, and still the read capacity', () => {
    const baseline = tableBag(1, 1);
    const aws = tableBag(3, 4);
    const out = stripSiblingOwnedParentMembers('AWS::DynamoDB::Table', TABLE, baseline, aws, {}, write);
    expect(out.aws).toBe(aws);
    expect(out.baseline['ProvisionedThroughput']).toEqual({ ReadCapacityUnits: 1, WriteCapacityUnits: 4 });
    expect(baseline.ProvisionedThroughput.WriteCapacityUnits).toBe(1);
  });

  it('--revert keeps the live write capacity and restores the read capacity', () => {
    const desired = siblingOwnedRevertDesired('AWS::DynamoDB::Table', TABLE, tableBag(1, 1), tableBag(3, 4), {}, write);
    expect(desired['ProvisionedThroughput']).toEqual({ ReadCapacityUnits: 1, WriteCapacityUnits: 4 });
  });

  it.each([
    ['no scalable target', {}],
    ['a target naming another table', { W: target('table/Other', 'dynamodb:table:WriteCapacityUnits') }],
    ['a redacted ResourceId', { W: target('{{resolve:ssm:/t}}', 'dynamodb:table:WriteCapacityUnits') }],
    ['a non-string ResourceId', { W: target({ 'Fn::Join': [] }, 'dynamodb:table:WriteCapacityUnits') }],
    ['an unknown dimension', { W: target(`table/${TABLE}`, 'dynamodb:table:Unknown') }],
    ['an index target', { W: target(`table/${TABLE}/index/gsi`, 'dynamodb:index:WriteCapacityUnits') }],
  ])('keeps comparing the table capacity with %s', (_l, siblings) => {
    const baseline = { ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 1 } };
    const aws = { ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 4 } };
    const out = stripSiblingOwnedParentMembers('AWS::DynamoDB::Table', TABLE, baseline, aws, {}, ctx(siblings as Siblings));
    expect(out.baseline).toBe(baseline);
    expect(siblingOwnedRevertDesired('AWS::DynamoDB::Table', TABLE, baseline, aws, {}, ctx(siblings as Siblings))).toBe(baseline);
  });

  it('leaves the property compared when the read does not return it', () => {
    const baseline = tableBag(1, 1);
    const aws = { TableName: TABLE, ProvisionedThroughput: { ReadCapacityUnits: 1 } };
    expect(stripSiblingOwnedParentMembers('AWS::DynamoDB::Table', TABLE, baseline, aws, {}, write).baseline).toBe(baseline);
    expect(siblingOwnedRevertDesired('AWS::DynamoDB::Table', TABLE, baseline, aws, {}, write)).toBe(baseline);
  });

  it('a target on a resource of another type owns nothing here', () => {
    const baseline = { DesiredCount: 1 };
    const c = ctx({ W: target(`table/${TABLE}`, 'dynamodb:table:WriteCapacityUnits') });
    expect(stripSiblingOwnedParentMembers('AWS::ECS::Service', TABLE, baseline, { DesiredCount: 3 }, {}, c).baseline).toBe(baseline);
  });
});

describe('DynamoDB GSI <- ScalableTarget (dynamodb:index:*)', () => {
  const idx = ctx({ I: target(`table/${TABLE}/index/gsi`, 'dynamodb:index:WriteCapacityUnits') });

  it('owns that index only, matched by IndexName whatever its position', () => {
    const baseline = tableBag(1, 1, 1);
    const aws = { ...tableBag(1, 1, 5) };
    aws.GlobalSecondaryIndexes = [...aws.GlobalSecondaryIndexes].reverse();
    aws.GlobalSecondaryIndexes[1] = {
      ...aws.GlobalSecondaryIndexes[1]!,
      ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 9 },
    };
    const out = stripSiblingOwnedParentMembers('AWS::DynamoDB::Table', TABLE, baseline, aws, {}, idx);
    const gsis = out.baseline['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>;
    expect(gsis[1]).toEqual({ IndexName: 'gsi', ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 5 } });
    // `other` moved to 9 out of band: nothing owns it, so it stays compared.
    expect(gsis[0]).toEqual(baseline.GlobalSecondaryIndexes[0]);
  });

  it('formats the owned path with its index name', () => {
    const [owned] = scalingOwnedPaths('AWS::DynamoDB::Table', TABLE, {}, idx);
    expect(formatOwnedPath(owned!.path)).toBe(
      'GlobalSecondaryIndexes[IndexName=gsi].ProvisionedThroughput.WriteCapacityUnits'
    );
    expect(owned!.owner).toBe('I');
  });

  it('leaves a list holding the index twice compared', () => {
    const dup = tableBag(1, 1, 1);
    dup.GlobalSecondaryIndexes.push(dup.GlobalSecondaryIndexes[1]!);
    const out = stripSiblingOwnedParentMembers('AWS::DynamoDB::Table', TABLE, dup, tableBag(1, 1, 5), {}, idx);
    expect(out.baseline).toBe(dup);
  });
});

describe('ECS service <- ScalableTarget (ecs:service:DesiredCount)', () => {
  const desired = (n: number) => ({ ServiceName: 'svc', DesiredCount: n });
  it.each([
    ['its ARN', 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/svc', {}],
    ['a short ARN and a cluster name', 'arn:aws:ecs:us-east-1:123456789012:service/svc', { Cluster: 'my-cluster' }],
    [
      'a short ARN and a cluster ARN',
      'arn:aws:ecs:us-east-1:123456789012:service/svc',
      { Cluster: 'arn:aws:ecs:us-east-1:123456789012:cluster/my-cluster' },
    ],
    ['the composite id', 'arn:aws:ecs:us-east-1:123456789012:cluster/my-cluster|svc', {}],
  ])('owns DesiredCount of a service recorded by %s', (_l, physicalId, properties) => {
    const c = ctx({ S: target('service/my-cluster/svc', 'ecs:service:DesiredCount') });
    const out = stripSiblingOwnedParentMembers('AWS::ECS::Service', physicalId, desired(1), desired(3), properties, c);
    expect(out.baseline['DesiredCount']).toBe(3);
    expect(siblingOwnedRevertDesired('AWS::ECS::Service', physicalId, desired(1), desired(3), properties, c)['DesiredCount']).toBe(3);
  });

  it('--revert sends the live DesiredCount when the template sets none', () => {
    const c = ctx({ S: target('service/my-cluster/svc', 'ecs:service:DesiredCount') });
    const physicalId = 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/svc';
    expect(siblingOwnedRevertDesired('AWS::ECS::Service', physicalId, { ServiceName: 'svc' }, desired(3), {}, c)).toEqual(desired(3));
  });

  it('a short ARN with no recorded Cluster is the default cluster', () => {
    const c = ctx({ S: target('service/default/svc', 'ecs:service:DesiredCount') });
    const out = stripSiblingOwnedParentMembers('AWS::ECS::Service', 'arn:aws:ecs:us-east-1:1:service/svc', desired(1), desired(3), {}, c);
    expect(out.baseline['DesiredCount']).toBe(3);
  });

  it.each([
    ['another cluster', 'service/other/svc', {}],
    ['a redacted recorded Cluster', 'service/my-cluster/svc', { Cluster: '{{resolve:ssm:/c}}' }],
  ])('keeps comparing for %s', (_l, resourceId, properties) => {
    const physicalId = 'arn:aws:ecs:us-east-1:123456789012:service/svc';
    const c = ctx({ S: target(resourceId, 'ecs:service:DesiredCount') });
    const baseline = desired(1);
    expect(stripSiblingOwnedParentMembers('AWS::ECS::Service', physicalId, baseline, desired(3), properties, c).baseline).toBe(baseline);
  });
});

describe('Lambda alias <- ScalableTarget (lambda:function:ProvisionedConcurrency)', () => {
  const ALIAS = 'arn:aws:lambda:us-east-1:123456789012:function:fn:live';
  const bag = (n: number) => ({ Name: 'live', ProvisionedConcurrencyConfig: { ProvisionedConcurrentExecutions: n } });
  it('owns the alias provisioned concurrency', () => {
    const c = ctx({ P: target('function:fn:live', 'lambda:function:ProvisionedConcurrency') });
    expect(stripSiblingOwnedParentMembers('AWS::Lambda::Alias', ALIAS, bag(1), bag(7), {}, c).baseline).toEqual(bag(7));
  });
  it('adds the owned leaf alone when the template sets no ProvisionedConcurrencyConfig', () => {
    const c = ctx({ P: target('function:fn:live', 'lambda:function:ProvisionedConcurrency') });
    const live = { ...bag(7), Description: 'live' };
    const desired = siblingOwnedRevertDesired('AWS::Lambda::Alias', ALIAS, { Name: 'live' }, live, {}, c);
    expect(desired).toEqual({ Name: 'live', ProvisionedConcurrencyConfig: { ProvisionedConcurrentExecutions: 7 } });
    // ...and the info line stays silent: nothing the bag held moved.
    expect(scalingOwnedDifferences({ Name: 'live' }, live, scalingOwnedPaths('AWS::Lambda::Alias', ALIAS, {}, c))).toEqual([]);
  });

  it('not another alias of the same function', () => {
    const c = ctx({ P: target('function:fn:other', 'lambda:function:ProvisionedConcurrency') });
    const baseline = bag(1);
    expect(stripSiblingOwnedParentMembers('AWS::Lambda::Alias', ALIAS, baseline, bag(7), {}, c).baseline).toBe(baseline);
  });
});

describe('Auto Scaling group <- EC2 Auto Scaling policies and scheduled actions', () => {
  const ASG_TYPE = 'AWS::AutoScaling::AutoScalingGroup';
  const bag = (min: string, max: string, desired: string) => ({ MinSize: min, MaxSize: max, DesiredCapacity: desired });

  it('a scaling policy owns DesiredCapacity, not the sizes', () => {
    const c = ctx({ P: { resourceType: 'AWS::AutoScaling::ScalingPolicy', properties: { AutoScalingGroupName: 'asg' } } });
    const out = stripSiblingOwnedParentMembers(ASG_TYPE, 'asg', bag('1', '4', '1'), { MinSize: 2, MaxSize: 4, DesiredCapacity: 3 }, {}, c);
    expect(out.baseline).toEqual({ MinSize: '1', MaxSize: '4', DesiredCapacity: 3 });
  });

  it('a scheduled action owns DesiredCapacity and the sizes it declares', () => {
    const c = ctx({
      A: { resourceType: 'AWS::AutoScaling::ScheduledAction', properties: { AutoScalingGroupName: 'asg', MinSize: 2 } },
    });
    const out = stripSiblingOwnedParentMembers(ASG_TYPE, 'asg', bag('1', '4', '1'), { MinSize: 2, MaxSize: 5, DesiredCapacity: 3 }, {}, c);
    expect(out.baseline).toEqual({ MinSize: 2, MaxSize: '4', DesiredCapacity: 3 });
  });

  it.each([
    ['its group name, managed scaling on', { AutoScalingGroupArn: 'asg', ManagedScaling: { Status: 'ENABLED' } }],
    ['its group ARN, no ManagedScaling block', { AutoScalingGroupArn: 'arn:aws:autoscaling:us-east-1:1:autoScalingGroup:u-u-i-d:autoScalingGroupName/asg' }],
  ])('an ECS capacity provider naming %s owns DesiredCapacity', (_l, provider) => {
    const c = ctx({ Cp: { resourceType: 'AWS::ECS::CapacityProvider', properties: { AutoScalingGroupProvider: provider } } });
    const out = stripSiblingOwnedParentMembers(ASG_TYPE, 'asg', bag('1', '4', '1'), { MinSize: 1, MaxSize: 4, DesiredCapacity: 3 }, {}, c);
    expect(out.baseline).toEqual({ MinSize: '1', MaxSize: '4', DesiredCapacity: 3 });
  });

  it.each([
    ['managed scaling disabled', { AutoScalingGroupArn: 'asg', ManagedScaling: { Status: 'DISABLED' } }],
    ['another group', { AutoScalingGroupArn: 'other' }],
  ])('an ECS capacity provider with %s owns nothing', (_l, provider) => {
    const c = ctx({ Cp: { resourceType: 'AWS::ECS::CapacityProvider', properties: { AutoScalingGroupProvider: provider } } });
    const baseline = bag('1', '4', '1');
    expect(stripSiblingOwnedParentMembers(ASG_TYPE, 'asg', baseline, { DesiredCapacity: 3 }, {}, c).baseline).toBe(baseline);
  });

  it('a policy on another group owns nothing here', () => {
    const c = ctx({ P: { resourceType: 'AWS::AutoScaling::ScalingPolicy', properties: { AutoScalingGroupName: 'other' } } });
    const baseline = bag('1', '4', '1');
    expect(stripSiblingOwnedParentMembers(ASG_TYPE, 'asg', baseline, { DesiredCapacity: 3 }, {}, c).baseline).toBe(baseline);
  });
});

describe('scalingOwnedDifferences (the info line)', () => {
  const c = ctx({ W: target(`table/${TABLE}`, 'dynamodb:table:WriteCapacityUnits') });
  const owned = scalingOwnedPaths('AWS::DynamoDB::Table', TABLE, {}, c);

  it('names a path whose value moved', () => {
    expect(scalingOwnedDifferences(tableBag(1, 1), tableBag(1, 4), owned)).toHaveLength(1);
  });

  it('is silent for a bag that does not hold the value (a template without DesiredCount)', () => {
    const c2 = ctx({ S: target('service/c/svc', 'ecs:service:DesiredCount') });
    const svc = 'arn:aws:ecs:us-east-1:1:service/c/svc';
    const owned2 = scalingOwnedPaths('AWS::ECS::Service', svc, {}, c2);
    expect(owned2).toHaveLength(1);
    expect(scalingOwnedDifferences({ ServiceName: 'svc' }, { ServiceName: 'svc', DesiredCount: 3 }, owned2)).toEqual([]);
  });

  it('is silent for an equal value, a "2" against a 2 included', () => {
    expect(scalingOwnedDifferences(tableBag(1, 4), tableBag(1, 4), owned)).toEqual([]);
    const text = { ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: '4' } };
    expect(scalingOwnedDifferences(text, tableBag(1, 4), owned)).toEqual([]);
  });
});

it("the scalable target's own Min/Max stay compared", () => {
  const baseline = { MinCapacity: 2, MaxCapacity: 4 };
  const aws = { MinCapacity: 1, MaxCapacity: 4 };
  const c = ctx({ Other: target(`table/${TABLE}`, 'dynamodb:table:WriteCapacityUnits') });
  expect(stripSiblingOwnedParentMembers(TARGET, 'tgt', baseline, aws, {}, c).baseline).toBe(baseline);
});

/**
 * Every mapped target, matched and not matched: a sample id per (dimension,
 * parent). A new mapped target fails here until it gets one.
 */
const SAMPLES = SCALING_TARGET_SAMPLES;

describe('every mapped target matches its own id only', () => {
  const rows = SCALABLE_DIMENSION_VERDICTS.flatMap((v) => v.targets.map((t) => [`${v.dimension}|${t.parent}`, t] as const));
  it.each(rows)('%s', (key, t) => {
    const sample = SAMPLES[key];
    expect(sample, `no sample for ${key}`).toBeDefined();
    const props = sample!.properties ?? {};
    expect(t.ownedPath(sample!.resourceId, sample!.physicalId, props)).toBeDefined();
    expect(t.ownedPath(sample!.other, sample!.physicalId, props)).toBeUndefined();
  });
  it('has no sample for a target the table lacks', () => {
    expect(Object.keys(SAMPLES).sort()).toEqual(rows.map(([k]) => k).sort());
  });
});
