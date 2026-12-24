/**
 * go-to-k/cdkd#8610 (residual of #8603): an update recorded a value its
 * provider never applied, the post-write read (AWS unchanged) became the drift
 * baseline, and `cdkd drift` reported no drift while the record and AWS
 * disagreed. Through the deploy's real drain and drift's real comparison, with
 * the real SDK providers: the drain names the key unsettled, and drift then
 * reports it against the record.
 */
import { describe, it, expect } from 'vite-plus/test';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { unappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { withUnsettledRecordChanges } from '../../../src/cli/commands/drift/unsettled-changes.js';
import { unappliedMarkKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { PropertyDrift } from '../../../src/analyzer/drift-calculator.js';
import type { ResourceState } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';

const { realAws } = loadProviderRegistries();
const providerOf = (type: string): ResourceProvider =>
  realAws.getProviderFor({ resourceType: type, provisionedBy: 'sdk' }).provider;

const FIREHOSE = 'AWS::KinesisFirehose::DeliveryStream';
const ROLE = 'arn:aws:iam::123456789012:role/firehose-source';
const STREAM_A = 'arn:aws:kinesis:us-east-1:123456789012:stream/a';
const STREAM_B = 'arn:aws:kinesis:us-east-1:123456789012:stream/b';
const source = (arn: string) => ({ KinesisStreamARN: arn, RoleARN: ROLE });
const firehose = (arn: string) => ({
  DeliveryStreamName: 'stream',
  DeliveryStreamType: 'KinesisStreamAsSource',
  KinesisStreamSourceConfiguration: source(arn),
});

const CLOUD_MAP = 'AWS::ServiceDiscovery::Service';
const service = (policy: string) => ({
  Name: 'svc',
  DnsConfig: { NamespaceId: 'ns-1', DnsRecords: [{ Type: 'A', TTL: 60 }], RoutingPolicy: policy },
});

interface Update {
  type: string;
  before: Record<string, unknown>;
  beforeRead: Record<string, unknown>;
  after: Record<string, unknown>;
  afterRead: Record<string, unknown>;
  inPlace?: boolean;
  extra?: Partial<ResourceState>;
  provisionedBy?: 'sdk' | 'cc-api';
  /** Wraps the routed provider (a transition hook, say). */
  wrap?: (provider: ResourceProvider) => ResourceProvider;
}

/** Drain an in-place update's own-write capture; returns the saved record and warnings. */
async function deploy(u: Update): Promise<{ record: ResourceState; warns: string[] }> {
  const warns: string[] = [];
  const capture = new ObservedCapture({
    logger: { debug: () => {}, warn: (m: string) => void warns.push(m) },
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: u.wrap
      ? ({
          getProviderFor: (input: Parameters<typeof realAws.getProviderFor>[0]) => {
            const route = realAws.getProviderFor(input);
            return { ...route, provider: u.wrap!(route.provider) };
          },
        } as never)
      : realAws,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
  });
  const base = { physicalId: 'p-1', resourceType: u.type, provisionedBy: u.provisionedBy ?? ('sdk' as const) };
  const previous: Record<string, ResourceState> = {
    R: { ...base, properties: u.before, observedProperties: u.beforeRead, attributes: {}, dependencies: [] },
  };
  const next: Record<string, ResourceState> = {
    R: { ...base, properties: u.after, attributes: {}, dependencies: [], ...u.extra },
  };
  const read = { readCurrentState: async () => structuredClone(u.afterRead) } as never;
  capture.kickOffObservedCapture(
    read,
    'R',
    'p-1',
    u.type,
    u.after,
    { afterOwnWrite: true },
    undefined,
    undefined,
    u.inPlace === false ? { sent: [] } : { sent: [], inPlace: true }
  );
  await capture.drainObservedCaptures(next, previous);
  return { record: next['R']!, warns };
}

/** Drift's changes for `record` against `aws`: the observed comparison plus the unsettled keys. */
async function driftOf(record: ResourceState, aws: Record<string, unknown>) {
  const provider = providerOf(record.resourceType);
  const compared = await computeDriftChanges({
    resource: record,
    logicalId: 'R',
    provider,
    comparisonBaseline: record.observedProperties!,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
  });
  return withUnsettledRecordChanges({ resource: record, provider, aws, changes: compared });
}

const DROPPED_SOURCE: Update = {
  type: FIREHOSE,
  before: firehose(STREAM_A),
  beforeRead: firehose(STREAM_A),
  after: firehose(STREAM_B),
  afterRead: firehose(STREAM_A),
};

describe('an update AWS never applied is unsettled, and drift reports it (#8610)', () => {
  it('the #8603 shape: a Firehose source stream recorded as B while AWS holds A', async () => {
    const { record, warns } = await deploy(DROPPED_SOURCE);
    expect(record.unsettledProperties).toEqual(['KinesisStreamSourceConfiguration']);
    // Not what AWS shows: accepting another property would keep it after the mark is gone (#9094).
    expect(record.observedProperties).toEqual(firehose(STREAM_B));
    expect(warns.join('\n')).toContain(
      'the update reported success, but the read right after it still shows the previous KinesisStreamSourceConfiguration'
    );
    const path = 'KinesisStreamSourceConfiguration.KinesisStreamARN';
    expect(await driftOf(record, firehose(STREAM_A))).toEqual([
      expect.objectContaining({ path, stateValue: STREAM_B, awsValue: STREAM_A }),
    ]);
  });

  it('a Cloud Map DnsConfig.RoutingPolicy change Cloud Map keeps (CloudFormation parity)', async () => {
    const { record } = await deploy({
      type: CLOUD_MAP,
      before: service('MULTIVALUE'),
      beforeRead: service('MULTIVALUE'),
      after: service('WEIGHTED'),
      afterRead: service('MULTIVALUE'),
    });
    expect(record.unsettledProperties).toEqual(['DnsConfig']);
    expect((await driftOf(record, service('MULTIVALUE'))).map((c) => c.path)).toEqual(['DnsConfig.RoutingPolicy']);
    // Once AWS takes the record's value, the update has applied: no drift.
    expect(await driftOf(record, service('WEIGHTED'))).toEqual([]);
    // Another value, or a member the record does not hold, stays reported.
    const { DnsConfig } = service('WEIGHTED');
    expect(
      (await driftOf(record, { ...service('WEIGHTED'), DnsConfig: { ...DnsConfig, Extra: 'x' } })).map(
        (c) => c.path
      )
    ).toEqual(['DnsConfig.Extra']);
    expect((await driftOf(record, service('OTHER'))).map((c) => c.path)).toEqual(['DnsConfig.RoutingPolicy']);
  });

  it('names no tag of a type whose read never shows one (#8876)', async () => {
    const attachment = (Tags: unknown[]) => ({ Name: 'n', Tags });
    const add = {
      before: attachment([]),
      beforeRead: attachment([]),
      after: attachment([{ Key: 'a', Value: '1' }]),
      afterRead: attachment([]),
      provisionedBy: 'cc-api' as const,
    };
    const own = await deploy({ ...add, type: 'AWS::GlobalAccelerator::CrossAccountAttachment' });
    expect(own.record.unsettledProperties).toBeUndefined();
    const other = await deploy({ ...add, type: 'AWS::MSK::Replicator' });
    expect(other.record.unsettledProperties).toEqual(['Tags']);
  });

  it('an applied update names nothing', async () => {
    const { record, warns } = await deploy({ ...DROPPED_SOURCE, afterRead: firehose(STREAM_B) });
    expect(record.unsettledProperties).toBeUndefined();
    expect(warns).toEqual([]);
  });

  it('a removed key names nothing (CloudFormation keeps several removed values)', async () => {
    const { KinesisStreamSourceConfiguration: _gone, ...after } = firehose(STREAM_B);
    const { record } = await deploy({ ...DROPPED_SOURCE, after });
    expect(record.unsettledProperties).toBeUndefined();
  });

  it('an ADDED number is named when the read still shows the previous baseline (TLA DR-add); applied or no baseline value is not', async () => {
    const SQS = 'AWS::SQS::Queue';
    const queue = { QueueName: 'q' };
    const add: Update = {
      type: SQS,
      before: queue,
      beforeRead: { ...queue, VisibilityTimeout: 30 },
      after: { ...queue, VisibilityTimeout: 60 },
      afterRead: { ...queue, VisibilityTimeout: 30 },
    };
    expect((await deploy(add)).record.unsettledProperties).toEqual(['VisibilityTimeout']);
    // CloudFormation's text form of the same number.
    expect(
      (await deploy({ ...add, after: { ...queue, VisibilityTimeout: '60' } })).record.unsettledProperties
    ).toEqual(['VisibilityTimeout']);
    const applied = await deploy({ ...add, afterRead: { ...queue, VisibilityTimeout: 60 } });
    expect(applied.record.unsettledProperties).toBeUndefined();
    const unknown = await deploy({ ...add, beforeRead: queue });
    expect(unknown.record.unsettledProperties).toBeUndefined();
  });

  it('an ADDED string or object is never named: RDS EngineVersion 8.0 over a held 8.0.35, a Firehose source', async () => {
    const RDS = 'AWS::RDS::DBInstance';
    const db = { DBInstanceIdentifier: 'db', Engine: 'mysql' };
    const engine = await deploy({
      type: RDS,
      before: db,
      beforeRead: { ...db, EngineVersion: '8.0.35' },
      after: { ...db, EngineVersion: '8.0' },
      afterRead: { ...db, EngineVersion: '8.0.35' },
    });
    expect(engine.record.unsettledProperties).toBeUndefined();
    expect(engine.warns).toEqual([]);
    const { KinesisStreamSourceConfiguration: _absent, ...before } = firehose(STREAM_A);
    expect((await deploy({ ...DROPPED_SOURCE, before })).record.unsettledProperties).toBeUndefined();
  });

  it('a create or replacement capture (no in-place mark) names nothing', async () => {
    const { record } = await deploy({ ...DROPPED_SOURCE, inPlace: false });
    expect(record.unsettledProperties).toBeUndefined();
  });

  it('a previous value the previous read did not hold (a spelling AWS normalizes) names nothing', async () => {
    const { record } = await deploy({
      ...DROPPED_SOURCE,
      // The record spelled the role by name; AWS reads back the ARN.
      before: { ...firehose(STREAM_A), KinesisStreamSourceConfiguration: { KinesisStreamARN: STREAM_A, RoleARN: 'firehose-source' } },
    });
    expect(record.unsettledProperties).toBeUndefined();
  });

  it('a read that moved away from the previous baseline names nothing', async () => {
    const { record } = await deploy({
      ...DROPPED_SOURCE,
      afterRead: firehose('arn:aws:kinesis:us-east-1:123456789012:stream/c'),
    });
    expect(record.unsettledProperties).toBeUndefined();
  });

  it('a dynamic reference or a mask on any side is never compared', async () => {
    for (const after of [
      { ...firehose(STREAM_B), KinesisStreamSourceConfiguration: source('{{resolve:ssm:/x}}') },
      { ...firehose(STREAM_B), KinesisStreamSourceConfiguration: source('***') },
    ]) {
      const { record } = await deploy({ ...DROPPED_SOURCE, after });
      expect(record.unsettledProperties).toBeUndefined();
    }
  });

  it('an earlier unsettled name the update kept stays beside the new one', async () => {
    const { record } = await deploy({ ...DROPPED_SOURCE, extra: { unsettledProperties: ['Tags'] } });
    expect(record.unsettledProperties).toEqual(['KinesisStreamSourceConfiguration', 'Tags']);
  });

  it('a provider hook that throws names nothing', async () => {
    const throwing = {
      ...providerOf(FIREHOSE),
      getDriftUnknownPaths: () => {
        throw new Error('boom');
      },
    } as unknown as ResourceProvider;
    const base = { physicalId: 'p-1', resourceType: FIREHOSE, attributes: {}, dependencies: [] };
    expect(
      await unappliedSentKeys({
        provider: throwing,
        prior: { ...base, properties: DROPPED_SOURCE.before, observedProperties: DROPPED_SOURCE.beforeRead },
        record: { ...base, properties: DROPPED_SOURCE.after },
        readback: DROPPED_SOURCE.afterRead,
      })
    ).toEqual([]);
  });
});

describe('drift compares an unsettled key against the record (#8610)', () => {
  const base = {
    physicalId: 'p-1',
    resourceType: FIREHOSE,
    attributes: {},
    dependencies: [],
    properties: firehose(STREAM_B),
    observedProperties: firehose(STREAM_A),
  } as ResourceState;

  it('only for a key the record names unsettled', async () => {
    expect(await driftOf(base, firehose(STREAM_A))).toEqual([]);
  });

  it('never twice: a change the observed comparison found under the key stands alone', async () => {
    const record = { ...base, unsettledProperties: ['KinesisStreamSourceConfiguration'] };
    const c = 'arn:aws:kinesis:us-east-1:123456789012:stream/c';
    expect((await driftOf(record, firehose(c))).map((x) => x.path)).toEqual([
      'KinesisStreamSourceConfiguration.KinesisStreamARN',
    ]);
  });

  it('not for a record without an observed baseline (drift compares properties already)', async () => {
    const { observedProperties: _none, ...rest } = base;
    const record = { ...rest, unsettledProperties: ['KinesisStreamSourceConfiguration'] } as ResourceState;
    expect(
      await withUnsettledRecordChanges({
        resource: record,
        provider: providerOf(FIREHOSE),
        aws: firehose(STREAM_A),
        changes: [],
      })
    ).toEqual([]);
  });

  it('not for a key the read does not return', async () => {
    const record = { ...base, unsettledProperties: ['KinesisStreamSourceConfiguration'] };
    const { KinesisStreamSourceConfiguration: _gone, ...aws } = firehose(STREAM_A);
    expect(
      await withUnsettledRecordChanges({ resource: record, provider: providerOf(FIREHOSE), aws, changes: [] })
    ).toEqual([]);
  });
});

describe('fix round: transition, --no-wait, Cloud Control, guards (#8610)', () => {
  // Honours the contract (types/resource/provider.ts): a `desiredProperties`
  // argument asks for the post-update proof, where a status-reading provider
  // (DocDB, Neptune) answers none.
  const withHook = (moving: (names: ReadonlySet<string>) => ReadonlySet<string> | Promise<never>) =>
    (provider: ResourceProvider): ResourceProvider =>
      Object.assign(Object.create(provider) as ResourceProvider, {
        unsettledInTransition: async (
          _p: string,
          _l: string,
          _t: string,
          names: ReadonlySet<string>,
          _recorded?: Record<string, unknown>,
          desired?: Record<string, unknown>
        ) => (desired !== undefined ? new Set<string>() : moving(names)),
      });

  it('the real DocDB provider: an instance class pending modification is not marked; an applied-and-ignored one is', async () => {
    const DOCDB = 'AWS::DocDB::DBInstance';
    const instance = (cls: string) => ({ DBClusterIdentifier: 'cluster-1', DBInstanceClass: cls });
    const update: Update = {
      type: DOCDB,
      before: instance('db.r5.large'),
      beforeRead: instance('db.r5.large'),
      after: instance('db.r5.xlarge'),
      afterRead: instance('db.r5.large'),
    };
    // Only the SDK describe is stubbed: the provider's own verdict reads it.
    const describing = (response: Record<string, unknown>) => (provider: ResourceProvider) =>
      Object.assign(Object.create(provider) as ResourceProvider, {
        describeDBInstance: async () => response,
      });
    const pending = await deploy({
      ...update,
      wrap: describing({ DBInstanceStatus: 'modifying', PendingModifiedValues: { DBInstanceClass: 'db.r5.xlarge' } }),
    });
    expect(pending.record.unsettledProperties).toBeUndefined();
    const pendingOnly = await deploy({
      ...update,
      wrap: describing({ DBInstanceStatus: 'available', PendingModifiedValues: { DBInstanceClass: 'db.r5.xlarge' } }),
    });
    expect(pendingOnly.record.unsettledProperties).toBeUndefined();
    const settled = await deploy({
      ...update,
      wrap: describing({ DBInstanceStatus: 'available', PendingModifiedValues: {} }),
    });
    expect(settled.record.unsettledProperties).toEqual(['DBInstanceClass']);
  });

  it('a key the provider reports still changing (an async apply) is not marked', async () => {
    const { record, warns } = await deploy({ ...DROPPED_SOURCE, wrap: withHook((names) => names) });
    expect(record.unsettledProperties).toBeUndefined();
    expect(warns).toEqual([]);
    expect(await driftOf(record, firehose(STREAM_B))).toEqual([]);
  });

  it('a key the provider reports settled is marked; a throwing hook marks nothing', async () => {
    expect((await deploy({ ...DROPPED_SOURCE, wrap: withHook(() => new Set()) })).record.unsettledProperties).toEqual([
      'KinesisStreamSourceConfiguration',
    ]);
    const thrown = await deploy({
      ...DROPPED_SOURCE,
      wrap: withHook(() => Promise.reject(new Error('AccessDenied'))),
    });
    expect(thrown.record.unsettledProperties).toBeUndefined();
  });

  it('a --no-wait deploy (CDKD_NO_WAIT) marks nothing, and its baseline holds the sent value', async () => {
    const before = process.env['CDKD_NO_WAIT'];
    process.env['CDKD_NO_WAIT'] = 'true';
    try {
      const { record, warns } = await deploy(DROPPED_SOURCE);
      expect(record.unsettledProperties).toBeUndefined();
      expect(warns).toEqual([]);
      expect(record.observedProperties).toEqual(firehose(STREAM_B));
      expect(await driftOf(record, firehose(STREAM_B))).toEqual([]);
      expect(await driftOf(record, firehose(STREAM_A))).not.toEqual([]);
    } finally {
      if (before === undefined) delete process.env['CDKD_NO_WAIT'];
      else process.env['CDKD_NO_WAIT'] = before;
    }
  });

  it('the warning names --accept as the way out of a value AWS never applies', async () => {
    const { warns } = await deploy(DROPPED_SOURCE);
    expect(warns.join('\n')).toContain("run 'cdkd drift --accept'");
  });

  it('a Cloud Control record the #8098 detector already marked: one mark, no second warning', async () => {
    const NI = 'AWS::EC2::NetworkInterface';
    const ips = (second: string) => ({
      SubnetId: 'subnet-1',
      PrivateIpAddresses: [
        { PrivateIpAddress: '10.0.0.4', Primary: true },
        { PrivateIpAddress: second, Primary: false },
      ],
    });
    // #7099 / #8098: the update kept the previous value in the record and marked it.
    const { record, warns } = await deploy({
      type: NI,
      provisionedBy: 'cc-api',
      before: ips('10.0.0.5'),
      beforeRead: ips('10.0.0.5'),
      after: ips('10.0.0.5'),
      afterRead: ips('10.0.0.5'),
      extra: { unsettledProperties: ['PrivateIpAddresses'] },
    });
    expect(record.unsettledProperties).toEqual(['PrivateIpAddresses']);
    expect(warns).toEqual([]);
    // A Cloud Control record whose update DID record the new value is marked once.
    const missed = await deploy({
      type: NI,
      provisionedBy: 'cc-api',
      before: ips('10.0.0.5'),
      beforeRead: ips('10.0.0.5'),
      after: ips('10.0.0.6'),
      afterRead: ips('10.0.0.5'),
    });
    expect(missed.record.unsettledProperties).toEqual(['PrivateIpAddresses']);
    expect(missed.warns).toHaveLength(1);
  });

  const marked = {
    physicalId: 'p-1',
    resourceType: FIREHOSE,
    attributes: {},
    dependencies: [],
    properties: firehose(STREAM_B),
    observedProperties: firehose(STREAM_A),
    unsettledProperties: ['KinesisStreamSourceConfiguration'],
  } as ResourceState;
  const arm = (resource: ResourceState, changes: PropertyDrift[] = [], provider = providerOf(FIREHOSE)) =>
    withUnsettledRecordChanges({ resource, provider, aws: firehose(STREAM_A), changes });

  it('drift arm: a recorded reference or mask is never compared', async () => {
    for (const value of [source('{{resolve:ssm:/stream}}'), source('***')]) {
      const resource = { ...marked, properties: { ...firehose(STREAM_B), KinesisStreamSourceConfiguration: value } };
      expect(await arm(resource)).toEqual([]);
    }
  });

  it('drift arm: a change under the key at a list index covers it; a longer key name does not', async () => {
    const indexed = [{ path: 'KinesisStreamSourceConfiguration[0]', stateValue: 1, awsValue: 2 }];
    expect(await arm(marked, indexed)).toEqual(indexed);
    const other = [{ path: 'KinesisStreamSourceConfigurationX', stateValue: 1, awsValue: 2 }];
    expect((await arm(marked, other)).map((c) => c.path)).toEqual([
      'KinesisStreamSourceConfigurationX',
      'KinesisStreamSourceConfiguration',
    ]);
  });

  it('drift arm: a provider hook that throws adds nothing', async () => {
    const throwing = Object.assign(Object.create(providerOf(FIREHOSE)) as ResourceProvider, {
      getDriftUnknownPaths: () => {
        throw new Error('boom');
      },
    });
    const given = [{ path: 'DeliveryStreamName', stateValue: 'a', awsValue: 'b' }];
    expect(await arm(marked, given, throwing)).toEqual(given);
  });

  it('security: an off-template echo the baseline masked keeps its own change; no whole-key change carries the plaintext', async () => {
    const SECRET = 'plaintext-echo-value';
    const resource = {
      ...marked,
      observedProperties: {
        ...firehose(STREAM_A),
        KinesisStreamSourceConfiguration: { ...source(STREAM_A), Echo: '***' },
      },
      observedMaskedLeaves: [['KinesisStreamSourceConfiguration', 'Echo']],
    } as ResourceState;
    const aws = { ...firehose(STREAM_A), KinesisStreamSourceConfiguration: { ...source(STREAM_A), Echo: SECRET } };
    const observed = [{ path: 'KinesisStreamSourceConfiguration.Echo', stateValue: '***', awsValue: SECRET }];
    const out = await withUnsettledRecordChanges({ resource, provider: providerOf(FIREHOSE), aws, changes: observed });
    expect(out).toEqual(observed);
    expect(out.filter((c) => c.path === 'KinesisStreamSourceConfiguration')).toEqual([]);
  });

  it('revert: a hook that throws refuses every comparable marked key (refusing more is the safe side)', async () => {
    const throwing = Object.assign(Object.create(providerOf(FIREHOSE)) as ResourceProvider, {
      getDriftUnknownPaths: () => {
        throw new Error('boom');
      },
    });
    const record = {
      ...marked,
      // DeliveryStreamName is held by the baseline; a working comparator would not refuse it.
      unsettledProperties: ['DeliveryStreamName', 'KinesisStreamSourceConfiguration'],
    } as ResourceState;
    expect(await unappliedMarkKeys(record, providerOf(FIREHOSE))).toEqual([
      'KinesisStreamSourceConfiguration',
    ]);
    expect(await unappliedMarkKeys(record, throwing)).toEqual([
      'DeliveryStreamName',
      'KinesisStreamSourceConfiguration',
    ]);
  });
});
