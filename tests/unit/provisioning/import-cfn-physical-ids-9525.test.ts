import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { eventsSend, kinesisSend } = vi.hoisted(() => ({ eventsSend: vi.fn(), kinesisSend: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', async (original) => ({
  ...(await original<typeof import('../../../src/utils/aws-clients.js')>()),
  getAwsClients: () => ({ eventBridge: { send: eventsSend, config: { region: vi.fn() } } }),
}));
vi.mock('@aws-sdk/client-kinesis', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-kinesis')>()),
  KinesisClient: vi.fn(() => ({ send: kinesisSend, config: { region: vi.fn() } })),
}));

import { ResourceNotFoundException } from '@aws-sdk/client-kinesis';
import { refuseIdOfAnotherAddress } from '../../../src/cli/commands/import/address-in-id.js';
import { cfnRefValueFromPhysicalId } from '../../../src/deployment/intrinsic-resolver/ref-values.js';
import { toCloudControlIdentifier } from '../../../src/provisioning/cc-import-identifier.js';
import { PRIMARY_IDENTIFIER_SNAPSHOT } from '../../../src/provisioning/primary-identifier-snapshot.generated.js';
import { EventBridgeRuleProvider } from '../../../src/provisioning/providers/eventbridge-rule-provider.js';
import { KinesisStreamConsumerProvider } from '../../../src/provisioning/providers/kinesis-streamconsumer-provider.js';

const fixture = <T>(path: string): T =>
  JSON.parse(readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8')) as T;

const fieldsOf = (type: string): string[] =>
  PRIMARY_IDENTIFIER_SNAPSHOT.get(type)!.map((pointer) => pointer.replace('/properties/', ''));

const identifier = (
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown>,
  fromCloudFormation = true
): string =>
  toCloudControlIdentifier({
    resourceType,
    logicalId: 'R',
    physicalId,
    properties,
    fields: fieldsOf(resourceType),
    fromCloudFormation,
  });

const POLICY = 'AWS::ApplicationAutoScaling::ScalingPolicy';
const POLICY_ARN =
  'arn:aws:autoscaling:us-east-1:123456789012:scalingPolicy:uuid:resource/dynamodb/table/T:policyName/p';
const PLAN_ARN =
  'arn:aws:autoscaling-plans:us-east-1:123456789012:scalingPlan:scalingPlanName/Pl-abc:scalingPlanVersion/1';

describe('an identifier field the template can leave out', () => {
  it.each([
    ['table/T', 'dynamodb:table:ReadCapacityUnits', 'dynamodb'],
    ['service/c/s', 'ecs:service:DesiredCount', 'ecs'],
  ])('takes the scalable dimension of %s from the target', (resource, dimension, namespace) => {
    expect(
      identifier(POLICY, POLICY_ARN, { ScalingTargetId: `${resource}|${dimension}|${namespace}` })
    ).toBe(`${POLICY_ARN}|${dimension}`);
  });

  it('prefers the dimension the template declares', () => {
    expect(
      identifier(POLICY, POLICY_ARN, { ScalableDimension: 'a:b:c', ScalingTargetId: 'r|x:y:z|n' })
    ).toBe(`${POLICY_ARN}|a:b:c`);
  });

  it.each([[{ Ref: 'Target' }], ['table/T'], ['r|only'], ['a|b|c|d'], [undefined]])(
    'still refuses a policy whose target is %j',
    (target) => {
      expect(() => identifier(POLICY, POLICY_ARN, { ScalingTargetId: target })).toThrow(
        /no literal value for Arn or ScalableDimension/
      );
    }
  );

  it('reads the name and version of a scaling plan from its ARN', () => {
    expect(identifier('AWS::AutoScalingPlans::ScalingPlan', PLAN_ARN, {})).toBe('1|Pl-abc');
    expect(
      cfnRefValueFromPhysicalId('AWS::AutoScalingPlans::ScalingPlan', '1|Pl-abc', (keys) =>
        keys.includes('ScalingPlanArn') ? PLAN_ARN : undefined
      )
    ).toBe(PLAN_ARN);
  });

  it('refuses an ARN the user typed, which can name a plan of another Region', () => {
    expect(() => identifier('AWS::AutoScalingPlans::ScalingPlan', PLAN_ARN, {}, false)).toThrow(
      /no literal value for ScalingPlanVersion or ScalingPlanName/
    );
  });
});

const PARENT_DECLARED = 'assumed, not measured: the service needs the parent field, so a deployed template declares it';
/**
 * Composite types whose template may leave out two or more identifier fields and whose
 * CloudFormation id is not known to be the whole identifier. A new one is reviewed here: read the
 * missing fields from what CloudFormation hands over, or say why it needs nothing.
 */
const REVIEWED: Readonly<Record<string, string>> = {
  'AWS::AmplifyUIBuilder::Component': PARENT_DECLARED,
  'AWS::AmplifyUIBuilder::Form': PARENT_DECLARED,
  'AWS::AmplifyUIBuilder::Theme': PARENT_DECLARED,
  'AWS::ApplicationAutoScaling::ScalingPolicy': 'FIELDS_FROM_CLOUDFORMATION',
  'AWS::AutoScalingPlans::ScalingPlan': 'FIELDS_FROM_CLOUDFORMATION',
  'AWS::DataZone::EnvironmentActions': 'refused: the documented Ref has two of the three parts',
  'AWS::EC2::LocalGatewayRoute': 'not handled: the documented Ref is reversed, and it needs an Outpost to measure',
  'AWS::GuardDuty::IPSet': PARENT_DECLARED,
  'AWS::GuardDuty::Member': PARENT_DECLARED,
  'AWS::GuardDuty::ThreatIntelSet': PARENT_DECLARED,
  'AWS::MediaLive::Multiplexprogram': PARENT_DECLARED,
  'AWS::QuickSight::DataSet': PARENT_DECLARED,
  'AWS::QuickSight::DataSource': PARENT_DECLARED,
  'AWS::QuickSight::Folder': PARENT_DECLARED,
  'AWS::QuickSight::RefreshSchedule': PARENT_DECLARED,
  'AWS::QuickSight::Topic': PARENT_DECLARED,
  'AWS::QuickSight::TopicV2': PARENT_DECLARED,
  'AWS::QuickSight::VPCConnection': PARENT_DECLARED,
  'AWS::ServiceCatalogAppRegistry::AttributeGroupAssociation': 'refused: closed to new customers, not measurable',
  'AWS::ServiceCatalogAppRegistry::ResourceAssociation': 'refused: closed to new customers, not measurable',
};

describe('every composite type whose template can leave out two identifier fields', () => {
  it('is handled or reviewed', () => {
    type Paths = { types: Record<string, string[][]> };
    const required = fixture<Paths>('tests/fixtures/cfn-registry-top-level-required.json').types;
    const coverage = fixture<{
      types: { resourceType: string; tier: number; status: string; primaryIdentifier: string[] }[];
    }>('docs/_generated/ref-segment-coverage.json').types;
    const open = coverage
      .filter((row) => row.tier !== 1 && row.status !== 'compound')
      .filter((row) => {
        const declared = new Set((required[row.resourceType] ?? []).map((path) => path[0]));
        return row.primaryIdentifier.filter((field) => !declared.has(field)).length > 1;
      })
      .map((row) => row.resourceType)
      .sort();
    expect(open).toEqual(Object.keys(REVIEWED).sort());
  });
});

describe('AWS::Events::Rule', () => {
  const importRule = (knownPhysicalId: string, properties: Record<string, unknown> = {}) =>
    new EventBridgeRuleProvider().import({
      logicalId: 'Rule',
      resourceType: 'AWS::Events::Rule',
      stackName: 'S',
      region: 'us-east-1',
      properties,
      knownPhysicalId,
    });
  beforeEach(() => eventsSend.mockReset());

  it.each([
    ['rule/r', 'r', undefined],
    ['rule/bus/r', 'r', 'bus'],
    ['rule/aws.partner/x.com/a/b/r', 'r', 'aws.partner/x.com/a/b'],
  ])("finds %s by CloudFormation's id, which is also the rule's Ref", async (path, name, bus) => {
    const arn = `arn:aws:events:us-east-1:123456789012:${path}`;
    eventsSend.mockResolvedValue({ Arn: arn });
    const cfnId = cfnRefValueFromPhysicalId('AWS::Events::Rule', arn);
    expect(cfnId).toBe(bus === undefined ? name : `${bus}|${name}`);
    const result = await importRule(cfnId, { EventBusName: bus && { Ref: 'Bus' } });
    expect(result?.physicalId).toBe(arn);
    expect(eventsSend.mock.calls[0]![0].input).toEqual({
      Name: name,
      ...(bus !== undefined && { EventBusName: bus }),
    });
  });

  it('does not read an id with an empty bus as a rule on the default bus', async () => {
    eventsSend.mockResolvedValue({});
    await importRule('|r', { EventBusName: { Ref: 'Bus' } });
    expect(eventsSend.mock.calls[0]![0].input).toEqual({ Name: '|r' });
    expect(() =>
      refuseIdOfAnotherAddress({
        resourceType: 'AWS::Events::Rule',
        givenId: '|r',
        physicalId: 'arn:aws:events:us-east-1:123456789012:rule/r',
        properties: { EventBusName: { Ref: 'Bus' } },
        sibling: () => undefined,
      })
    ).toThrow(/does not say which EventBusName/);
  });

  it.each(['A|arn:aws:events:us-east-1:123456789012:rule/B/r', 'A|x/r'])(
    'does not take a rule name out of %s',
    async (id) => {
      eventsSend.mockResolvedValue({});
      await importRule(id);
      expect(eventsSend.mock.calls[0]![0].input.Name).not.toBe('r');
      expect(eventsSend.mock.calls[0]![0].input.EventBusName).not.toBe('A');
    }
  );

  it('refuses an id of a rule on another bus than the declared one', () => {
    const check = (givenId: string, bus: unknown) => () =>
      refuseIdOfAnotherAddress({
        resourceType: 'AWS::Events::Rule',
        givenId,
        physicalId: 'arn:aws:events:us-east-1:123456789012:rule/bus/r',
        properties: { EventBusName: bus },
        sibling: () => undefined,
      });
    expect(check('bus|r', 'bus')).not.toThrow();
    expect(check('bus|r', { Ref: 'Bus' })).not.toThrow();
    expect(check('bus|r', 'other')).toThrow(/another EventBusName/);
    const busArn = 'arn:aws:events:us-east-1:123456789012:event-bus/bus';
    for (const bus of ['bus', busArn]) expect(check(`${busArn}|r`, bus)).not.toThrow();
    expect(check(`${busArn}|r`, 'other')).toThrow(/another EventBusName/);
  });
});

describe('AWS::Kinesis::StreamConsumer', () => {
  const streamArn = 'arn:aws:kinesis:us-east-1:123456789012:stream/s';
  const arn = `${streamArn}/consumer/c:1700000000`;
  const importConsumer = (properties: Record<string, unknown>, knownPhysicalId?: string) =>
    new KinesisStreamConsumerProvider().import({
      logicalId: 'C',
      resourceType: 'AWS::Kinesis::StreamConsumer',
      stackName: 'S',
      region: 'us-east-1',
      properties,
      ...(knownPhysicalId !== undefined && { knownPhysicalId }),
    });
  const described = (status = 'ACTIVE') => ({
    ConsumerDescription: {
      ConsumerARN: arn,
      ConsumerName: 'c',
      ConsumerStatus: status,
      ConsumerCreationTimestamp: new Date(1_700_000_000_000),
      StreamARN: streamArn,
    },
  });
  beforeEach(() => kinesisSend.mockReset());

  it('finds it by its ARN and records what create records', async () => {
    kinesisSend.mockResolvedValue(described());
    expect(await importConsumer({}, arn)).toEqual({
      physicalId: arn,
      attributes: {
        ConsumerARN: arn,
        ConsumerName: 'c',
        ConsumerStatus: 'ACTIVE',
        ConsumerCreationTimestamp: '2023-11-14T22:13:20.000Z',
        Id: arn,
        StreamARN: streamArn,
      },
    });
    expect(kinesisSend.mock.calls[0]![0].input).toEqual({ ConsumerARN: arn });
  });

  it('finds it by name and stream when no id is given', async () => {
    kinesisSend.mockResolvedValue(described());
    const result = await importConsumer({ ConsumerName: 'c', StreamARN: streamArn });
    expect(result?.physicalId).toBe(arn);
    expect(kinesisSend.mock.calls[0]![0].input).toEqual({ ConsumerName: 'c', StreamARN: streamArn });
  });

  it('does not search by name when the given id is empty', async () => {
    kinesisSend.mockResolvedValue({});
    await importConsumer({ ConsumerName: 'c', StreamARN: streamArn }, '');
    expect(kinesisSend.mock.calls[0]![0].input).toEqual({ ConsumerARN: '' });
  });

  it('asks nothing when the stream is not known yet', async () => {
    expect(await importConsumer({ ConsumerName: 'c', StreamARN: { Ref: 'S' } })).toBeNull();
    expect(kinesisSend).not.toHaveBeenCalled();
  });

  it('reads a missing or a deleting consumer as not found, and throws any other failure', async () => {
    kinesisSend.mockResolvedValueOnce(described('DELETING'));
    expect(await importConsumer({}, arn)).toBeNull();
    kinesisSend.mockRejectedValueOnce(
      new ResourceNotFoundException({ message: 'gone', $metadata: {} })
    );
    expect(await importConsumer({}, arn)).toBeNull();
    kinesisSend.mockRejectedValueOnce(new Error('throttled'));
    await expect(importConsumer({}, arn)).rejects.toThrow('throttled');
  });
});
