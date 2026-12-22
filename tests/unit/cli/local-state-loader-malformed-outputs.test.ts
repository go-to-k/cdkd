import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  resolveStateBucketWithDefaultMock: vi.fn(),
  verifyBucketExistsMock: vi.fn(),
  listStacksMock: vi.fn(),
  getStateMock: vi.fn(),
  lookupMock: vi.fn(),
  destroyMock: vi.fn(),
  warnMock: vi.fn(),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: mocks.resolveStateBucketWithDefaultMock,
}));
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    verifyBucketExists: mocks.verifyBucketExistsMock,
    listStacks: mocks.listStacksMock,
    getState: mocks.getStateMock,
  })),
}));
vi.mock('../../../src/state/export-index-store.js', () => ({
  ExportIndexStore: vi.fn(() => ({ lookup: mocks.lookupMock })),
}));
vi.mock('../../../src/utils/aws-clients.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    '../../../src/utils/aws-clients.js'
  );
  return {
    ...actual,
    AwsClients: vi.fn(() => ({ s3: {}, destroy: mocks.destroyMock })),
  };
});
vi.mock('../../../src/utils/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/logger.js')>();
  const quiet = {
    info: vi.fn(),
    warn: mocks.warnMock,
    error: vi.fn(),
    debug: vi.fn(),
    setLevel: vi.fn(),
    child: (): unknown => quiet,
  };
  return { ...actual, getLogger: () => quiet };
});

import { buildCrossStackResolver } from '../../../src/cli/commands/local-state-loader.js';

type Resolver = NonNullable<Awaited<ReturnType<typeof buildCrossStackResolver>>>['resolver'];

async function makeResolver(): Promise<{ resolver: Resolver; dispose: () => void }> {
  mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
  mocks.verifyBucketExistsMock.mockResolvedValue(undefined);
  // Without this mock the `listStacks()` recovery throws into the catch, so absence assertions
  // pass vacuously.
  mocks.listStacksMock.mockResolvedValue([]);
  const built = await buildCrossStackResolver('us-east-1', { statePrefix: 'cdkd' });
  if (!built) throw new Error('expected resolver build to succeed');
  return built;
}

const warned = (): string => mocks.warnMock.mock.calls.map((c) => String(c[0])).join('\n');

describe('cdkd local Fn::GetStackOutput over a malformed producer bag (go-to-k/cdkd#3207)', () => {
  beforeEach(() => {
    for (const m of Object.values(mocks)) m.mockReset();
  });
  afterEach(() => {
    for (const m of Object.values(mocks)) m.mockReset();
  });

  const MALFORMED: Array<[string, unknown]> = [
    ['a string bag', 'abcdef'],
    ['a list bag', ['first', 'second']],
    ['a null bag', null],
    ['a number bag', 5],
    ['a boolean bag', true],
  ];

  for (const [label, bag] of MALFORMED) {
    it(`reads ${label} as EMPTY and names the producer`, async () => {
      const { resolver, dispose } = await makeResolver();
      mocks.getStateMock.mockResolvedValue({
        state: { stackName: 'Producer', resources: {}, outputs: bag },
        etag: 'e',
      });
      // '0' must stay: it indexes both the string and the list, so an `in` check would answer it.
      expect(await resolver.resolveGetStackOutput('Producer', 'us-east-1', '0')).toBeUndefined();
      expect(
        warned(),
        'the damaged producer record was read as empty SILENTLY, so a miss reads as "exports none"'
      ).toContain('Producer');
      expect(warned()).toContain("no readable 'outputs' map");
      dispose();
    });
  }

  it('the warning carries the account flags; with none passed, only the resolved bucket', async () => {
    const run = async (opts: { statePrefix: string; profile?: string }): Promise<string> => {
      for (const m of Object.values(mocks)) m.mockReset();
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.verifyBucketExistsMock.mockResolvedValue(undefined);
      mocks.listStacksMock.mockResolvedValue([]);
      mocks.getStateMock.mockResolvedValue({
        state: { stackName: 'Producer', resources: {}, outputs: 'abcdef' },
        etag: 'e',
      });
      const built = await buildCrossStackResolver('us-east-1', opts);
      if (!built) throw new Error('expected resolver build to succeed');
      await built.resolver.resolveGetStackOutput('Producer', 'us-east-1', '0');
      built.dispose();
      return warned();
    };
    const show = 'cdkd state show Producer --stack-region us-east-1 --json';
    expect(await run({ statePrefix: 'team-a', profile: 'prod' })).toContain(
      `${show} --profile prod --state-bucket test-bucket --state-prefix team-a`
    );
    const bare = await run({ statePrefix: 'cdkd' });
    expect(bare).toContain(`${show} --state-bucket test-bucket`);
    expect(bare).not.toContain('--profile');
  });

  it('names the RECORD region on the case-variant recovery arm, not the caller spelling', async () => {
    const { resolver, dispose } = await makeResolver();
    mocks.listStacksMock.mockResolvedValue([{ stackName: 'Producer', region: 'us-east-1' }]);
    mocks.getStateMock.mockImplementation(async (_stack: string, region: string) =>
      region === 'us-east-1'
        ? { state: { stackName: 'Producer', resources: {}, outputs: 'abcdef' }, etag: 'e' }
        : null
    );
    expect(await resolver.resolveGetStackOutput('Producer', 'US-EAST-1', '0')).toBeUndefined();
    expect(warned()).toContain('(us-east-1)');
    expect(
      warned(),
      'the warning named the CALLER spelling, which is not the key the damaged record sits at'
    ).not.toContain('US-EAST-1');
    dispose();
  });

  it('refuses a PROTOTYPE key on a healthy bag — `in` walked the chain', async () => {
    const { resolver, dispose } = await makeResolver();
    mocks.getStateMock.mockResolvedValue({
      state: { stackName: 'P', resources: {}, outputs: { Real: 'v' } },
      etag: 'e',
    });
    expect(
      await resolver.resolveGetStackOutput('P', 'us-east-1', 'toString'),
      'a prototype member resolved as a local output value'
    ).toBeUndefined();
    dispose();
  });

  it('resolves a healthy bag unchanged and warns about nothing', async () => {
    const { resolver, dispose } = await makeResolver();
    mocks.getStateMock.mockResolvedValue({
      state: { stackName: 'P', resources: {}, outputs: { Out: 'literal-value' } },
      etag: 'e',
    });
    expect(await resolver.resolveGetStackOutput('P', 'us-east-1', 'Out')).toBe('literal-value');
    expect(warned()).toBe('');
    dispose();
  });

  it('stays silent on an EMPTY bag and on an ABSENT one', async () => {
    const { resolver, dispose } = await makeResolver();
    mocks.getStateMock.mockResolvedValue({
      state: { stackName: 'P', resources: {}, outputs: {} },
      etag: 'e',
    });
    expect(await resolver.resolveGetStackOutput('P', 'us-east-1', 'Out')).toBeUndefined();
    mocks.getStateMock.mockResolvedValue({
      state: { stackName: 'P', resources: {}, outputs: undefined },
      etag: 'e',
    });
    expect(await resolver.resolveGetStackOutput('P', 'us-east-1', 'Out')).toBeUndefined();
    expect(
      warned(),
      'an empty or absent outputs bag is an ordinary record and must not be reported damaged'
    ).toBe('');
    dispose();
  });

  it('the Fn::ImportValue sibling was ALREADY closed — the premise, asserted', async () => {
    const { resolver, dispose } = await makeResolver();
    mocks.lookupMock.mockResolvedValue(undefined);
    mocks.listStacksMock.mockResolvedValue([{ stackName: 'Producer', region: 'us-east-1' }]);
    mocks.getStateMock.mockResolvedValue({
      state: { stackName: 'Producer', resources: {}, outputs: 'abcdef' },
      etag: 'e',
    });
    expect(await resolver.resolveImport('0')).toBeUndefined();
    dispose();
  });

  const warnLines = (): number =>
    mocks.warnMock.mock.calls.filter((c) => String(c[0]).includes("no readable 'outputs' map"))
      .length;

  it('names ONE damaged producer record once, however many references read it', async () => {
    const { resolver, dispose } = await makeResolver();
    mocks.getStateMock.mockResolvedValue({
      state: { stackName: 'Producer', resources: {}, outputs: 'abcdef' },
      etag: 'e',
    });
    for (const name of ['0', '1', '2']) {
      expect(await resolver.resolveGetStackOutput('Producer', 'us-east-1', name)).toBeUndefined();
    }
    expect(warnLines(), 'the paragraph-length warning was repeated per reference').toBe(1);
    dispose();
  });

  it('still names a SECOND damaged record — the dedup is per record, not per run', async () => {
    const { resolver, dispose } = await makeResolver();
    mocks.getStateMock.mockImplementation(async (_stack: string, region: string) => ({
      state: { stackName: 'Producer', region, resources: {}, outputs: 'abcdef' },
      etag: 'e',
    }));
    expect(await resolver.resolveGetStackOutput('Producer', 'us-east-1', '0')).toBeUndefined();
    expect(await resolver.resolveGetStackOutput('Producer', 'us-west-2', '0')).toBeUndefined();
    expect(warnLines(), 'a second damaged record went unreported').toBe(2);
    expect(warned()).toContain('us-east-1');
    expect(warned()).toContain('us-west-2');
    dispose();
  });

  it('counts the exact arm and the case-folded recovery arm as ONE record', async () => {
    const { resolver, dispose } = await makeResolver();
    mocks.listStacksMock.mockResolvedValue([{ stackName: 'Producer', region: 'us-east-1' }]);
    mocks.getStateMock.mockImplementation(async (_stack: string, region: string) =>
      region === 'us-east-1'
        ? { state: { stackName: 'Producer', resources: {}, outputs: 'abcdef' }, etag: 'e' }
        : null
    );
    expect(await resolver.resolveGetStackOutput('Producer', 'US-EAST-1', '0')).toBeUndefined();
    expect(await resolver.resolveGetStackOutput('Producer', 'us-east-1', '1')).toBeUndefined();
    expect(warnLines(), 'one record warned twice — the two arms built different keys').toBe(1);
    dispose();
  });
});

describe('a caller-supplied warned-set spans several resolvers (go-to-k/cdkd#3293)', () => {
  const warnLines = (): number =>
    mocks.warnMock.mock.calls.filter((c) => String(c[0]).includes("no readable 'outputs' map"))
      .length;

  async function twoResolvers(shared?: Set<string>) {
    // Reset here: the warn counter is a per-case total and `beforeEach` does not run between
    // helper calls.
    for (const m of Object.values(mocks)) m.mockReset();
    mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
    mocks.verifyBucketExistsMock.mockResolvedValue(undefined);
    mocks.listStacksMock.mockResolvedValue([]);
    mocks.getStateMock.mockResolvedValue({
      state: { stackName: 'Producer', resources: {}, outputs: 'abcdef' },
      etag: 'e',
    });
    const opts = {
      statePrefix: 'cdkd',
      ...(shared !== undefined && { warnedMalformedProducers: shared }),
    };
    const a = await buildCrossStackResolver('us-east-1', opts);
    const b = await buildCrossStackResolver('us-east-1', opts);
    if (!a || !b) throw new Error('expected both resolver builds to succeed');
    await a.resolver.resolveGetStackOutput('Producer', 'us-east-1', '0');
    await b.resolver.resolveGetStackOutput('Producer', 'us-east-1', '0');
    a.dispose();
    b.dispose();
  }

  it('names one damaged record ONCE across two resolvers when the set is shared', async () => {
    await twoResolvers(new Set<string>());
    expect(warnLines(), 'the paragraph was repeated once per resolver').toBe(1);
  });

  it('still keeps its own set when the caller supplies none', async () => {
    await twoResolvers(undefined);
    expect(warnLines(), 'two independent resolvers silently shared a set').toBe(2);
  });
});

describe('two records a SEPARATOR would collide are both named (go-to-k/cdkd#3308)', () => {
  const warnLines = (): number =>
    mocks.warnMock.mock.calls.filter((c) => String(c[0]).includes("no readable 'outputs' map"))
      .length;

  it('warns twice, which is the behaviour the key encoding buys', () => {
    const NUL = String.fromCharCode(0);
    return (async (): Promise<void> => {
      for (const m of Object.values(mocks)) m.mockReset();
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.verifyBucketExistsMock.mockResolvedValue(undefined);
      mocks.listStacksMock.mockResolvedValue([]);
      mocks.getStateMock.mockImplementation(async (stack: string, region: string) => ({
        state: { stackName: stack, region, resources: {}, outputs: 'abcdef' },
        etag: 'e',
      }));
      const { resolver, dispose } = await makeResolver();
      // The two records put NUL on opposite sides, so a separator-joined key would collide them.
      expect(
        await resolver.resolveGetStackOutput(`Evil${NUL}us-east-1`, 'ap-northeast-1', '0')
      ).toBeUndefined();
      expect(
        await resolver.resolveGetStackOutput('Evil', `us-east-1${NUL}ap-northeast-1`, '0')
      ).toBeUndefined();
      expect(warnLines(), 'one of the two damaged records went unreported').toBe(2);
      dispose();
    })();
  });
});
