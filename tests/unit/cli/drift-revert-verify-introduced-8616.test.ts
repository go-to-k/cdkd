import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { renderLikeLogger } from '../../render-like-logger.js';

/**
 * go-to-k/cdkd#8616: the post-revert re-read also compares the paths the
 * revert did NOT target. A revert re-sends the whole read-back, so a
 * placeholder a provider turns into a value AWS stores (a pipe's
 * `LogConfiguration: {}` sent as `{ Level: 'OFF' }`) makes drift that was not
 * there before; the run warns about it instead of reporting a clean revert.
 * A warning, not a failure: a change made outside cdkd meanwhile reads the same.
 */

const errorSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());
// A level the mocked logger honors, so the re-read's held-back lines are
// observable: `warn` / `info` below `error` are dropped, as the real one does.
const logLevel = vi.hoisted(() => ({ current: 'info' as string }));

vi.mock('../../../src/utils/logger.js', () => ({
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: (level: string) => {
      logLevel.current = level;
    },
    getLevel: () => logLevel.current,
    debug: vi.fn(),
    info: (...args: unknown[]) => {
      if (logLevel.current !== 'error') infoSpy(...args);
    },
    warn: (...args: unknown[]) => {
      if (logLevel.current !== 'error') warnSpy(...args);
    },
    error: errorSpy,
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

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
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({}),
}));

const mockGetState =
  vi.fn<(stackName: string, region: string) => Promise<{ state: StackState; etag: string } | null>>();
const mockListStacks = vi.fn<() => Promise<Array<{ stackName: string; region?: string }>>>();
const mockSaveState = vi.fn(async () => '"etag-2"');
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: mockListStacks,
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: mockSaveState,
  })),
}));

const lockEvents = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => {
      lockEvents.push('acquire');
      return true;
    }),
    releaseLock: vi.fn(async () => {
      lockEvents.push('release');
    }),
  })),
}));

const mockRegistryGetProvider = vi.fn<(resourceType: string) => unknown>();
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: mockRegistryGetProvider,
    getProviderFor: (input: { resourceType: string }) => ({
      provider: mockRegistryGetProvider(input.resourceType),
      provisionedBy: 'sdk',
    }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({
    readCurrentState: vi.fn(async () => undefined),
  })),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';

const TYPE = 'AWS::Lambda::EventSourceMapping';
const RECORDED = { FunctionName: 'fn', BatchSize: 10, MaximumRetryAttempts: 2 };

function stateWith(record: ResourceState): { state: StackState; etag: string } {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: { Mapping: record },
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

const record: ResourceState = {
  physicalId: 'esm-1',
  resourceType: TYPE,
  properties: { ...RECORDED },
  observedProperties: { ...RECORDED },
};

/**
 * A provider whose read answers `reads` in turn (the last one repeats): the
 * first is the detection read, each later one a post-revert re-read.
 */
function providerReading(...reads: Array<Record<string, unknown> | undefined>) {
  let call = 0;
  const readCurrentState = vi.fn(async () => {
    lockEvents.push('read');
    const value = reads[Math.min(call, reads.length - 1)];
    call++;
    return value === undefined ? undefined : { ...value };
  });
  const update = vi.fn(async () => {
    lockEvents.push('update');
    return { physicalId: 'esm-1', wasReplaced: false };
  });
  return { readCurrentState, update };
}

async function runRevert(extra: string[] = []): Promise<void> {
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    // Caught here: it rejects through the stubbed `process.exit` while the
    // timers below are still being advanced.
    const done = cmd
      .parseAsync(['TestStack', '--revert', '--yes', ...extra], { from: 'user' })
      .catch(() => undefined);
    // The re-read waits run on fake timers; advance past all of them.
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(5_000);
    await done;
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
}

const text = (spy: ReturnType<typeof vi.fn>): string =>
  spy.mock.calls.map((c) => renderLikeLogger(c)).join('\n');

const DRIFTED = { ...RECORDED, MaximumRetryAttempts: 5 };

describe('cdkd drift --revert reports drift the revert itself made (go-to-k/cdkd#8616)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockRegistryGetProvider.mockReset();
    mockSaveState.mockClear();
    errorSpy.mockReset();
    warnSpy.mockReset();
    infoSpy.mockReset();
    lockEvents.length = 0;
    logLevel.current = 'info';
    mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockImplementation(async () => stateWith(record));
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.useRealTimers();
  });

  it('a re-read that converges everywhere passes', async () => {
    const provider = providerReading(DRIFTED, RECORDED);
    mockRegistryGetProvider.mockReturnValue(provider);

    await runRevert();

    expect(provider.readCurrentState).toHaveBeenCalledTimes(2);
    expect(text(warnSpy)).not.toContain('did not drift before the revert');
    expect(text(infoSpy)).toContain('Revert summary: 1 reverted.');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('an introduced difference a later re-read no longer shows passes (a lagging read)', async () => {
    const provider = providerReading(DRIFTED, { ...RECORDED, BatchSize: 11 }, RECORDED);
    mockRegistryGetProvider.mockReturnValue(provider);

    await runRevert();

    expect(provider.readCurrentState).toHaveBeenCalledTimes(3);
    expect(text(warnSpy)).not.toContain('did not drift before the revert');
    expect(text(infoSpy)).toContain('Revert summary: 1 reverted.');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('a later re-read that cannot compare the resource drops the earlier introduced warning', async () => {
    // `undefined` from the read is the "no provider could read it back" outcome.
    const provider = providerReading(DRIFTED, { ...RECORDED, BatchSize: 11 }, undefined);
    mockRegistryGetProvider.mockReturnValue(provider);

    await runRevert();

    expect(provider.readCurrentState).toHaveBeenCalledTimes(3);
    expect(text(warnSpy)).toContain('cdkd could not verify it: no provider could read it back.');
    expect(text(warnSpy)).not.toContain('did not drift before the revert');
    expect(text(infoSpy)).toContain('Revert summary: 1 reverted, 1 not verified.');
  });

  it('a path that drifted before the revert and still differs is not reported as introduced', async () => {
    // Both drifted before; the revert targets both and AWS keeps BatchSize.
    const provider = providerReading(
      { ...DRIFTED, BatchSize: 11 },
      { ...RECORDED, BatchSize: 11 }
    );
    mockRegistryGetProvider.mockReturnValue(provider);

    await runRevert();

    expect(text(warnSpy)).not.toContain('did not drift before the revert');
    expect(text(errorSpy)).toContain('not applied by AWS');
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('a re-read that differs where nothing drifted before warns, after the waits', async () => {
    // Only MaximumRetryAttempts drifted; after the revert BatchSize differs.
    const provider = providerReading(DRIFTED, { ...RECORDED, BatchSize: 11 });
    mockRegistryGetProvider.mockReturnValue(provider);

    await runRevert();

    expect(provider.update).toHaveBeenCalledTimes(1);
    // The detection read, then three re-reads: an introduced path may lag.
    expect(provider.readCurrentState).toHaveBeenCalledTimes(4);
    expect(text(warnSpy)).toContain(
      `TestStack/Mapping (${TYPE}): reverted, but a re-read now differs from cdkd state at BatchSize, which did not drift before the revert.`
    );
    expect(text(errorSpy)).not.toContain('not applied by AWS');
    expect(text(infoSpy)).toContain(
      'Revert summary: 1 reverted, 1 differ where nothing drifted before.'
    );
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
