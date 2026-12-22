import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  resolveStateBucketWithDefaultMock: vi.fn(),
  verifyBucketExistsMock: vi.fn(),
  listStacksMock: vi.fn(),
  getStateMock: vi.fn(),
  awsClientsCtorMock: vi.fn(),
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

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/aws-clients.js')>();
  return {
    ...actual,
    AwsClients: vi.fn((config: unknown) => {
      mocks.awsClientsCtorMock(config);
      return { s3: {}, destroy: (): void => {} };
    }),
  };
});

const { cdkdExtraStateProviders } = await import('../../../src/cli/commands/local-state-source.js');
const { getLogger } = await import('../../../src/utils/logger.js');
import type { LocalStateProvider } from '../../../src/local/local-state-provider.js';

const warnSpy = vi.spyOn(getLogger(), 'warn');

/** Deliberately copies `local-invoke.ts`'s handling of `--stack-region`; keep in sync. */
function optionsAsHandlerLeavesThem(rawStackRegion: string): Record<string, unknown> {
  const options: Record<string, unknown> = {
    fromState: true,
    statePrefix: 'cdkd',
    stackRegion: rawStackRegion,
  };
  if (options['stackRegion'] !== undefined) {
    options['rawStackRegion'] = options['stackRegion'];
    options['stackRegion'] = String(options['stackRegion']).toLowerCase();
  }
  return options;
}

function optionsAsEngineCommandLeavesThem(rawStackRegion: string): Record<string, unknown> {
  return { fromState: true, statePrefix: 'cdkd', stackRegion: rawStackRegion };
}

const buildProvider = (options: Record<string, unknown>): LocalStateProvider => {
  const provider = cdkdExtraStateProviders.fromState!(options as never, {});
  if (!provider) throw new Error('expected the --from-state factory to build a provider');
  return provider as unknown as LocalStateProvider;
};

/** Listed in ListObjectsV2's ASCII order. */
const AMBIGUOUS = [
  { stackName: 'MyStack', region: 'US-EAST-1' },
  { stackName: 'MyStack', region: 'us-east-1' },
];

describe('cdkd local --from-state: --stack-region exact match is reachable (issue #1836)', () => {
  beforeEach(() => {
    mocks.resolveStateBucketWithDefaultMock.mockReset();
    mocks.verifyBucketExistsMock.mockReset();
    mocks.listStacksMock.mockReset();
    mocks.getStateMock.mockReset();
    mocks.awsClientsCtorMock.mockReset();
    warnSpy.mockReset();
    warnSpy.mockImplementation(() => {});

    mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
    mocks.verifyBucketExistsMock.mockResolvedValue(undefined);
    mocks.listStacksMock.mockResolvedValue(AMBIGUOUS);
    mocks.getStateMock.mockResolvedValue({
      state: { stackName: 'MyStack', resources: {}, outputs: {} },
      etag: 'abc',
    });
  });

  afterEach(() => {
    warnSpy.mockReset();
  });

  it('reads the UPPER-CASED record for `--stack-region US-EAST-1` end to end', async () => {
    const provider = buildProvider(optionsAsHandlerLeavesThem('US-EAST-1'));

    const loaded = await provider.load('MyStack', undefined);

    expect(loaded?.region).toBe('US-EAST-1');
    expect(mocks.getStateMock).toHaveBeenCalledWith('MyStack', 'US-EAST-1', { readOnly: true });
    expect(mocks.getStateMock).not.toHaveBeenCalledWith('MyStack', 'us-east-1');
  });

  it('reads the canonical record for `--stack-region us-east-1` (the mirror image)', async () => {
    const provider = buildProvider(optionsAsHandlerLeavesThem('us-east-1'));

    const loaded = await provider.load('MyStack', undefined);

    expect(loaded?.region).toBe('us-east-1');
    expect(mocks.getStateMock).toHaveBeenCalledWith('MyStack', 'us-east-1', { readOnly: true });
    expect(mocks.getStateMock).not.toHaveBeenCalledWith('MyStack', 'US-EAST-1');
  });

  it('says the read matched exactly, and names the spelling the user typed', async () => {
    const provider = buildProvider(optionsAsHandlerLeavesThem('US-EAST-1'));

    await provider.load('MyStack', undefined);

    const line = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(line).toContain("Reading 'US-EAST-1' — matches --stack-region 'US-EAST-1' exactly");
  });

  it('gives an ENGINE command the same exact match, with no handler capture at all', async () => {
    const provider = buildProvider(optionsAsEngineCommandLeavesThem('US-EAST-1'));

    const loaded = await provider.load('MyStack', undefined);

    expect(loaded?.region).toBe('US-EAST-1');
    expect(mocks.getStateMock).toHaveBeenCalledWith('MyStack', 'US-EAST-1', { readOnly: true });
  });

  it('still recovers a case MISMATCH — the exact rule is not a strict compare', async () => {
    mocks.listStacksMock.mockResolvedValue([{ stackName: 'MyStack', region: 'US-EAST-1' }]);
    const provider = buildProvider(optionsAsHandlerLeavesThem('us-east-1'));

    const loaded = await provider.load('MyStack', undefined);

    expect(loaded?.region).toBe('US-EAST-1');
    expect(mocks.getStateMock).toHaveBeenCalledWith('MyStack', 'US-EAST-1', { readOnly: true });
  });

  it('still folds the value that reaches the S3 CLIENT, which must stay canonical', async () => {
    const options = optionsAsHandlerLeavesThem('US-EAST-1');
    options['region'] = 'cn-north-1';
    const provider = buildProvider(options);

    await provider.load('MyStack', undefined);

    const config = (mocks.awsClientsCtorMock.mock.calls[0]?.[0] ?? {}) as Record<string, unknown>;
    expect(config['region']).toBe('cn-north-1');
  });

  it('falls back with the RAW spelling in the message when no record matches', async () => {
    mocks.listStacksMock.mockResolvedValue([{ stackName: 'MyStack', region: 'eu-west-1' }]);
    const provider = buildProvider(optionsAsHandlerLeavesThem('US-EAST-1'));

    const loaded = await provider.load('MyStack', undefined);

    expect(loaded).toBeUndefined();
    const line = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(line).toContain("has no state in region 'US-EAST-1'");
    expect(mocks.getStateMock).not.toHaveBeenCalled();
  });
});
