import { describe, expect, it } from 'vite-plus/test';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { buildRevertNewProperties } from '../../../src/cli/commands/drift/revert-payload.js';
import {
  unsetKeyRevertSplit,
  withoutOtherMode,
} from '../../../src/cli/commands/drift/revert-unset-keys.js';
import { baselineHoldingExpected } from '../../../src/deployment/expected-baseline.js';
import { unsentKeys } from '../../../src/deployment/unsent-baseline.js';
import { stampCcUnsetKeysAtCapture } from '../../../src/provisioning/cc-unset-at-capture.js';
import { withOneModeRecorded } from '../../../src/provisioning/exclusive-modes.js';
import * as providerClasses from '../../../src/provisioning/provider-classes.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { registerAllProviders } from '../../../src/provisioning/register-providers.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;

const registry = new ProviderRegistry();
registerAllProviders(registry, providerClasses);

/** What AWS reports in each mode, and every set of those keys a template may declare. */
interface ModeCase {
  modes: Record<string, { read: Bag; declared: string[][] }>;
  common: Bag;
}

const TEMPLATE = { LaunchTemplateId: 'lt-1', Version: '1' };
const CASES: Record<string, ModeCase> = {
  'AWS::DynamoDB::Table': {
    common: { TableName: 't', Tags: [] },
    modes: {
      unnamed: {
        read: { ProvisionedThroughput: { ReadCapacityUnits: 2, WriteCapacityUnits: 1 } },
        declared: [['ProvisionedThroughput']],
      },
      provisioned: {
        read: {
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: { ReadCapacityUnits: 2, WriteCapacityUnits: 1 },
        },
        declared: [['ProvisionedThroughput'], ['ProvisionedThroughput', 'BillingMode']],
      },
      onDemand: {
        read: {
          BillingMode: 'PAY_PER_REQUEST',
          ProvisionedThroughput: { ReadCapacityUnits: 0, WriteCapacityUnits: 0 },
        },
        declared: [['BillingMode']],
      },
      onDemandCapped: {
        read: {
          BillingMode: 'PAY_PER_REQUEST',
          ProvisionedThroughput: { ReadCapacityUnits: 0, WriteCapacityUnits: 0 },
          OnDemandThroughput: { MaxReadRequestUnits: 5, MaxWriteRequestUnits: 5 },
        },
        declared: [['BillingMode', 'OnDemandThroughput']],
      },
    },
  },
  'AWS::Kinesis::Stream': {
    common: { Name: 's', RetentionPeriodHours: 24 },
    modes: {
      provisioned: {
        read: { StreamModeDetails: { StreamMode: 'PROVISIONED' }, ShardCount: 2 },
        declared: [['ShardCount'], ['ShardCount', 'StreamModeDetails']],
      },
      onDemand: {
        read: {
          StreamModeDetails: { StreamMode: 'ON_DEMAND' },
          RecordDistributionStrategy: 'USER_PARTITION_KEY',
        },
        declared: [['StreamModeDetails'], ['StreamModeDetails', 'RecordDistributionStrategy']],
      },
    },
  },
  'AWS::SQS::Queue': {
    common: { QueueName: 'q', VisibilityTimeout: 30 },
    modes: {
      managed: {
        read: { SqsManagedSseEnabled: true, KmsMasterKeyId: '' },
        declared: [['SqsManagedSseEnabled']],
      },
      kms: {
        read: {
          SqsManagedSseEnabled: false,
          KmsMasterKeyId: 'alias/aws/sqs',
          KmsDataKeyReusePeriodSeconds: 300,
        },
        declared: [['KmsMasterKeyId'], ['KmsMasterKeyId', 'KmsDataKeyReusePeriodSeconds']],
      },
    },
  },
  'AWS::EFS::FileSystem': {
    common: { PerformanceMode: 'generalPurpose' },
    modes: {
      bursting: { read: { ThroughputMode: 'bursting' }, declared: [['ThroughputMode']] },
      elastic: { read: { ThroughputMode: 'elastic' }, declared: [['ThroughputMode']] },
      provisioned: {
        read: { ThroughputMode: 'provisioned', ProvisionedThroughputInMibps: 2 },
        declared: [['ThroughputMode', 'ProvisionedThroughputInMibps']],
      },
    },
  },
  'AWS::AutoScaling::AutoScalingGroup': {
    common: { AutoScalingGroupName: 'g', MinSize: 0, MaxSize: 1 },
    modes: {
      template: { read: { LaunchTemplate: TEMPLATE }, declared: [['LaunchTemplate']] },
      mixed: {
        read: {
          MixedInstancesPolicy: { LaunchTemplate: { LaunchTemplateSpecification: TEMPLATE } },
        },
        declared: [['MixedInstancesPolicy']],
      },
    },
  },
};

const pick = (bag: Bag, keys: string[]): Bag =>
  Object.fromEntries(keys.map((key) => [key, bag[key]]));
const sameMode = (a: string, b: string): boolean =>
  a === b || [['unnamed', 'provisioned'], ['onDemand', 'onDemandCapped']].some((m) => m.includes(a) && m.includes(b));

const ROWS = Object.entries(CASES).flatMap(([type, { modes, common }]) =>
  Object.entries(modes).flatMap(([from, { read, declared }]) =>
    declared.flatMap((keys) =>
      Object.entries(modes)
        .filter(([to]) => !sameMode(from, to))
        .map(([to, other]) => ({
          name: `${type} ${from} (${keys.join(' + ')}) switched to ${to}`,
          type,
          before: { ...common, ...read },
          after: { ...common, ...other.read },
          properties: pick({ ...common, ...read }, [Object.keys(common)[0]!, ...keys]),
        }))
    )
  )
);

function recordOf(type: string, properties: Bag, observedProperties: Bag): ResourceState {
  const record = {
    physicalId: 'id',
    resourceType: type,
    provisionedBy: 'sdk',
    properties,
    observedProperties,
  } as ResourceState;
  stampCcUnsetKeysAtCapture(record, registry.getProvider(type));
  return record;
}

const changesOf = (record: ResourceState, aws: Bag) =>
  computeDriftChanges({
    resource: record,
    logicalId: 'R',
    provider: registry.getProvider(record.resourceType),
    comparisonBaseline: record.observedProperties!,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
  });

/** What `--revert` sends. */
async function sentByRevert(record: ResourceState, aws: Bag): Promise<Bag> {
  const provider = registry.getProvider(record.resourceType);
  const changes = await changesOf(record, aws);
  const split = unsetKeyRevertSplit(record.resourceType, record, changes, aws, {
    ccRead: false,
    provider,
  });
  expect(split.refused).toEqual([]);
  return buildRevertNewProperties(changes, record.observedProperties!, aws, {
    absentMeansDefault: split.reset,
  });
}

/** What the next deploy of another property stores. */
async function deployed(record: ResourceState, aws: Bag): Promise<ResourceState> {
  const { baseline } = await baselineHoldingExpected({
    logicalId: 'R',
    record,
    read: aws,
    provider: registry.getProvider(record.resourceType),
    against: 'template',
    keys: unsentKeys(record.resourceType, record.properties, record.properties),
    unsent: record.observedProperties,
    sentFrom: [record.properties],
  });
  return recordOf(record.resourceType, record.properties, baseline);
}

describe('a mode switched outside cdkd (#9964)', () => {
  it('has every type and mode on both sides (floor)', () => {
    expect(ROWS.length).toBeGreaterThanOrEqual(19);
  });

  it.each(ROWS)('$name: reported, and --revert sends the recorded mode alone', async (row) => {
    const record = recordOf(row.type, row.properties, row.before);
    expect(await changesOf(record, row.after)).not.toEqual([]);
    expect(await sentByRevert(record, row.after)).toEqual(row.before);
  });

  it.each(ROWS)('$name: a deploy of another property keeps one mode', async (row) => {
    const stored = await deployed(recordOf(row.type, row.properties, row.before), row.after);
    expect(stored.observedProperties).toEqual(row.before);
    expect(await sentByRevert(stored, row.after)).toEqual(row.before);
    expect(await changesOf(stored, row.before)).toEqual([]);
  });

  it.each(ROWS)('$name: a record that mixes both modes is read as the declared one', async (row) => {
    const declared = Object.keys(row.properties);
    const mixed = { ...row.after, ...pick(row.before, declared) };
    const healed = withOneModeRecorded(recordOf(row.type, row.properties, mixed));
    expect(await changesOf(healed, row.before)).toEqual([]);
    // Leaving `BillingMode` out is how an update asks for a provisioned table.
    const { BillingMode: mode, ...sent } = { BillingMode: 'PROVISIONED', ...(await sentByRevert(healed, row.after)) };
    const { BillingMode: wanted = 'PROVISIONED', ...before } = row.before as Bag;
    expect(sent).toEqual(before);
    expect(mode).toEqual(wanted);
  });

  it.each(ROWS)('$name: a record of one mode stays as it is', (row) => {
    const record = recordOf(row.type, row.properties, row.before);
    expect(withOneModeRecorded(record)).toBe(record);
  });

  it('reads a provisioned table whose mode AWS names after a switch back as unchanged', async () => {
    const { common, modes } = CASES['AWS::DynamoDB::Table']!;
    const before = { ...common, ...modes['unnamed']!.read };
    const record = recordOf(
      'AWS::DynamoDB::Table',
      pick(before, ['ProvisionedThroughput']),
      before
    );
    expect(await changesOf(record, { ...common, ...modes['provisioned']!.read })).toEqual([]);
  });

  it.each(ROWS)('$name: without a snapshot, --revert sends none of the other mode', async (row) => {
    const { observedProperties: _none, ...record } = recordOf(row.type, row.properties, row.before);
    const changes = await computeDriftChanges({
      resource: record,
      logicalId: 'R',
      provider: registry.getProvider(row.type),
      comparisonBaseline: row.properties,
      aws: row.after,
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(changes).not.toEqual([]);
    const overlay = buildRevertNewProperties(changes, row.properties, row.after, {
      preserveUntemplated: true,
    });
    const sent = withoutOtherMode(row.type, record, changes, overlay, row.after);
    expect(sent).toMatchObject(row.properties);
    const idle: Bag = {
      ProvisionedThroughput: { ReadCapacityUnits: 0, WriteCapacityUnits: 0 },
      SqsManagedSseEnabled: false,
      KmsMasterKeyId: '',
    };
    for (const [key, value] of Object.entries(sent)) {
      if (Object.hasOwn(row.properties, key)) continue;
      expect([(row.before as Bag)[key], idle[key]]).toContainEqual(value);
    }
  });

  it.each(ROWS)('$name: a mixed record without a list of unset keys sends one mode', async (row) => {
    const mixed = { ...row.after, ...pick(row.before, Object.keys(row.properties)) };
    const { ccUnsetKeysAtCapture: _none, ...older } = recordOf(row.type, row.properties, mixed);
    const healed = withOneModeRecorded(older as ResourceState);
    const changes = await changesOf(healed, row.after);
    const overlay = buildRevertNewProperties(changes, healed.observedProperties!, row.after);
    const sent = withoutOtherMode(row.type, healed, changes, overlay, row.after);
    for (const [key, value] of Object.entries(sent)) {
      const allowed = [(row.before as Bag)[key], healed.observedProperties![key]];
      expect(allowed).toContainEqual(value);
    }
  });

  const SQS = CASES['AWS::SQS::Queue']!;
  const KMS = { ...SQS.common, ...SQS.modes['kms']!.read };
  const PLAIN = { ...SQS.common, SqsManagedSseEnabled: false, KmsMasterKeyId: '' };

  it('keeps an unencrypted queue moved to KMS reported after a deploy', async () => {
    const properties = { QueueName: 'q', SqsManagedSseEnabled: false };
    const stored = await deployed(recordOf('AWS::SQS::Queue', properties, PLAIN), KMS);
    expect(stored.observedProperties).toEqual(PLAIN);
    expect(await sentByRevert(stored, KMS)).toEqual(PLAIN);
  });

  it('reports and reverts it from an older snapshot that left the empty key out', async () => {
    const properties = { QueueName: 'q', SqsManagedSseEnabled: false };
    const { KmsMasterKeyId: _unread, ...older } = PLAIN as Bag;
    const stored = await deployed(recordOf('AWS::SQS::Queue', properties, older), KMS);
    expect(stored.observedProperties).toEqual(PLAIN);
    expect(await sentByRevert(stored, KMS)).toEqual(PLAIN);
  });

  it('fills in a setting an older snapshot of a stream did not have yet', async () => {
    const stream = CASES['AWS::Kinesis::Stream']!;
    const properties = { StreamModeDetails: { StreamMode: 'ON_DEMAND' } };
    const before = {
      ...stream.common,
      ...properties,
      RecordDistributionStrategy: 'USER_PARTITION_KEY',
    };
    const { RecordDistributionStrategy: _unread, ...older } = before as Bag;
    const after = {
      ...stream.common,
      StreamModeDetails: { StreamMode: 'PROVISIONED' },
      ShardCount: 4,
    };
    const stored = await deployed(recordOf('AWS::Kinesis::Stream', properties, older), after);
    expect(stored.observedProperties).toEqual(before);
  });

  it('never drops a setting the template declares and the revert restores', () => {
    const live = { KmsMasterKeyId: 'b', SqsManagedSseEnabled: false };
    const changes = [
      { path: 'KmsMasterKeyId', stateValue: 'a', awsValue: 'b' },
      { path: 'SqsManagedSseEnabled', stateValue: true, awsValue: false },
    ];
    const sent = withoutOtherMode(
      'AWS::SQS::Queue',
      { properties: { KmsMasterKeyId: 'a' }, observedProperties: { SqsManagedSseEnabled: true } },
      changes,
      { KmsMasterKeyId: 'a', SqsManagedSseEnabled: true },
      live
    );
    expect(sent['KmsMasterKeyId']).toBe('a');
  });

  it('reads a boolean an older record holds as text', () => {
    const properties = { SqsManagedSseEnabled: 'true' };
    const changes = [{ path: 'SqsManagedSseEnabled', stateValue: 'true', awsValue: false }];
    const sent = withoutOtherMode(
      'AWS::SQS::Queue',
      { properties },
      changes,
      { ...KMS, ...properties },
      KMS
    );
    expect(sent).toEqual({ ...SQS.common, ...properties });
  });

  it.each(ROWS)('$name: a snapshot without the declared keys sends one mode', async (row) => {
    const snapshot = Object.fromEntries(
      Object.entries(row.before).filter(([key]) => key in CASES[row.type]!.common)
    );
    const record = { properties: row.properties, observedProperties: snapshot };
    const restored = { ...snapshot, ...row.properties };
    const changes = Object.keys(row.properties)
      .filter((key) => JSON.stringify((row.after as Bag)[key]) !== JSON.stringify((row.before as Bag)[key]))
      .map((path) => ({ path, stateValue: (row.before as Bag)[path], awsValue: (row.after as Bag)[path] }));
    const overlay = buildRevertNewProperties(changes, restored, row.after);
    const sent = withoutOtherMode(row.type, record, changes, overlay, row.after);
    const idle: Bag = {
      ProvisionedThroughput: { ReadCapacityUnits: 0, WriteCapacityUnits: 0 },
      SqsManagedSseEnabled: false,
      KmsMasterKeyId: '',
    };
    for (const [key, value] of Object.entries(sent)) {
      expect([(row.before as Bag)[key], idle[key]]).toContainEqual(value);
    }
  });

  it('keeps KMS taken with --accept on that queue', async () => {
    const properties = { QueueName: 'q', SqsManagedSseEnabled: false };
    const accepted = recordOf('AWS::SQS::Queue', properties, KMS);
    expect(withOneModeRecorded(accepted)).toBe(accepted);
    expect((await deployed(accepted, KMS)).observedProperties).toEqual(KMS);
  });

  it('does not bring back a setting the same deploy removed', async () => {
    const before = { QueueName: 'q', KmsMasterKeyId: 'alias/aws/sqs', KmsDataKeyReusePeriodSeconds: 600 };
    const { KmsDataKeyReusePeriodSeconds: _removed, ...properties } = before;
    const { baseline } = await baselineHoldingExpected({
      logicalId: 'R',
      record: recordOf('AWS::SQS::Queue', properties, { ...KMS, ...before }),
      read: { ...SQS.common, ...SQS.modes['managed']!.read },
      provider: registry.getProvider('AWS::SQS::Queue'),
      against: 'template',
      keys: unsentKeys('AWS::SQS::Queue', before, properties),
      unsent: { ...KMS, ...before },
      sentFrom: [before],
    });
    expect(baseline).toEqual(KMS);
  });

  const TUNING: Record<string, Bag> = {
    'AWS::DynamoDB::Table': { OnDemandThroughput: { MaxReadRequestUnits: 5, MaxWriteRequestUnits: 5 } },
    'AWS::Kinesis::Stream': { RecordDistributionStrategy: 'USER_PARTITION_KEY' },
    'AWS::SQS::Queue': { KmsDataKeyReusePeriodSeconds: 300 },
    'AWS::EFS::FileSystem': { ProvisionedThroughputInMibps: 2 },
  };
  it.each(
    Object.entries(TUNING).flatMap(([type, properties]) =>
      Object.entries(CASES[type]!.modes).map(([mode, { read }]) => ({ type, mode, properties, read }))
    )
  )('$type $mode: a template that only tunes a mode does not choose it', async (row) => {
    for (const live of [row.read, { ...row.read, ...row.properties }]) {
      const record = recordOf(row.type, row.properties, live);
      expect(withOneModeRecorded(record)).toBe(record);
      const { baseline } = await baselineHoldingExpected({
        logicalId: 'R',
        record: { ...record, observedProperties: undefined },
        read: live,
        provider: registry.getProvider(row.type),
        against: 'template',
      });
      expect(baseline).toEqual({ ...live, ...row.properties });
    }
  });

  it('adds no value in the SDK spelling to a Cloud Control baseline', () => {
    const mixed = { SqsManagedSseEnabled: true, KmsMasterKeyId: 'alias/aws/sqs' };
    const record = recordOf('AWS::SQS::Queue', { SqsManagedSseEnabled: true }, mixed);
    const healed = (provisionedBy: 'sdk' | 'cc-api') =>
      withOneModeRecorded({ ...record, provisionedBy }).observedProperties;
    expect(healed('cc-api')).toEqual({ SqsManagedSseEnabled: true });
    expect(healed('sdk')).toEqual({ SqsManagedSseEnabled: true, KmsMasterKeyId: '' });
  });

  it('leaves a template that declares settings of both modes alone', () => {
    const both = { StreamModeDetails: { StreamMode: 'ON_DEMAND' }, ShardCount: 1 };
    const record = recordOf('AWS::Kinesis::Stream', both, both);
    expect(withOneModeRecorded(record)).toBe(record);
  });

  it('keeps refusing an unset setting of the recorded mode', async () => {
    const before = { StreamModeDetails: { StreamMode: 'ON_DEMAND' } };
    const record = recordOf('AWS::Kinesis::Stream', before, before);
    const aws = { ...before, RecordDistributionStrategy: 'UNIFORM' };
    const split = unsetKeyRevertSplit(
      record.resourceType,
      record,
      await changesOf(record, aws),
      aws,
      { ccRead: false, provider: registry.getProvider(record.resourceType) }
    );
    expect(split.refused).toEqual(['RecordDistributionStrategy']);
  });
});
