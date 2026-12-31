/**
 * A baseline an older cdkd wrote: a declared property it lacks is compared with the template, and a
 * read-only one only Cloud Control returned is not compared.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]) => {
    logged.lines.push(args.map(String).join(' '));
  };
  const logger = {
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: log,
    info: log,
    warn: log,
    error: log,
  };
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    clientsForRegion: () => ({}),
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({ clientsForRegion: () => ({}) }),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const saved = vi.hoisted(() => vi.fn());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: (...args: unknown[]) => saved(...args),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const registry = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => registry.provider,
    getProviderFor: () => ({ provider: registry.provider, provisionedBy: 'sdk' }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({ readCurrentState: vi.fn(async () => undefined) })),
}));
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});


import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { STICKY_CC_MIGRATION_EXEMPT } from '../../../src/provisioning/provider-registry/sticky-exempt.js';
import { getReadOnlyPropertyPathsWithoutLookup } from '../../../src/provisioning/read-only-properties.js';
import { keepUnsent } from '../../../src/deployment/unsent-baseline.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

type Bag = Record<string, unknown>;

let live: Bag = {};
const updates: { desired: Bag; previous: Bag }[] = [];
const provider = {
  readCurrentState: async () => structuredClone(live),
  update: async (_id: string, physicalId: string, _type: string, desired: Bag, previous: Bag) => {
    updates.push({ desired, previous });
    live = { ...live, ...structuredClone(desired) };
    return { physicalId, wasReplaced: false };
  },
};

async function runDrift(args: string[]): Promise<string> {
  const original = process.stdout.write.bind(process.stdout);
  let out = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...args], {
      from: 'user',
    });
  } catch {
    // drift exits through the stubbed process.exit
  } finally {
    process.stdout.write = original;
  }
  return out;
}

const record = (resourceType: string, properties: Bag, extra: Partial<ResourceState> = {}) => {
  mockGetState.mockResolvedValue({
    state: {
      version: 15,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: {
        R: { physicalId: 'id', resourceType, properties, ...extra } as ResourceState,
      },
      outputs: {},
      lastModified: 0,
    } as StackState,
    etag: '"etag-1"',
  });
};
const report = async (): Promise<{ paths: string[]; clean: number; notCompared: number }> => {
  const [r] = JSON.parse(await runDrift(['--json'])) as Array<{
    drifted: Array<{ changes: Array<{ path: string }> }>;
    clean: unknown[];
    notCompared: unknown[];
  }>;
  return {
    paths: r!.drifted.flatMap((d) => d.changes.map((c) => c.path)),
    clean: r!.clean.length,
    notCompared: r!.notCompared.length,
  };
};
const CLEAN = { paths: [], clean: 1, notCompared: 0 };
const savedRecord = (): ResourceState => {
  const calls = saved.mock.calls;
  return (calls[calls.length - 1]![2] as StackState).resources['R']!;
};

let exitSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  updates.length = 0;
  registry.provider = provider;
  saved.mockReset().mockResolvedValue('"etag-2"');
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => exitSpy.mockRestore());

/** [declared, the same value as AWS may return it, the value after an edit outside cdkd]. */
const SHAPES: Record<string, readonly [unknown, unknown, unknown]> = {
  boolean: [true, true, false],
  'boolean as text': ['true', true, false],
  number: [5, 5, 6],
  'number as text': ['5', 5, 6],
  string: ['abc', 'abc', 'x'],
  'emptied string': ['abc', 'abc', ''],
  list: [['a', 'b'], ['a', 'b'], ['a']],
  'emptied list': [['a'], ['a'], []],
  map: [{ a: '1' }, { a: '1' }, { a: '2' }],
  'map AWS fills in': [{ a: '1' }, { a: '1', filled: 'x' }, { a: '2', filled: 'x' }],
  'emptied map': [{ a: '1' }, { a: '1' }, {}],
  'tag list': [
    [{ Key: 'a', Value: '1' }, { Key: 'b', Value: '2' }],
    [{ Key: 'b', Value: '2' }, { Key: 'a', Value: '1' }],
    [{ Key: 'a', Value: '1' }],
  ],
};
const TYPE = 'AWS::ApiGateway::Method';
/** Text equals a scalar only where the schema types the property. */
const REAL: Record<string, readonly [string, string]> = {
  'boolean as text': [TYPE, 'ApiKeyRequired'],
  'number as text': ['AWS::Lambda::Function', 'MemorySize'],
};

describe('a declared property the baseline does not hold (#9920)', () => {
  for (const [shape, [declared, same, edited]] of Object.entries(SHAPES)) {
    const [type, key] = REAL[shape] ?? [TYPE, 'New'];
    const properties = { Keep: 'k', [key]: declared };
    const old = { observedProperties: { Keep: 'k' } };

    it(`${shape}: is clean while AWS holds the declared value`, async () => {
      live = { Keep: 'k', [key]: same };
      record(type, properties, old);
      expect(await report()).toEqual(CLEAN);
    });

    it(`${shape}: is drift after an edit, and a revert restores it`, async () => {
      live = { Keep: 'k', [key]: edited };
      record(type, properties, old);
      const { paths } = await report();
      expect(paths.length).toBeGreaterThan(0);
      expect(paths.every((path) => path.split('.')[0] === key)).toBe(true);
      await runDrift(['--revert', '--yes']);
      expect(updates).toHaveLength(1);
      expect(await report()).toEqual(CLEAN);
    });

    it(`${shape}: an accept records AWS's whole value and settles`, async () => {
      live = { Keep: 'k', [key]: edited };
      record(type, properties, old);
      await runDrift(['--accept', '--yes']);
      const next = savedRecord();
      expect(JSON.parse(JSON.stringify(next.observedProperties))).toEqual({
        Keep: 'k',
        [key]: edited,
      });
      expect(next.unreadKeysAtCapture).toBeUndefined();
      record(type, properties, next);
      expect(await report()).toEqual(CLEAN);
    });

    it(`${shape}: an update of another property keeps the edit reported`, async () => {
      const read = { Keep: 'k2', [key]: edited };
      const next = await keepUnsent({
        logicalId: 'R',
        record: {
          physicalId: 'id',
          resourceType: type,
          properties: { Keep: 'k2', [key]: declared },
          observedProperties: { Keep: 'k' },
        } as ResourceState,
        read,
        provider: provider as unknown as ResourceProvider,
        unsent: { Keep: 'k' },
        keys: new Set([key]),
        sentFrom: [properties],
      });
      expect(next.seeded).toEqual([key]);
      live = read;
      record(type, { Keep: 'k2', [key]: declared }, { observedProperties: next.baseline });
      expect((await report()).paths.length).toBeGreaterThan(0);
    });
  }

  it('stays out while the read does not return it', async () => {
    live = { Keep: 'k' };
    record(TYPE, { Keep: 'k', Password: 'p' }, { observedProperties: { Keep: 'k' } });
    expect(await report()).toEqual(CLEAN);
  });

  it('leaves a removal drift --accept took to its own rule', async () => {
    record(
      TYPE,
      { Keep: 'k', New: 'abc' },
      { observedProperties: { Keep: 'k' }, acceptedRemovedKeys: ['New'] }
    );
    live = { Keep: 'k', New: 'abc' };
    expect(await report()).toEqual(CLEAN);
    live = { Keep: 'k', New: 'other' };
    expect((await report()).paths).toEqual(['New']);
  });

  it('never prints a NoEcho value it cannot compare', async () => {
    live = { Keep: 'k', New: 'live-secret' };
    record(
      TYPE,
      { Keep: 'k', New: '***' },
      { observedProperties: { Keep: 'k' }, noEchoLeaves: [['New']] } as Partial<ResourceState>
    );
    const out = await runDrift(['--json']);
    expect(out).not.toContain('live-secret');
    expect((await report()).paths).toEqual([]);
  });
});

describe('read-only properties a Cloud Control capture left in the baseline (#9921)', async () => {
  const pathsOf = new Map<string, readonly string[]>();
  for (const type of STICKY_CC_MIGRATION_EXEMPT.keys()) {
    const paths = (await getReadOnlyPropertyPathsWithoutLookup(type)) ?? [];
    const plain = paths.filter(
      (path) =>
        /^[A-Za-z0-9.]+$/.test(path) && !paths.some((other) => path.startsWith(`${other}.`))
    );
    if (plain.length > 0) pathsOf.set(type, plain);
  }

  it('covers the types that move from Cloud Control to an SDK provider', () => {
    expect([...pathsOf.keys()]).toEqual(
      expect.arrayContaining(['AWS::AppConfig::Environment', 'AWS::Pipes::Pipe'])
    );
  });

  for (const [type, paths] of pathsOf) {
    // A container keeps one own member, as a wholly missing one is a removal.
    const read: Bag = { Own: 'a' };
    const baseline: Bag = { Own: 'a' };
    for (const path of paths) {
      const segments = path.split('.');
      const leaf = segments.pop()!;
      let [from, to] = [baseline, read];
      for (const segment of segments) {
        from = (from[segment] ??= { Kept: 'k' }) as Bag;
        to = (to[segment] ??= { Kept: 'k' }) as Bag;
      }
      if (from[leaf] === undefined) from[leaf] = 'x';
    }

    it(`${type}: are not drift, and a real change beside them is`, async () => {
      record(type, { Own: 'a' }, { observedProperties: baseline, provisionedBy: 'cc-api' });
      live = read;
      expect(await report()).toEqual(CLEAN);
      const { Own: _gone, ...rest } = read;
      live = rest;
      expect((await report()).paths).toEqual(['Own']);
    });
  }

  it('one the template declares stays compared', async () => {
    const type = 'AWS::AppConfig::Environment';
    record(type, { EnvironmentId: 'x' }, { observedProperties: { EnvironmentId: 'x' } });
    live = {};
    expect((await report()).paths).toEqual(['EnvironmentId']);
  });
});
