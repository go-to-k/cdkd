/**
 * go-to-k/cdkd#9108: the capture after an in-place update names each changed or added key whose
 * read right after the write did not show the sent value (`sentUnshownKeys`), so `drift --revert`
 * refuses undoing the deploy if AWS applies it late. Zero extra AWS calls; the next capture
 * re-evaluates the list; a comparison that cannot run names every changed key.
 */
import { describe, it, expect } from 'vite-plus/test';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import {
  changedComparableKeys,
  markUnappliedSentKeys,
} from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { SERVICE_TAG_TYPES } from '../../../src/provisioning/cloud-control/service-tag-types.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';

const { realAws } = loadProviderRegistries();

const FIREHOSE = 'AWS::KinesisFirehose::DeliveryStream';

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

const KIND = 'DeliveryStreamType';
const ENC = 'DeliveryStreamEncryptionConfigurationInput';
const before = { DeliveryStreamName: 'stream', [KIND]: 'DirectPut' };
const after = { DeliveryStreamName: 'stream', [KIND]: 'KinesisStreamAsSource' };

describe('sentUnshownKeys at the capture after an in-place update (go-to-k/cdkd#9108)', () => {
  it('names nothing when the read shows the sent value', async () => {
    const { record } = await deploy({ type: FIREHOSE, before, beforeRead: before, after, afterRead: after });
    expect(record.sentUnshownKeys).toBeUndefined();
  });

  it('names a changed key the read shows in a spelling the comparator does not fold', async () => {
    const { record } = await deploy({
      type: FIREHOSE,
      before,
      beforeRead: before,
      after,
      afterRead: { ...after, [KIND]: 'kinesis-stream-as-source' },
    });
    expect(record.sentUnshownKeys).toEqual([KIND]);
    expect(record.unsettledProperties).toBeUndefined();
  });

  it('marks a key the read proves still holds the replaced value unsettled instead', async () => {
    const { record } = await deploy({ type: FIREHOSE, before, beforeRead: before, after, afterRead: before });
    expect(record.unsettledProperties).toEqual([KIND]);
    expect(record.sentUnshownKeys).toBeUndefined();
  });

  it('names an added string the read lacks, and an added block the read shows otherwise', async () => {
    const added = { ...before, [ENC]: { KeyType: 'AWS_OWNED_CMK' }, Note: 'n' };
    const { record } = await deploy({
      type: FIREHOSE,
      before,
      beforeRead: before,
      after: added,
      afterRead: { ...before, [ENC]: { KeyType: 'CUSTOMER_MANAGED_CMK' } },
    });
    expect(record.sentUnshownKeys).toEqual([ENC, 'Note']);
  });

  it('never names a key whose sent value is a secret reference', async () => {
    const { record } = await deploy({
      type: FIREHOSE,
      before,
      beforeRead: before,
      after: { ...before, [KIND]: '{{resolve:ssm:/kind}}' },
      afterRead: { ...before, [KIND]: 'KinesisStreamAsSource' },
    });
    expect(record.sentUnshownKeys).toBeUndefined();
  });

  it('clears a key the write left unchanged, whatever the read shows', async () => {
    const { record } = await deploy({
      type: FIREHOSE,
      before: after,
      beforeRead: { ...after, [KIND]: 'kinesis-stream-as-source' },
      after: { ...after, DeliveryStreamName: 'stream' },
      afterRead: { ...after, [KIND]: 'kinesis-stream-as-source' },
      extra: { sentUnshownKeys: [KIND] },
    });
    expect(record.sentUnshownKeys).toBeUndefined();
  });

  it('clears the list after a write that is no in-place update', async () => {
    const { record } = await deploy({
      type: FIREHOSE,
      before,
      beforeRead: before,
      after,
      afterRead: { ...after, [KIND]: 'kinesis-stream-as-source' },
      inPlace: false,
      extra: { sentUnshownKeys: [KIND] },
    });
    expect(record.sentUnshownKeys).toBeUndefined();
  });

  it('names every changed key when the comparison cannot run', async () => {
    const { record } = await deploy({
      type: FIREHOSE,
      before,
      beforeRead: before,
      after,
      afterRead: after,
      wrap: (provider) =>
        Object.create(provider, {
          getDriftUnknownPaths: {
            value: () => {
              throw new Error('unexpected shape');
            },
          },
        }) as ResourceProvider,
    });
    expect(record.sentUnshownKeys).toEqual([KIND]);
  });

  it('names every changed key when the read right after the write failed', async () => {
    const capture = new ObservedCapture({
      logger: { debug: () => {}, warn: () => {} },
      options: { captureObservedState: true, dryRun: false },
      resolver: {} as never,
      providerRegistry: realAws,
      printingSecretsFor: () => undefined,
      fingerprintNoEchoValues: () => undefined,
      provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
    });
    const base = { physicalId: 'p-1', resourceType: FIREHOSE, provisionedBy: 'sdk' as const };
    const previous: Record<string, ResourceState> = {
      R: { ...base, properties: before, observedProperties: before, attributes: {}, dependencies: [] },
    };
    const next: Record<string, ResourceState> = {
      R: { ...base, properties: after, attributes: {}, dependencies: [] },
    };
    const failing = {
      readCurrentState: async () => {
        throw new Error('read failed');
      },
    } as never;
    capture.kickOffObservedCapture(failing, 'R', 'p-1', FIREHOSE, after, { afterOwnWrite: true }, undefined, undefined, {
      sent: [],
      inPlace: true,
    });
    await capture.drainObservedCaptures(next, previous);
    expect(next['R']!.observedCaptureMissed).toBe(true);
    expect(next['R']!.sentUnshownKeys).toEqual([KIND]);
  });
});

describe('changedComparableKeys (go-to-k/cdkd#9108)', () => {
  const rec = (type: string, properties: Record<string, unknown>): ResourceState =>
    ({ physicalId: 'p', resourceType: type, properties, attributes: {}, dependencies: [] }) as ResourceState;
  const TAGS = [{ Key: 'k', Value: 'v' }];

  it('leaves out Tags on a type whose read never shows its own tags, and keeps them elsewhere', () => {
    const [listing] = [...SERVICE_TAG_TYPES].find(([, t]) => t.list !== undefined)!;
    expect(changedComparableKeys(rec(listing, {}), rec(listing, { Tags: TAGS }))).toEqual([]);
    expect(changedComparableKeys(rec(FIREHOSE, {}), rec(FIREHOSE, { Tags: TAGS }))).toEqual(['Tags']);
  });

  it('leaves out a key whose previous value was a secret reference or a mask', () => {
    for (const previous of ['{{resolve:ssm:/k}}', '***']) {
      expect(changedComparableKeys(rec(FIREHOSE, { [KIND]: previous }), rec(FIREHOSE, { [KIND]: 'x' }))).toEqual([]);
    }
    expect(changedComparableKeys(rec(FIREHOSE, { [KIND]: 'y' }), rec(FIREHOSE, { [KIND]: 'x' }))).toEqual([KIND]);
  });

  it('names every changed key when no provider routes the resource', async () => {
    const record = rec(FIREHOSE, after);
    await markUnappliedSentKeys({ warn: () => {} }, undefined, 'R', record, rec(FIREHOSE, before), after);
    expect(record.sentUnshownKeys).toEqual([KIND]);
  });
});

