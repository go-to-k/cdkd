/**
 * go-to-k/cdkd#8654: a `--migrate-from-cloudformation` record keeps the
 * properties CloudFormation last DEPLOYED (#6840), so the next deploy leaves
 * an out-of-band change alone, as CloudFormation does. Its drift baseline
 * takes the deployed value at each key AWS holds differently, so `cdkd drift`
 * reports a change made while CloudFormation managed the stack, as
 * CloudFormation's drift detection does.
 *
 * The class invariant (last block): whatever mode imports a rebuilt record, a
 * top-level key where AWS differs from the recorded `properties` is visible
 * to `cdkd diff` (the record holds AWS's value) or to `cdkd drift` (the
 * baseline holds the recorded value). Never to neither.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const createOnly = vi.hoisted(() => ({ paths: [] as string[][] }));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: vi.fn(async () => createOnly.paths),
}));

import {
  captureObservedForImportedResources,
  ObservedBaselineRefusals,
} from '../../../src/cli/commands/import.js';
import { baselineHoldingExpected } from '../../../src/deployment/expected-baseline.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const QUEUE = 'AWS::SQS::Queue';

function record(
  properties: Record<string, unknown>,
  extra: Partial<ResourceState> = {}
): ResourceState {
  return {
    physicalId: 'https://sqs.us-east-1.amazonaws.com/123456789012/q',
    resourceType: QUEUE,
    properties,
    attributes: {},
    dependencies: [],
    ...extra,
  };
}

function logger() {
  const info = vi.fn();
  const warn = vi.fn();
  const debug = vi.fn();
  return {
    info,
    warn,
    debug,
    text: () => [...info.mock.calls, ...warn.mock.calls].map((c) => String(c[0])).join('\n'),
  };
}

function providerFor(read: (logicalId: string) => unknown): Partial<ResourceProvider> {
  return {
    readCurrentState: async (_id: string, logicalId: string) => structuredClone(read(logicalId)),
    // A route reading these whenever set: a key its read lacks is a removal.
    getDriftReadbackKeys: () => [
      'VisibilityTimeout',
      'MessageRetentionPeriod',
      'DelaySeconds',
      'QueueName',
      'RedrivePolicy',
      'Cfg',
      'Tags',
    ],
  } as Partial<ResourceProvider>;
}

async function capture(args: {
  resources: Record<string, ResourceState>;
  read: (logicalId: string) => unknown;
  rebuilt?: string[];
  mode: 'reconcile-with-aws' | ReadonlySet<string>;
  provider?: Partial<ResourceProvider>;
}): Promise<{ state: StackState; log: ReturnType<typeof logger> }> {
  const state: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'App',
    region: 'us-east-1',
    resources: args.resources,
    outputs: {},
    lastModified: 0,
  };
  const provider = args.provider ?? providerFor(args.read);
  const registry = { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) };
  const log = logger();
  await captureObservedForImportedResources(
    state,
    registry as unknown as Parameters<typeof captureObservedForImportedResources>[1],
    log as unknown as Parameters<typeof captureObservedForImportedResources>[2],
    new ObservedBaselineRefusals(new Set()),
    new Set(args.rebuilt ?? Object.keys(args.resources)),
    args.mode
  );
  return { state, log };
}

/** What `cdkd drift` reports for the record against `live`, by path. */
async function driftPaths(resource: ResourceState, live: Record<string, unknown>): Promise<string[]> {
  const changes = await computeDriftChanges({
    resource,
    logicalId: 'X',
    provider: providerFor(() => live) as ResourceProvider,
    comparisonBaseline: resource.observedProperties ?? resource.properties ?? {},
    aws: live,
    resolvePrincipalUniqueId: async () => undefined,
  });
  return changes.map((c) => c.path).sort();
}

beforeEach(() => {
  createOnly.paths = [['QueueName'], ['FifoQueue']];
});

describe('a migrated record drifted under CloudFormation is reported by cdkd drift (#8654)', () => {
  it('keeps the deployed properties, seeds the deployed value into the baseline, and drift reports it', async () => {
    const live = { VisibilityTimeout: 61, MessageRetentionPeriod: 345600, DelaySeconds: 0 };
    const { state, log } = await capture({
      resources: { Queue: record({ VisibilityTimeout: 60, MessageRetentionPeriod: 345600 }) },
      read: () => live,
      mode: new Set(),
    });
    const queue = state.resources['Queue']!;
    // The deploy keeps leaving AWS's value alone (#6840 parity).
    expect(queue.properties).toEqual({ VisibilityTimeout: 60, MessageRetentionPeriod: 345600 });
    // Only the differing key carries the deployed value; the rest stays AWS's read.
    expect(queue.observedProperties).toEqual({
      VisibilityTimeout: 60,
      MessageRetentionPeriod: 345600,
      DelaySeconds: 0,
    });
    expect(await driftPaths(queue, live)).toEqual(['VisibilityTimeout']);
    expect(log.info).toHaveBeenCalledTimes(1);
    const line = String(log.info.mock.calls[0]![0]);
    expect(line).toContain('1 migrated resource(s) in App differ in AWS');
    expect(line).toContain('Queue (VisibilityTimeout)');
    // Keys only, never a value.
    expect(line).not.toContain('61');
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('a migrated record AWS holds as deployed: baseline unchanged, nothing reported', async () => {
    const live = { VisibilityTimeout: 60 };
    const { state, log } = await capture({
      resources: { Queue: record({ VisibilityTimeout: 60 }) },
      read: () => live,
      mode: new Set(),
    });
    expect(state.resources['Queue']!.observedProperties).toEqual(live);
    expect(await driftPaths(state.resources['Queue']!, live)).toEqual([]);
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('a declared key AWS no longer holds is seeded, so drift reports it', async () => {
    const live = { MessageRetentionPeriod: 345600 };
    const { state } = await capture({
      resources: { Queue: record({ VisibilityTimeout: 60, MessageRetentionPeriod: 345600 }) },
      read: () => live,
      mode: new Set(),
    });
    expect(state.resources['Queue']!.observedProperties).toEqual({
      VisibilityTimeout: 60,
      MessageRetentionPeriod: 345600,
    });
    expect(await driftPaths(state.resources['Queue']!, live)).toEqual(['VisibilityTimeout']);
  });

  it('a key whose recorded value would REPLACE on diff is still drift: seeded too', async () => {
    createOnly.paths = [['QueueName']];
    const live = { QueueName: 'other', VisibilityTimeout: 60 };
    const { state } = await capture({
      resources: { Queue: record({ QueueName: 'q', VisibilityTimeout: 60 }) },
      read: () => live,
      mode: new Set(),
    });
    expect(state.resources['Queue']!.properties).toEqual({ QueueName: 'q', VisibilityTimeout: 60 });
    expect(state.resources['Queue']!.observedProperties).toEqual({ QueueName: 'q', VisibilityTimeout: 60 });
  });

  it('a reference-bearing key keeps the redacted read, and no value reaches a log line', async () => {
    const live = { VisibilityTimeout: 60, RedrivePolicy: 'plain' };
    const { state, log } = await capture({
      resources: {
        Queue: record({
          VisibilityTimeout: 60,
          RedrivePolicy: '{{resolve:secretsmanager:s:SecretString:::}}',
        }),
      },
      read: () => live,
      mode: new Set(),
    });
    expect(state.resources['Queue']!.properties!['RedrivePolicy']).toBe(
      '{{resolve:secretsmanager:s:SecretString:::}}'
    );
    // The position-based redaction writes the reference over AWS's value;
    // the seeding never writes a secret position.
    expect(state.resources['Queue']!.observedProperties!['RedrivePolicy']).toBe(
      '{{resolve:secretsmanager:s:SecretString:::}}'
    );
    expect(log.info).not.toHaveBeenCalled();
    expect(log.text()).not.toContain('plain');
  });

  it("Tags: the deployed tags over AWS's, keeping a tag only AWS holds", async () => {
    const live = {
      Tags: [
        { Key: 'team', Value: 'oob' },
        { Key: 'other-tool', Value: 'x' },
      ],
    };
    const { state } = await capture({
      resources: { Queue: record({ Tags: [{ Key: 'team', Value: 'core' }] }) },
      read: () => live,
      mode: new Set(),
    });
    const tags = state.resources['Queue']!.observedProperties!['Tags'] as { Key: string; Value: string }[];
    expect([...tags].sort((a, b) => (a.Key < b.Key ? -1 : 1))).toEqual([
      { Key: 'other-tool', Value: 'x' },
      { Key: 'team', Value: 'core' },
    ]);
    expect(await driftPaths(state.resources['Queue']!, live)).not.toEqual([]);
  });

  it('a comparison that throws leaves the baseline as AWS read it', async () => {
    const live = { VisibilityTimeout: 61 };
    const provider = {
      ...providerFor(() => live),
      getDriftUnknownPaths: () => {
        throw new Error('boom');
      },
    } as Partial<ResourceProvider>;
    const { state, log } = await capture({
      resources: { Queue: record({ VisibilityTimeout: 60 }) },
      read: () => live,
      mode: new Set(),
      provider,
    });
    expect(state.resources['Queue']!.observedProperties).toEqual(live);
    expect(log.info).not.toHaveBeenCalled();
    // The row is named: drift will not report a difference there.
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(String(log.warn.mock.calls[0]![0])).toMatch(/Queue .* could not be compared with the template CloudFormation last deployed/);
  });

  it('a migration row in the reconcile set (kept the template) is reconciled, not seeded', async () => {
    const live = { VisibilityTimeout: 61 };
    const { state } = await capture({
      resources: { Queue: record({ VisibilityTimeout: 60 }) },
      read: () => live,
      mode: new Set(['Queue']),
    });
    expect(state.resources['Queue']!.properties).toEqual({ VisibilityTimeout: 61 });
    expect(state.resources['Queue']!.observedProperties).toEqual(live);
  });

  it('nothing differing: the read itself is the baseline, by identity', async () => {
    const r = record({ VisibilityTimeout: 60 });
    const read = { VisibilityTimeout: 60, Arn: 'arn' };
    const out = await baselineHoldingExpected({
      logicalId: 'Queue',
      record: r,
      read,
      provider: providerFor(() => read) as ResourceProvider,
    });
    expect(out).toEqual({ baseline: read, seeded: [], unseeded: [], compared: true });
    expect(out.baseline).toBe(read);
    expect(r.observedProperties).toBeUndefined();
  });
});

describe('only the differing leaves are seeded, in AWS type, so a restored value converges', () => {
  it('a nested member AWS fills in (a default) stays as read and is never reported', async () => {
    const live = { Cfg: { A: 2, B: 'default' } };
    const { state } = await capture({
      resources: { Queue: record({ Cfg: { A: 1 } }) },
      read: () => live,
      mode: new Set(),
    });
    const queue = state.resources['Queue']!;
    expect(queue.observedProperties).toEqual({ Cfg: { A: 1, B: 'default' } });
    expect(await driftPaths(queue, live)).toEqual(['Cfg.A']);
    // AWS restored to the deployed value: clean, not a phantom `Cfg.B`.
    expect(await driftPaths(queue, { Cfg: { A: 1, B: 'default' } })).toEqual([]);
  });

  it("a scalar the template spells as a string is seeded in AWS's type", async () => {
    const live = { VisibilityTimeout: 61 };
    const { state } = await capture({
      resources: { Queue: record({ VisibilityTimeout: '60' }) },
      read: () => live,
      mode: new Set(),
    });
    const queue = state.resources['Queue']!;
    expect(queue.observedProperties).toEqual({ VisibilityTimeout: 60 });
    expect(await driftPaths(queue, live)).toEqual(['VisibilityTimeout']);
    expect(await driftPaths(queue, { VisibilityTimeout: 60 })).toEqual([]);
  });

  it("map-shaped Tags AWS does not report are seeded in the template's shape", async () => {
    const { state } = await capture({
      resources: { Queue: record({ Tags: { team: 'core' } }) },
      read: () => ({ VisibilityTimeout: 30 }),
      mode: new Set(),
    });
    const queue = state.resources['Queue']!;
    expect(queue.observedProperties!['Tags']).toEqual({ team: 'core' });
    expect(await driftPaths(queue, { VisibilityTimeout: 30, Tags: { team: 'core' } })).toEqual([]);
  });

  it('a differing key that carries a secret coordinate keeps the read, is warned by key, and logs no value', async () => {
    const live = { VisibilityTimeout: 61 };
    const { state, log } = await capture({
      resources: {
        Queue: record({ VisibilityTimeout: 60 }, { derivedSecretLeaves: [['VisibilityTimeout']] }),
      },
      read: () => live,
      mode: new Set(),
    });
    expect(state.resources['Queue']!.observedProperties).toEqual(live);
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(String(log.warn.mock.calls[0]![0])).toContain('VisibilityTimeout (holds a secret)');
    expect(log.text()).not.toMatch(/\b6[01]\b/);
  });
});

describe('class invariant: an imported difference is visible to diff or to drift, never to neither', () => {
  // Every mode a rebuilt record can be imported under, against every shape of
  // AWS-side difference on a plain (secret-free) key.
  const modes: { name: string; mode: (id: string) => 'reconcile-with-aws' | ReadonlySet<string> }[] = [
    { name: 'plain import', mode: () => 'reconcile-with-aws' },
    { name: 'migration, kept the template', mode: (id) => new Set([id]) },
    { name: 'migration, deployed properties', mode: () => new Set() },
  ];
  const declared = { VisibilityTimeout: 60, MessageRetentionPeriod: 345600, DelaySeconds: 5 };
  const lives: Record<string, unknown>[] = [];
  for (const vt of [60, 61, undefined]) {
    for (const mrp of [345600, 86400, undefined]) {
      for (const ds of [5, 0]) {
        const live: Record<string, unknown> = { DelaySeconds: ds };
        if (vt !== undefined) live['VisibilityTimeout'] = vt;
        if (mrp !== undefined) live['MessageRetentionPeriod'] = mrp;
        lives.push(live);
      }
    }
  }

  it.each(modes.flatMap((m) => lives.map((live) => [m.name, m, live] as const)))(
    '%s: %#',
    async (_name, m, live) => {
      const { state } = await capture({
        resources: { Queue: record(structuredClone(declared)) },
        read: () => live,
        mode: m.mode('Queue'),
      });
      const queue = state.resources['Queue']!;
      const drifted = new Set(await driftPaths(queue, live));
      for (const key of Object.keys(declared)) {
        const recorded = queue.properties![key];
        const awsHolds = live[key];
        if (JSON.stringify(recorded) === JSON.stringify(awsHolds)) continue;
        // `properties` differs from AWS: the next diff shows it only if the
        // template differs from what is recorded, which on a migration's
        // deployed row it does not, so drift must report it.
        const diffShows = JSON.stringify(recorded) !== JSON.stringify(declared[key as keyof typeof declared]);
        expect(diffShows || drifted.has(key), `${key}: hidden from both diff and drift`).toBe(true);
      }
      // A plain import or a reconciled row never leaves `properties` claiming
      // a value AWS does not hold, unless drift reports it.
      expect(Object.keys(declared).filter((k) => !drifted.has(k) && JSON.stringify(queue.properties![k]) !== JSON.stringify(live[k]))).toEqual([]);
      // And the converse: once AWS holds what `properties` records, drift is
      // clean (a seeded baseline never leaves a phantom behind).
      const restored = { ...live, ...queue.properties };
      expect(await driftPaths(queue, restored)).toEqual([]);
    }
  );

  // Shapes beyond flat numbers: a struct AWS fills defaults into, a string
  // scalar AWS reads as a number, map-shaped tags.
  const shaped: { name: string; declared: Record<string, unknown>; live: Record<string, unknown>; restored: Record<string, unknown> }[] = [
    { name: 'struct with an AWS default', declared: { Cfg: { A: 1 } }, live: { Cfg: { A: 2, B: 'd' } }, restored: { Cfg: { A: 1, B: 'd' } } },
    { name: 'struct missing in AWS', declared: { Cfg: { A: 1 } }, live: {}, restored: { Cfg: { A: 1 } } },
    { name: 'string scalar', declared: { VisibilityTimeout: '60' }, live: { VisibilityTimeout: 61 }, restored: { VisibilityTimeout: 60 } },
    { name: 'map tags', declared: { Tags: { team: 'core' } }, live: { Tags: { team: 'x', other: 'y' } }, restored: { Tags: { team: 'core', other: 'y' } } },
    { name: 'list tags', declared: { Tags: [{ Key: 'team', Value: 'core' }] }, live: { Tags: [{ Key: 'team', Value: 'x' }] }, restored: { Tags: [{ Key: 'team', Value: 'core' }] } },
  ];
  it.each(shaped.map((c) => [c.name, c] as const))('migration, deployed properties, %s: reported, then clean once restored', async (_n, c) => {
    const { state } = await capture({
      resources: { Queue: record(structuredClone(c.declared)) },
      read: () => c.live,
      mode: new Set(),
    });
    const queue = state.resources['Queue']!;
    expect(await driftPaths(queue, c.live)).not.toEqual([]);
    expect(await driftPaths(queue, c.restored)).toEqual([]);
  });
});
