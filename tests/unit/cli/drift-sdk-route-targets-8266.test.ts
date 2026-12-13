import { describe, expect, it, vi } from 'vite-plus/test';
import { PutMetricAlarmCommand } from '@aws-sdk/client-cloudwatch';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { buildRevertNewProperties } from '../../../src/cli/commands/drift/revert-payload.js';
import { unsetKeyRevertSplit } from '../../../src/cli/commands/drift/revert-unset-keys.js';
import { stampCcUnsetKeysAtCapture } from '../../../src/provisioning/cc-unset-at-capture.js';
import { CloudTrailProvider } from '../../../src/provisioning/providers/cloudtrail-provider.js';
import { CloudWatchAlarmProvider } from '../../../src/provisioning/providers/cloudwatch-alarm-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { routeTargetParams } from '../../../src/provisioning/providers/ec2/network-support.js';
import { Route53Provider } from '../../../src/provisioning/providers/route53-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const sendAlarm = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ ec2: {}, cloudWatch: { send: sendAlarm } }),
}));

const ROUTE = 'AWS::EC2::Route';
const ACL = 'AWS::EC2::NetworkAclEntry';
const RECORD = 'AWS::Route53::RecordSet';
const TRAIL = 'AWS::CloudTrail::Trail';
const ALARM = 'AWS::CloudWatch::Alarm';
const alarm = new CloudWatchAlarmProvider();
const ec2 = new EC2Provider();
const providers: Record<string, ResourceProvider> = {
  [ROUTE]: ec2,
  [ACL]: ec2,
  [RECORD]: new Route53Provider(),
  [TRAIL]: new CloudTrailProvider(),
  [ALARM]: alarm,
};
type Bag = Record<string, unknown>;

// Start at capture: a change in which keys a provider stamps or compares must
// not silently shrink the set of replacements this test drives.
async function revert(resourceType: string, observed: Bag, aws: Bag, declared = observed) {
  const provider = providers[resourceType]!;
  const resource: ResourceState = {
    physicalId: 'id',
    resourceType,
    provisionedBy: 'sdk',
    properties: declared,
    observedProperties: observed,
  };
  stampCcUnsetKeysAtCapture(resource, provider);
  const changes = await computeDriftChanges({
    resource,
    logicalId: 'R',
    provider,
    comparisonBaseline: observed,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
  });
  const split = unsetKeyRevertSplit(resourceType, resource, changes, aws, { ccRead: false, provider });
  const send = buildRevertNewProperties(changes, observed, aws, { absentMeansDefault: split.reset });
  return { split, send };
}

describe('SDK drift --revert of mutually exclusive alternatives (#8266)', () => {
  const targets = Object.keys(routeTargetParams({}));
  const pairs = targets.flatMap((recorded) =>
    targets.filter((live) => live !== recorded).map((live) => [recorded, live] as const)
  );

  it('covers every ordered pair of target kinds', () => {
    expect(pairs.length).toBeGreaterThanOrEqual(12 * 11);
  });

  it.each(pairs)('restores %s in place of %s', async (recorded, live) => {
    const observed = { [recorded]: 'recorded' };
    const { split, send } = await revert(ROUTE, observed, { [live]: 'live' });
    expect(split).toEqual({ reset: [live], refused: [] });
    expect(send).toEqual(observed);
  });

  const instance = { InstanceId: 'i-1', NetworkInterfaceId: 'eni-1' };
  const declaredTargets = Object.entries(instance).flatMap(([name, id]) =>
    targets.filter((live) => !Object.hasOwn(instance, live)).map((live) => [name, id, live] as const)
  );
  it.each(declaredTargets)(
    'recognizes the recorded %s %s and its companion beside a live %s',
    async (name, id, live) => {
      const { split } = await revert(ROUTE, instance, { [live]: 'live' }, { [name]: id });
      expect(split).toEqual({ reset: [live], refused: [] });
    }
  );

  it.each([
    {},
    instance,
    { InstanceId: 'i-other' },
    { NetworkInterfaceId: 'eni-other' },
    { InstanceId: 'i-1', NatGatewayId: 'nat-1' },
  ])('refuses to guess which recorded ID to restore for %j', async (declared) => {
    const { split } = await revert(ROUTE, instance, { GatewayId: 'igw-1' }, declared);
    expect(split).toEqual({ reset: [], refused: ['GatewayId'] });
  });

  const alias = { AliasTarget: { DNSName: 'example.com.', HostedZoneId: 'Z1' } };
  const simple = { TTL: '60', ResourceRecords: ['192.0.2.1'] };
  const v4 = { CidrBlock: '192.0.2.0/24' };
  const v6 = { Ipv6CidrBlock: '2001:db8::/64' };
  const advanced = {
    AdvancedEventSelectors: [{ FieldSelectors: [{ Field: 'eventCategory', Equals: ['Management'] }] }],
  };
  const basic = { EventSelectors: [{ ReadWriteType: 'All' }], AdvancedEventSelectors: [] };

  it.each([
    [ROUTE, { GatewayId: 'igw-1' }, { InstanceId: 'i-1', NetworkInterfaceId: 'eni-1' }],
    [ACL, v4, v6],
    [ACL, v6, v4],
    [RECORD, alias, simple],
    [RECORD, simple, alias],
    [TRAIL, advanced, basic],
  ] as const)('restores %s from %j over %j', async (type, observed, live) => {
    const { split, send } = await revert(type, observed, live);
    expect(split.refused).toEqual([]);
    const displaced = Object.keys(live).filter((key) => !Object.hasOwn(observed, key));
    expect(split.reset).toEqual(displaced.sort());
    expect(send).toEqual(observed);
  });

  it.each([
    [ROUTE, {}, { GatewayId: 'igw-1' }, 'GatewayId'],
    [ROUTE, { TransitGatewayId: 'tgw-1', NatGatewayId: 'nat-1' }, { GatewayId: 'igw-1' }, 'GatewayId'],
    [ROUTE, { InstanceId: 'i-1' }, { InstanceId: 'i-1', NetworkInterfaceId: 'eni-1' }, 'NetworkInterfaceId'],
    [ACL, { Protocol: 6 }, { Protocol: 17, ...v4 }, 'CidrBlock'],
    [RECORD, {}, alias, 'AliasTarget'],
    [TRAIL, { AdvancedEventSelectors: [] }, basic, 'EventSelectors'],
  ] as const)('refuses %s without an unambiguous replacement in %j', async (type, observed, live, key) => {
    expect((await revert(type, observed, live)).split.refused).toContain(key);
  });

  it('does not authorize unrelated removals beside a replacement', async () => {
    const { split } = await revert(ACL, v4, { ...v6, PortRange: { From: 80, To: 80 } });
    expect(split).toEqual({ reset: ['Ipv6CidrBlock'], refused: ['PortRange'] });
  });

  it('a drifted but empty selector list cannot replace the live selectors', () => {
    const resource = {
      properties: { EventSelectors: [] },
      observedProperties: { EventSelectors: [] },
      ccUnsetKeysAtCapture: ['AdvancedEventSelectors'],
    };
    const changes = [
      { path: 'EventSelectors', stateValue: [], awsValue: undefined },
      { path: 'AdvancedEventSelectors', stateValue: undefined, awsValue: advanced.AdvancedEventSelectors },
    ];
    const split = unsetKeyRevertSplit(TRAIL, resource, changes, advanced, {
      ccRead: false,
      provider: providers[TRAIL]!,
    });
    expect(split).toEqual({ reset: [], refused: ['AdvancedEventSelectors'] });
  });

  it('requires both an SDK update and a reported change to the recorded target', () => {
    const recorded = { TransitGatewayId: 'tgw-1' };
    const resource = {
      properties: recorded,
      observedProperties: recorded,
      ccUnsetKeysAtCapture: ['GatewayId'],
    };
    const aws = { GatewayId: 'igw-1' };
    const added = { path: 'GatewayId', stateValue: undefined, awsValue: aws.GatewayId };
    const lost = { path: 'TransitGatewayId', stateValue: recorded.TransitGatewayId, awsValue: undefined };
    const sdk = { ccRead: false, provider: ec2 } as const;
    const refused = { reset: [], refused: ['GatewayId'] };
    expect(unsetKeyRevertSplit(ROUTE, resource, [added, lost], aws, { ccRead: true })).toEqual(refused);
    expect(unsetKeyRevertSplit(ROUTE, resource, [added], aws, sdk)).toEqual(refused);
    const templateOnly = { ...resource, observedProperties: {} };
    expect(unsetKeyRevertSplit(ROUTE, templateOnly, [added, lost], aws, sdk)).toEqual(refused);
  });
});

describe('PutMetricAlarm replaces the recorded alarm form (#8266)', () => {
  const metric = { MetricName: 'Errors', Namespace: 'Test', Period: 60, Unit: 'Count' };
  const standard = { ...metric, Statistic: 'Sum', Threshold: 0 };
  const percentile = { ...metric, ExtendedStatistic: 'p95', Threshold: 0 };
  const promql = {
    EvaluationCriteria: {
      PromQLCriteria: { Query: 'avg(up) < 1', PendingPeriod: 60, RecoveryPeriod: 120 },
    },
    EvaluationInterval: 60,
  };
  const math = { Metrics: [{ Id: 'm1', Expression: '1+1' }], Threshold: 0 };
  const anomaly = {
    Metrics: [...math.Metrics, { Id: 'ad1', Expression: 'ANOMALY_DETECTION_BAND(m1)' }],
    ThresholdMetricId: 'ad1',
  };

  async function read(properties: Bag): Promise<Bag> {
    sendAlarm.mockResolvedValueOnce({ MetricAlarms: [properties] });
    const result = await alarm.readCurrentState('alarm', 'R', ALARM);
    if (typeof result !== 'object' || result === null) throw new Error('alarm not read');
    return result;
  }

  it.each([
    [standard, percentile],
    [percentile, standard],
    [math, anomaly],
    [anomaly, math],
    [math, standard],
    [math, percentile],
    [standard, math],
    [percentile, math],
    [anomaly, percentile],
    [percentile, anomaly],
    [promql, percentile],
    [promql, math],
  ] as const)('restores %j over %j through the SDK', async (recorded, live) => {
    // Exercise the actual readback: missing metrics become [], Statistic
    // becomes '', but ExtendedStatistic and ThresholdMetricId stay absent.
    const observed = await read(recorded);
    const aws = await read(live);
    const { split, send } = await revert(ALARM, observed, aws, recorded);
    expect(split.refused).toEqual([]);
    sendAlarm.mockResolvedValueOnce({}).mockResolvedValueOnce({ MetricAlarms: [{ AlarmArn: 'arn:test' }] });
    await alarm.update('R', 'alarm', ALARM, send, aws, { desiredFromAwsReadback: true });
    const puts = sendAlarm.mock.calls.map(([command]) => command)
      .filter((command): command is PutMetricAlarmCommand => command instanceof PutMetricAlarmCommand);
    expect(puts).toHaveLength(1);
    const input = puts[0]!.input;
    expect(input).toMatchObject(recorded);
    for (const key of Object.keys(live)) {
      if (!Object.hasOwn(recorded, key)) expect(input[key as keyof typeof input], key).toBeUndefined();
    }
  });

  it.each([
    [{ Statistic: '' }, { ExtendedStatistic: 'p90' }, 'ExtendedStatistic'],
    [{ ThresholdMetricId: '' }, { Threshold: 0 }, 'Threshold'],
    [{ Metrics: [] }, { Period: 60 }, 'Period'],
    [{ MetricName: 'Errors' }, math, 'Metrics'],
    [math, { ...standard, AlarmDescription: 'live' }, 'AlarmDescription'],
  ] as const)('refuses an unproven replacement from %j over %j', async (observed, live, key) => {
    expect((await revert(ALARM, observed, live)).split.refused).toContain(key);
  });

  it.each([
    ['MetricName', 'Errors'],
    ['Dimensions', [{ Name: 'Resource', Value: 'Test' }]],
    ['Namespace', 'Test'],
    ['Period', 60],
    ['Statistic', 'Sum'],
    ['ExtendedStatistic', 'p90'],
    ['Unit', 'Count'],
  ] as const)('a sparse math capture displaces a newly observed %s', async (key, value) => {
    const { split, send } = await revert(ALARM, math, { [key]: value, Threshold: 0 });
    expect(split).toEqual({ reset: [key], refused: [] });
    expect(send).toEqual(math);
  });

  it('restores a single metric over math even when the capture omitted Metrics', async () => {
    const { split, send } = await revert(ALARM, standard, math);
    expect(split).toEqual({ reset: ['Metrics'], refused: [] });
    expect(send).toEqual(standard);
  });
});
