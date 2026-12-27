import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  FEATURE_GROUP_ACTIONS,
  FEATURE_GROUP_TYPE,
  SECOND_CALL_BOUND_MS,
} from '../../../src/provisioning/cloud-control/feature-group-second-call.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';

const { cc, cfn } = vi.hoisted(() => ({ cc: vi.fn(), cfn: vi.fn() }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cc, config: { region: () => Promise.resolve('eu-west-1') } },
    cloudFormation: { send: cfn },
  }),
}));

type Bag = Record<string, unknown>;
type Command = { constructor: { name: string }; input: Bag };
type Context = NonNullable<Parameters<CloudControlProvider['update']>[5]>;
const REFUSED =
  'Invalid request provided: Validation Error: You can’t specify more than one action when you ' +
  'update a FeatureGroup. Specify one action and try your request again.';
const feature = (FeatureName: string, FeatureType = 'String') => ({ FeatureName, FeatureType });
const days = (Value: number) => ({ Unit: 'Days', Value });
const provisioned = (ProvisionedReadCapacityUnits: number) => ({
  ThroughputMode: 'Provisioned',
  ProvisionedReadCapacityUnits,
  ProvisionedWriteCapacityUnits: 1,
});
const group = (features: string[], ttl?: number, extra: Bag = {}): Bag => ({
  FeatureGroupName: 'g',
  FeatureDefinitions: ['id', 'ts', ...features].map((name) => feature(name)),
  OnlineStoreConfig: { EnableOnlineStore: true, ...(ttl && { TtlDuration: days(ttl) }) },
  ...extra,
});

/** What GetResource shows, and what it shows once SageMaker has finished. */
let model: Bag;
let pending: { model: Bag; reads: number } | undefined;
/** Reads that still show the old group after an accepted change. */
let lag: number;
/** Whether the group ever had a TTL. */
let hadTtl: boolean;
let failure: string | undefined;
let code: string;
/** How long each read takes. */
let readMs: number;
let slept: number;
let sends: number;
let last: Bag;
let provider: CloudControlProvider;

const actionsOf = (next: Bag): string[] =>
  [...FEATURE_GROUP_ACTIONS.keys()].filter(
    (name) => JSON.stringify(next[name]) !== JSON.stringify(model[name])
  );

/** The handler as measured: one action is made, then refused when it is sent again with a TTL. */
function handle(ops: ReadonlyArray<{ op: string; path: string; value?: unknown }>): string {
  const next = structuredClone(model);
  for (const { op, path, value } of ops) {
    const [name, member] = path.slice(1).split('/') as [string, string | undefined];
    if (name === 'FeatureDefinitions') {
      // A feature is never removed.
      const held = next[name] as Bag[];
      const add = member === undefined ? (value as Bag[]) : op === 'remove' ? [] : [value as Bag];
      held.push(...add.filter((f) => !held.some((h) => h['FeatureName'] === f['FeatureName'])));
      continue;
    }
    const target = member === undefined ? next : (next[name] as Bag);
    const at = member ?? name;
    if (op !== 'remove') target[at] = value;
    else if (at === 'ThroughputConfig') target[at] = { ThroughputMode: 'OnDemand' };
    else delete target[at];
  }
  const actions = actionsOf(next);
  if (actions.length > 1) return 'FAILED';
  pending = { model: next, reads: lag };
  return hadTtl && actions[0] !== undefined && actions[0] !== 'OnlineStoreConfig'
    ? 'FAILED'
    : 'SUCCESS';
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  clearCreateOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearWriteOnlyPropertiesCache();
  [pending, lag, hadTtl, failure, slept, sends] = [undefined, 0, true, undefined, 0, 0];
  [code, readMs] = ['InvalidRequest', 0];
  cfn.mockRejectedValue(new Error('no DescribeType here'));
  cc.mockImplementation(({ constructor, input }: Command) => {
    if (constructor.name === 'GetResourceCommand') {
      vi.setSystemTime(Date.now() + readMs);
      if (pending !== undefined && pending.reads-- <= 0) [model, pending] = [pending.model, undefined];
      return Promise.resolve({ ResourceDescription: { Identifier: 'g', Properties: JSON.stringify(model) } });
    }
    if (constructor.name === 'UpdateResourceCommand') {
      sends += 1;
      const status = handle(JSON.parse(input['PatchDocument'] as string) as never);
      const failed = failure !== undefined || status === 'FAILED';
      last = {
        OperationStatus: failed ? 'FAILED' : 'SUCCESS',
        TypeName: FEATURE_GROUP_TYPE,
        Identifier: 'g',
        ...(failed && { ErrorCode: code, StatusMessage: failure ?? REFUSED }),
      };
      return Promise.resolve({ ProgressEvent: { RequestToken: 't' } });
    }
    return Promise.resolve({ ProgressEvent: last });
  });
  provider = new CloudControlProvider();
  provider.sleep = (ms) => {
    slept += ms;
    vi.setSystemTime(Date.now() + ms);
    return Promise.resolve();
  };
});

afterEach(() => vi.useRealTimers());

const update = (previous: Bag, desired: Bag, context?: Context) =>
  provider.update('G', 'g', FEATURE_GROUP_TYPE, desired, previous, context);
const start = (live: Bag) => {
  model = structuredClone({ ThroughputConfig: { ThroughputMode: 'OnDemand' }, ...live });
};
const names = () => (model['FeatureDefinitions'] as Bag[]).map((f) => f['FeatureName']);
const marking = () => {
  const marked: string[] = [];
  const context = { markUnsettled: (key: string) => marked.push(key) } as unknown as Context;
  return { marked, context };
};

describe('a feature group update Cloud Control reports as failed after SageMaker made it (#8945)', () => {
  // Class closure: a new updatable member must be measured and added.
  it('covers every member an update can change', () => {
    const fixed = [CREATE_ONLY_PATHS_SNAPSHOT, READ_ONLY_PATHS_SNAPSHOT]
      .flatMap((snapshot) => snapshot.get(FEATURE_GROUP_TYPE) ?? [])
      .filter((path) => path.length === 1)
      .map(([name]) => name!);
    const updatable = TOP_LEVEL_PROPERTIES.get(FEATURE_GROUP_TYPE)!.filter(
      (name) => !fixed.includes(name)
    );
    expect(updatable.length).toBeGreaterThan(0);
    expect([...FEATURE_GROUP_ACTIONS.keys()].sort()).toEqual([...updatable].sort());
  });

  it.each<[string, Bag, Bag]>([
    ['a feature', group([], 1), group(['a'], 1)],
    ['two features', group([], 1), group(['a', 'b'], 1)],
    ['a feature, once the TTL is removed', group([]), group(['a'])],
    ['throughput', group([], 1), group([], 1, { ThroughputConfig: provisioned(1) })],
    [
      'other throughput',
      group([], 1, { ThroughputConfig: provisioned(1) }),
      group([], 1, { ThroughputConfig: provisioned(2) }),
    ],
    ['removed throughput', group([], 1, { ThroughputConfig: provisioned(1) }), group([], 1)],
  ])('%s: succeeds once AWS shows it, with nothing unsettled', async (_what, previous, desired) => {
    start(previous);
    lag = 3;
    const { marked, context } = marking();
    const result = await update(previous, desired, context);
    expect(result).toMatchObject({ physicalId: 'g', wasReplaced: false });
    expect(result.leftUnsettled).toBeUndefined();
    // No schema here, so the record masks what was sent; its length still tells the read used.
    expect(result.attributes?.['FeatureDefinitions']).toHaveLength(
      (desired['FeatureDefinitions'] as unknown[]).length
    );
    expect(marked).toEqual([]);
    expect(sends).toBe(1);
  });

  it('accepts a feature AWS still holds after the template dropped it', async () => {
    start(group(['old'], 1));
    await update(group([], 1), group(['a'], 1));
    expect(names()).toEqual(['id', 'ts', 'old', 'a']);
  });

  it('fails at once when two actions were sent, and marks both', async () => {
    start(group([], 1));
    const { marked, context } = marking();
    await expect(update(group([], 1), group(['a'], 2), context)).rejects.toThrow(/more than one action/);
    expect(names()).toEqual(['id', 'ts']);
    expect(marked.sort()).toEqual(['FeatureDefinitions', 'OnlineStoreConfig']);
    expect(slept).toBeLessThan(5_000);
  });

  it('counts a member sent again with the value AWS holds as no second action', async () => {
    start(group([], 1));
    const context = { unsettledProperties: new Set(['ThroughputConfig']) } as unknown as Context;
    const onDemand = { ThroughputConfig: { ThroughputMode: 'OnDemand' } };
    await update(group([], 1, onDemand), group(['a'], 1, onDemand), context);
    expect(names()).toEqual(['id', 'ts', 'a']);
  });

  it('fails when AWS never shows the change', async () => {
    start(group([], 1));
    lag = Number.POSITIVE_INFINITY;
    const { marked, context } = marking();
    await expect(update(group([], 1), group(['a'], 1), context)).rejects.toThrow(/more than one action/);
    expect(marked).toEqual(['FeatureDefinitions']);
    expect(slept).toBeGreaterThanOrEqual(SECOND_CALL_BOUND_MS);
    expect(slept).toBeLessThan(SECOND_CALL_BOUND_MS + 10_000);
  });

  it('fails, still unsettled, when AWS shows only some of the sent features', async () => {
    start(group(['a'], 1));
    failure = REFUSED;
    lag = Number.POSITIVE_INFINITY;
    const { marked, context } = marking();
    await expect(update(group([], 1), group(['a', 'b'], 1), context)).rejects.toThrow(
      /more than one action/
    );
    expect(marked).toEqual(['FeatureDefinitions']);
  });

  it('fails when AWS holds the feature with another type', async () => {
    const live = group([], 1);
    (live['FeatureDefinitions'] as Bag[]).push(feature('a', 'Integral'));
    start(live);
    failure = REFUSED;
    await expect(update(group([], 1), group(['a'], 1))).rejects.toThrow(/more than one action/);
  });

  it('fails when AWS does not show a sent capacity', async () => {
    start(group([], 1, { ThroughputConfig: { ThroughputMode: 'Provisioned' } }));
    failure = REFUSED;
    lag = Number.POSITIVE_INFINITY;
    const desired = group([], 1, { ThroughputConfig: provisioned(2) });
    await expect(update(group([], 1), desired)).rejects.toThrow(/more than one action/);
  });

  it('counts the time the reads take', async () => {
    start(group([], 1));
    [lag, readMs] = [Number.POSITIVE_INFINITY, 26_000];
    await expect(update(group([], 1), group(['a'], 1))).rejects.toThrow(/more than one action/);
    // Reads end at 26 s and 57 s; another would start after the minute.
    expect(slept).toBe(5_000);
  });

  it('confirms an unsettled feature list beside a feature the template dropped', async () => {
    start(group(['old'], 1));
    const context = { unsettledProperties: new Set(['FeatureDefinitions']) } as unknown as Context;
    const result = await update(group(['old'], 1), group(['a'], 1), context);
    expect(result.leftUnsettled).toBeUndefined();
    expect(sends).toBe(1);
  });

  it('keeps an unsettled added feature a rollback cannot remove', async () => {
    start(group(['old'], 1));
    const context = {
      replayingState: true,
      unsettledProperties: new Set(['FeatureDefinitions']),
    } as unknown as Context;
    await expect(update(group(['old'], 1), group([], 1), context)).rejects.toThrow(/did not hold/);
  });

  it('reports the same words under another error code as they are', async () => {
    start(group([], 1));
    code = 'GeneralServiceException';
    await expect(update(group([], 1), group(['a'], 1))).rejects.toThrow(/more than one action/);
    expect(slept).toBeLessThan(5_000);
  });

  it('reports any other failure as it is, even when AWS shows the change', async () => {
    start(group([], 1));
    failure = 'Access denied';
    await expect(update(group([], 1), group(['a'], 1))).rejects.toThrow(/Access denied/);
    expect(slept).toBeLessThan(5_000);
  });

  it('reads the group no more often than after an update that succeeds', async () => {
    const reads = () =>
      cc.mock.calls.filter(([c]) => (c as Command).constructor.name === 'GetResourceCommand').length;
    const readsOf = async (ttl: boolean) => {
      hadTtl = ttl;
      start(group([]));
      const before = reads();
      await update(group([]), group(['a']));
      return reads() - before;
    };
    await readsOf(false);
    const plain = await readsOf(false);
    expect(await readsOf(true)).toBe(plain);
  });
});
