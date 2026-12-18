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
import type { ResourceProvider } from '../../../src/types/resource.js';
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
}

/** Drain an in-place update's own-write capture; returns the saved record and warnings. */
async function deploy(u: Update): Promise<{ record: ResourceState; warns: string[] }> {
  const warns: string[] = [];
  const capture = new ObservedCapture({
    logger: { debug: () => {}, warn: (m: string) => void warns.push(m) },
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: realAws,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
  });
  const base = { physicalId: 'p-1', resourceType: u.type, provisionedBy: 'sdk' as const };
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
    // The baseline stays the truth about AWS.
    expect(record.observedProperties).toEqual(firehose(STREAM_A));
    expect(warns.join('\n')).toContain(
      'the update reported success, but the read right after it still shows the previous KinesisStreamSourceConfiguration'
    );
    const changes = await driftOf(record, firehose(STREAM_A));
    expect(changes).toEqual([
      {
        path: 'KinesisStreamSourceConfiguration',
        stateValue: source(STREAM_B),
        awsValue: source(STREAM_A),
      },
    ]);
    // Without the drift arm, the observed comparison alone saw nothing: the defect.
    expect(
      await computeDriftChanges({
        resource: record,
        logicalId: 'R',
        provider: providerOf(FIREHOSE),
        comparisonBaseline: record.observedProperties!,
        aws: firehose(STREAM_A),
        resolvePrincipalUniqueId: async () => undefined,
      })
    ).toEqual([]);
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
    expect((await driftOf(record, service('MULTIVALUE'))).map((c) => c.path)).toEqual(['DnsConfig']);
    // Once AWS takes the record's value, drift reports the move from the
    // baseline, as for any key (--accept or the next deploy refreshes it).
    expect((await driftOf(record, service('WEIGHTED'))).map((c) => c.path)).toEqual([
      'DnsConfig.RoutingPolicy',
    ]);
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

  it('a key the previous record did not declare names nothing (no read proves its spelling)', async () => {
    const { KinesisStreamSourceConfiguration: _absent, ...before } = firehose(STREAM_A);
    const { record } = await deploy({ ...DROPPED_SOURCE, before });
    expect(record.unsettledProperties).toBeUndefined();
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
