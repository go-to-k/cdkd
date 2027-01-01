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
import { baselineHoldingExpected } from '../../../src/deployment/expected-baseline.js';
import { keysProviderCompletes } from '../../../src/provisioning/uncaptured-keys.js';
import { keepUnsent } from '../../../src/deployment/unsent-baseline.js';
import { ApiGatewayV2Provider } from '../../../src/provisioning/providers/apigatewayv2-provider.js';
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

  it('an accept beside a refused member keeps the declared value there and what AWS filled in', async () => {
    live = { Keep: 'k', New: { a: 'live-secret', b: '2', filled: 'x' } };
    const properties = { Keep: 'k', New: { a: '***', b: '1' } };
    record(TYPE, properties, { observedProperties: { Keep: 'k' } });
    await runDrift(['--accept', '--yes']);
    const next = savedRecord();
    expect(JSON.stringify(next)).not.toContain('live-secret');
    expect(next.observedProperties).toEqual({ Keep: 'k', New: { a: '***', b: '2', filled: 'x' } });
  });

  it('an accept refused at every member leaves the key out', async () => {
    live = { Keep: 'other', New: { a: 'live-secret', filled: 'x' } };
    const properties = { Keep: 'k', New: { a: '***' } };
    record(TYPE, properties, { observedProperties: { Keep: 'k' } });
    await runDrift(['--accept', '--yes']);
    expect(savedRecord().observedProperties).toEqual({ Keep: 'other' });
  });

  it.each([
    ['the baseline lacks', {}],
    ['a capture could not read', { unreadKeysAtCapture: ['New'] }],
  ])('at a key %s, a revert keeps the member AWS holds beside the declared ones', async (_, extra) => {
    live = { Keep: 'k', New: { q: 'false', x: 'true' } };
    record(TYPE, { Keep: 'k', New: { q: 'true' } }, { observedProperties: { Keep: 'k' }, ...extra });
    expect((await report()).paths).toEqual(['New.q']);
    await runDrift(['--revert', '--yes']);
    expect(JSON.parse(JSON.stringify(updates[0]!.desired))).toEqual({
      Keep: 'k',
      New: { q: 'true', x: 'true' },
    });
  });

  describe.each([
    ['the baseline lacks', {}],
    ['a capture could not read', { unreadKeysAtCapture: ['Tags'] }],
  ])('a tag added by hand at a key %s', (_, extra) => {
    const tag = (Key: string, Value: string) => ({ Key, Value });
    const properties = { CidrBlock: 'c', Tags: [tag('team', 'a')] };
    const old = { observedProperties: { CidrBlock: 'c' }, ...extra };
    const added = [tag('aws:x', 's'), tag('extra', '1'), tag('team', 'a')];

    it('is drift, and a revert removes it beside one AWS manages', async () => {
      live = { CidrBlock: 'c', Tags: added };
      record('AWS::EC2::VPC', properties, old);
      expect((await report()).paths).toEqual(['Tags']);
      await runDrift(['--revert', '--yes']);
      expect(updates[0]!.desired['Tags']).toEqual([tag('team', 'a'), tag('aws:x', 's')]);
    });

    it('stays out of a new baseline of the whole record', async () => {
      const { baseline } = await baselineHoldingExpected({
        logicalId: 'R',
        record: { physicalId: 'id', resourceType: 'AWS::EC2::VPC', properties, ...old } as ResourceState,
        read: { CidrBlock: 'c', Tags: added },
        provider: provider as unknown as ResourceProvider,
        against: 'drift-baseline',
      });
      expect(baseline['Tags']).toEqual([tag('aws:x', 's'), tag('team', 'a')]);
      live = { CidrBlock: 'c', Tags: added };
      record('AWS::EC2::VPC', properties, { observedProperties: baseline });
      expect((await report()).paths).toEqual(['Tags']);
    });
  });

  it.each([
    ['list with an unresolved value', [{ Key: 'team', Value: { Ref: 'P' } }], [{ Key: 'team', Value: 'a' }]],
    ['list with an unresolved key', [{ Key: { Ref: 'P' }, Value: 'a' }], undefined],
    ['map', { team: 'a' }, [{ Key: 'team', Value: 'a' }]],
    ['map with an unresolved value', { team: { Ref: 'P' } }, [{ Key: 'team', Value: 'a' }]],
    ['unresolved whole', { Ref: 'P' }, undefined],
  ])('a new baseline takes no tag added by hand beside a declared %s, where the keys are known', async (_, declared, expected) => {
    const Tags = [{ Key: 'team', Value: 'a' }, { Key: 'extra', Value: '1' }];
    const { baseline } = await baselineHoldingExpected({
      logicalId: 'R',
      record: {
        physicalId: 'id',
        resourceType: 'AWS::EC2::VPC',
        properties: { CidrBlock: 'c', Tags: declared },
        observedProperties: { CidrBlock: 'c' },
      } as ResourceState,
      read: { CidrBlock: 'c', Tags },
      provider: provider as unknown as ResourceProvider,
      against: 'drift-baseline',
    });
    expect(baseline['Tags']).toEqual(expected ?? Tags);
  });

  it.each([
    ['the baseline lacks', {}],
    ['a capture could not read', { unreadKeysAtCapture: ['Tags', 'On'] }],
  ])('an update of another property keeps edits at keys %s reported', async (_, extra) => {
    const Tags = [{ Key: 'team', Value: 'a' }];
    const { baseline } = await keepUnsent({
      logicalId: 'R',
      record: {
        physicalId: 'id',
        resourceType: 'AWS::EC2::VPC',
        properties: { CidrBlock: 'c', New: 2, On: true, Tags },
        ...extra,
      } as ResourceState,
      read: { CidrBlock: 'c', New: 2, On: false, Tags: [...Tags, { Key: 'extra', Value: '1' }] },
      provider: provider as unknown as ResourceProvider,
      keys: new Set(['CidrBlock', 'On', 'Tags']),
      unsent: { CidrBlock: 'c' },
      sentFrom: [{ CidrBlock: 'c', New: 1, On: true, Tags }],
    });
    expect(baseline).toMatchObject({ On: true, Tags });
    expect(baseline['Tags']).toHaveLength(1);
  });

  it('a revert sends a list inside a map as declared, and names the members it leaves', async () => {
    live = { Keep: 'k', New: { a: '2', list: [{ Key: 'x' }, { Key: 'y' }], extra: 'e' } };
    record(TYPE, { Keep: 'k', New: { a: '1', list: [{ Key: 'x' }] } }, { observedProperties: { Keep: 'k' } });
    const printed = await runDrift(['--revert', '--yes']);
    expect(JSON.parse(JSON.stringify(updates[0]!.desired['New']))).toEqual({
      a: '1',
      list: [{ Key: 'x' }],
      extra: 'e',
    });
    expect(printed + logged.lines.join('\n')).toContain('New.extra');
    expect(await report()).toEqual(CLEAN);
  });

  it('an accept at a key a capture could not read records its other members too', async () => {
    live = { Keep: 'k', New: { a: '3', b: '2' } };
    const properties = { Keep: 'k', New: { a: '1', b: '2' } };
    record(TYPE, properties, { observedProperties: { Keep: 'k' }, unreadKeysAtCapture: ['New'] });
    await runDrift(['--accept', '--yes']);
    const next = savedRecord();
    expect(next.observedProperties).toEqual({ Keep: 'k', New: { a: '3', b: '2' } });
    record(TYPE, properties, next);
    expect(await report()).toEqual(CLEAN);
  });

  it('reports a policy member only AWS holds', async () => {
    const PolicyDocument = { Version: '2012-10-17', Statement: [] };
    live = { Bucket: 'b', PolicyDocument: { ...PolicyDocument, Id: 'added' } };
    record('AWS::S3::BucketPolicy', { Bucket: 'b', PolicyDocument }, { observedProperties: { Bucket: 'b' } });
    expect((await report()).paths).toEqual(['PolicyDocument.Id']);
  });

  it.each([['an older snapshot', { observedProperties: {} }], ['no snapshot', {}]])(
    'compares a key ARN with the id Security Lake returns, with %s',
    async (_, extra) => {
      const arn = 'arn:aws:securitylake:us-east-1:123456789012:data-lake/default';
      const KmsKeyId = 'arn:aws:kms:us-east-1:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab';
      const properties = { EncryptionConfiguration: { KmsKeyId } };
      record('AWS::SecurityLake::DataLake', properties, { physicalId: arn, ...extra });
      live = { EncryptionConfiguration: { KmsKeyId: KmsKeyId.split('/')[1] } };
      expect((await report()).paths).toEqual([]);
      live = { EncryptionConfiguration: { KmsKeyId: 'ffffffff-12ab-34cd-56ef-1234567890ab' } };
      expect((await report()).paths).toEqual(['EncryptionConfiguration.KmsKeyId']);
    }
  );

  it.each(['import', 'refresh'])('a new baseline of the whole record keeps the edit reported (%s)', async (by) => {
    const read = { Keep: 'other', New: false };
    const { baseline } = await baselineHoldingExpected({
      logicalId: 'R',
      record: {
        physicalId: 'id',
        resourceType: TYPE,
        properties: { Keep: 'k', New: true },
        observedProperties: { Keep: 'k' },
      } as ResourceState,
      read,
      provider: provider as unknown as ResourceProvider,
      against: 'drift-baseline',
      ...(by === 'refresh' && { keys: new Set(['Keep', 'New']) }),
    });
    expect(baseline).toEqual({ Keep: 'k', New: true });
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

describe('a key the provider completes in an older baseline', () => {
  const STAGE = 'AWS::ApiGatewayV2::Stage';
  const withPair = () => {
    const api = new ApiGatewayV2Provider();
    return {
      ...provider,
      canonicalizeDriftPair: (...args: Parameters<typeof api.canonicalizeDriftPair>) =>
        api.canonicalizeDriftPair(...args),
    };
  };

  it('still reports a hand-added tag of a stage, and the revert removes it', async () => {
    registry.provider = withPair();
    live = { StageName: 's', Tags: { team: 'a', extra: '1' } };
    record(STAGE, { StageName: 's', Tags: { team: 'a' } }, { observedProperties: { StageName: 's' } });
    const [report] = JSON.parse(await runDrift(['--json']));
    expect(report.drifted[0].changes.map((c: { path: string }) => c.path)).toEqual(['Tags.extra']);
    await runDrift(['--revert', '--yes']);
    expect(updates.at(-1)?.desired['Tags']).toEqual({ team: 'a' });
  });

  it('beside a reference the provider copies the live value, so the template decides', async () => {
    const declared = { A: '{{resolve:ssm:/p}}', Namespace: 'n' };
    const base = { Name: 'x' };
    const pair = {
      ...provider,
      canonicalizeDriftPair: async (_type: string, baseline: Bag, aws: Bag) => ({
        baseline: { ...baseline, Conf: aws['Conf'] },
        aws,
      }),
    } as unknown as ResourceProvider;
    const keysFor = (Conf: unknown) =>
      keysProviderCompletes(
        pair,
        { physicalId: 'id', resourceType: 'T', properties: { ...base, Conf } } as ResourceState,
        base,
        { ...base, Conf: { A: 'v', Namespace: 'edited' } },
        ['Conf']
      );
    expect(await keysFor(declared)).toEqual([]);
    expect(await keysFor({ ...declared, A: '***' })).toEqual([]);
    expect(await keysFor({ ...declared, A: 'v' })).toEqual(['Conf']);
  });

  it.each([
    ['a refresh', {}],
    ['a deploy that does not send it', { unsent: { StageName: 's' } }],
  ])('keeps a hand-added tag of a stage reported after %s', async (_, extra) => {
    registry.provider = withPair();
    const properties = { StageName: 's', Tags: { team: 'a' } };
    const Tags = { team: 'a', extra: '1' };
    const { baseline } = await baselineHoldingExpected({
      logicalId: 'R',
      record: {
        physicalId: 'id',
        resourceType: STAGE,
        properties,
        observedProperties: { StageName: 's' },
      } as ResourceState,
      read: { StageName: 's', Tags },
      provider: registry.provider as ResourceProvider,
      keys: new Set(['StageName', 'Tags']),
      sentFrom: [properties],
      ...extra,
    });
    expect(baseline['Tags']).toEqual({ team: 'a' });
    live = { StageName: 's', Tags };
    record(STAGE, properties, { observedProperties: baseline });
    const [report] = JSON.parse(await runDrift(['--json']));
    expect(report.drifted[0].changes.map((c: { path: string }) => c.path)).toEqual(['Tags.extra']);
  });

  it('a key the provider completes from a default is still compared with the template', async () => {
    registry.provider = {
      ...provider,
      canonicalizeDriftPair: async (_type: string, baseline: Bag, aws: Bag) => ({
        baseline: 'Enforce' in baseline ? baseline : { ...baseline, Enforce: 'on' },
        aws,
      }),
    };
    live = { Name: 'n', Enforce: 'on' };
    record(TYPE, { Name: 'n', Enforce: 'off' }, { observedProperties: { Name: 'n' } });
    const [report] = JSON.parse(await runDrift(['--json']));
    expect(report.drifted[0].changes.map((c: { path: string }) => c.path)).toEqual(['Enforce']);
    await runDrift(['--revert', '--yes']);
    expect(updates.at(-1)?.desired['Enforce']).toBe('off');
  });
});
