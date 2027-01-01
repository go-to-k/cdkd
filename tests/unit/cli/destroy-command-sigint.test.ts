import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import type { AssemblyStack } from '../../../src/synthesis/assembly-reader.js';

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
  resolveApp: vi.fn(() => 'fake-app-cmd'),
}));

vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));

vi.mock('../../../src/utils/role-arn.js', () => ({
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));

const mockListStacks = vi.fn<() => Promise<{ stackName: string; region?: string }[]>>();
const mockGetState =
  vi.fn<
    (stackName: string, region?: string) => Promise<{ state: StackState; etag: string } | null>
  >();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    listStacks: mockListStacks,
    getState: mockGetState,
    verifyBucketExists: vi.fn(async () => undefined),
  })),
}));

vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn().mockResolvedValue(true),
    releaseLock: vi.fn(),
  })),
}));

vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    setCustomResourceResponseBucket: vi.fn(),
    getProvider: vi.fn(),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const mockRunDestroyForStack = vi.hoisted(() => vi.fn());
vi.mock('../../../src/cli/commands/destroy-runner.js', () => ({
  runDestroyForStack: mockRunDestroyForStack,
}));

/** `finalize` runs after the runner drops its SIGINT listener, so cases deliver the signal from it. */
const finalizeHooks = vi.hoisted(() => new Map<string, () => void>());
const recordedRunEvents = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const startedRecorders = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: vi.fn(({ stackName }: { stackName: string }) => {
    startedRecorders.push(stackName);
    return {
      record: (event: Record<string, unknown>) => {
        recordedRunEvents.push(event);
      },
      finalize: vi.fn(async () => {
        finalizeHooks.get(stackName)?.();
      }),
    };
  }),
  recordRunFailed: vi.fn(),
  recordRunOutcome: vi.fn(),
}));

const mockPruneRuns = vi.hoisted(() => vi.fn());
vi.mock('../../../src/state/deployment-events-store.js', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../../../src/state/deployment-events-store.js')
  >();
  return {
    ...actual,
    DeploymentEventsReader: vi.fn(() => ({ pruneRuns: mockPruneRuns })),
  };
});

const forwardOverride = vi.hoisted(() => ({ fn: undefined as (() => () => void) | undefined }));
vi.mock('../../../src/utils/interrupt-signals.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/interrupt-signals.js')>();
  return {
    ...actual,
    // Must delegate to the real forwarder by default: the SIGTERM case needs the genuine
    // re-emission as SIGINT.
    forwardSigtermToSigint: (): (() => void) =>
      forwardOverride.fn ? forwardOverride.fn() : actual.forwardSigtermToSigint(),
  };
});

const mockSynthesize = vi.hoisted(() => vi.fn());
vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({ synthesize: mockSynthesize })),
}));

import { createDestroyCommand } from '../../../src/cli/commands/destroy.js';

function makeStackState(stackName: string, region = 'us-east-1'): StackState {
  return {
    version: 8,
    stackName,
    region,
    resources: {
      Bucket: {
        physicalId: `${stackName.toLowerCase()}-bucket`,
        resourceType: 'AWS::S3::Bucket',
        properties: {},
      },
    },
    outputs: {},
    lastModified: 0,
  };
}

function makeStackInfo(stackName: string, region = 'us-east-1'): AssemblyStack {
  return {
    stackName,
    displayName: stackName,
    artifactId: stackName,
    template: { Resources: {} },
    dependencyNames: [], dependencyIds: [],
    region,
  };
}

function cleanRunResult(): Record<string, unknown> {
  return {
    errorCount: 0,
    skippedCount: 0,
    deletedCount: 1,
    interrupted: false,
  };
}

/**
 * The mock must register a SIGINT listener, or the command takes the `process.exit(130)` path
 * instead.
 */
async function emptyStateRunTakingASignal(): Promise<Record<string, unknown>> {
  const drain = vi.fn();
  process.on('SIGINT', drain);
  try {
    process.emit('SIGINT', 'SIGINT');
  } finally {
    process.removeListener('SIGINT', drain);
  }
  return { ...cleanRunResult(), deletedCount: 0, skippedEmpty: true };
}

function silenceStd(): () => void {
  const outw = process.stdout.write.bind(process.stdout);
  const errw = process.stderr.write.bind(process.stderr);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  return () => {
    process.stdout.write = outw;
    process.stderr.write = errw;
  };
}

async function runDestroy(args: string[]): Promise<void> {
  const restore = silenceStd();
  try {
    const cmd = createDestroyCommand();
    cmd.exitOverride();
    await cmd.parseAsync(args, { from: 'user' });
  } finally {
    restore();
  }
}

const STACKS = ['StackA', 'StackB'];

describe('cdkd destroy --all: a Ctrl-C between stacks stops the run (issue #2117)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    finalizeHooks.clear();
    recordedRunEvents.length = 0;
    startedRecorders.length = 0;
    mockSynthesize.mockResolvedValue({ stacks: STACKS.map((s) => makeStackInfo(s)) });
    mockListStacks.mockResolvedValue(STACKS.map((s) => ({ stackName: s, region: 'us-east-1' })));
    mockGetState.mockImplementation(async (stackName: string) => ({
      state: makeStackState(stackName),
      etag: 'etag',
    }));
    mockRunDestroyForStack.mockResolvedValue(cleanRunResult());
    mockPruneRuns.mockResolvedValue({ deletedRunIds: [], indexDeleted: false });
    forwardOverride.fn = undefined;
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit-mock');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it('does not dispatch the next stack when the signal lands after the first stack returned', async () => {
    finalizeHooks.set('StackA', () => {
      process.emit('SIGINT', 'SIGINT');
    });

    await expect(runDestroy(['--all', '--yes'])).rejects.toThrow();

    const dispatched = mockRunDestroyForStack.mock.calls.map((c) => c[0] as string);
    expect(dispatched).toEqual(['StackA']);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('still reports a clean multi-stack run when NO signal arrives', async () => {
    await runDestroy(['--all', '--yes']);

    expect(mockRunDestroyForStack.mock.calls.map((c) => c[0] as string)).toEqual([
      'StackA',
      'StackB',
    ]);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('still honours the runner-reported interrupt, which was the only channel before', async () => {
    mockRunDestroyForStack.mockResolvedValueOnce({ ...cleanRunResult(), interrupted: true });

    await expect(runDestroy(['--all', '--yes'])).rejects.toThrow();

    expect(mockRunDestroyForStack.mock.calls.map((c) => c[0] as string)).toEqual(['StackA']);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('stops before the FIRST stack when the signal precedes it', async () => {
    mockGetState.mockImplementationOnce(async (stackName: string) => {
      process.emit('SIGINT', 'SIGINT');
      return { state: makeStackState(stackName), etag: 'etag' };
    });

    await expect(runDestroy(['--all', '--yes'])).rejects.toThrow();

    expect(mockRunDestroyForStack).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(2);

    expect(startedRecorders).toEqual([]);
  });

  it('brackets the per-stack destroy, so a second Ctrl-C is the RUNNER\'s to escalate', async () => {
    // The mocked runner must register a SIGINT listener, as the real one does, or a second signal
    // force-quits.
    const runnerHandler = vi.fn();
    mockRunDestroyForStack.mockImplementationOnce(async () => {
      process.on('SIGINT', runnerHandler);
      try {
        process.emit('SIGINT', 'SIGINT');
        process.emit('SIGINT', 'SIGINT');
      } finally {
        process.removeListener('SIGINT', runnerHandler);
      }
      return cleanRunResult();
    });

    await expect(runDestroy(['--all', '--yes'])).rejects.toThrow();

    expect(runnerHandler).toHaveBeenCalledTimes(2);
    expect(exitSpy).not.toHaveBeenCalledWith(130);
    expect(mockRunDestroyForStack.mock.calls.map((c) => c[0] as string)).toEqual(['StackA']);
  });

  it('does NOT purge the event history of a stack the runner reported interrupted', async () => {
    mockRunDestroyForStack.mockResolvedValueOnce({ ...cleanRunResult(), interrupted: true });

    await expect(runDestroy(['--all', '--yes', '--purge-events'])).rejects.toThrow();

    expect(mockPruneRuns).not.toHaveBeenCalled();
    expect(mockRunDestroyForStack.mock.calls.map((c) => c[0] as string)).toEqual(['StackA']);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('DOES purge when the signal lands in the TAIL of a run that destroyed everything', async () => {
    finalizeHooks.set('StackB', () => {
      process.emit('SIGINT', 'SIGINT');
    });

    await runDestroy(['--all', '--yes', '--purge-events']);

    expect(mockPruneRuns).toHaveBeenCalledTimes(2);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('does NOT purge the event history of a stack the user DECLINED', async () => {
    mockRunDestroyForStack.mockResolvedValue({
      ...cleanRunResult(),
      deletedCount: 0,
      cancelled: true,
    });

    await runDestroy(['--all', '--yes', '--purge-events']);

    expect(mockPruneRuns).not.toHaveBeenCalled();
    expect(mockRunDestroyForStack.mock.calls.map((c) => c[0] as string)).toEqual([
      'StackA',
      'StackB',
    ]);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('DOES purge a stack that was NOT declined, so the case above is not vacuous', async () => {
    mockRunDestroyForStack.mockResolvedValue({
      ...cleanRunResult(),
      deletedCount: 0,
      cancelled: false,
    });

    await runDestroy(['--all', '--yes', '--purge-events']);

    expect(mockPruneRuns).toHaveBeenCalledTimes(2);
  });

  it('DOES purge when the run is clean, so the case above is not vacuous', async () => {
    await runDestroy(['--all', '--yes', '--purge-events']);

    expect(mockPruneRuns).toHaveBeenCalledTimes(2);
  });

  it('stops on a SIGTERM, the CI-cancellation path (issue #1342)', async () => {
    finalizeHooks.set('StackA', () => {
      process.emit('SIGTERM', 'SIGTERM');
    });

    await expect(runDestroy(['--all', '--yes'])).rejects.toThrow();

    expect(mockRunDestroyForStack.mock.calls.map((c) => c[0] as string)).toEqual(['StackA']);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('leaves no SIGINT listener behind after the command finishes', async () => {
    const before = process.listenerCount('SIGINT');
    await runDestroy(['--all', '--yes']);
    expect(process.listenerCount('SIGINT')).toBe(before);
  });

  it('still stops --all after an EMPTY-STATE stack took a Ctrl-C', async () => {
    mockRunDestroyForStack.mockImplementationOnce(emptyStateRunTakingASignal);

    await expect(runDestroy(['--all', '--yes'])).rejects.toThrow();

    expect(mockRunDestroyForStack.mock.calls.map((c) => c[0] as string)).toEqual(['StackA']);
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(exitSpy).not.toHaveBeenCalledWith(130);
  });

  it('exits 0 when the ONLY stack was empty-state and took a Ctrl-C', async () => {
    mockSynthesize.mockResolvedValue({ stacks: [makeStackInfo('StackA')] });
    mockListStacks.mockResolvedValue([{ stackName: 'StackA', region: 'us-east-1' }]);
    mockRunDestroyForStack.mockImplementationOnce(emptyStateRunTakingASignal);

    await runDestroy(['StackA', '--yes']);

    expect(mockRunDestroyForStack.mock.calls.map((c) => c[0] as string)).toEqual(['StackA']);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('exits 0 when the signal lands in the TAIL of a run that destroyed everything', async () => {
    finalizeHooks.set('StackB', () => {
      process.emit('SIGINT', 'SIGINT');
    });

    await runDestroy(['--all', '--yes']);

    expect(mockRunDestroyForStack.mock.calls.map((c) => c[0] as string)).toEqual([
      'StackA',
      'StackB',
    ]);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('still exits 2 when the tail signal follows a stack that was NOT reached', async () => {
    finalizeHooks.set('StackA', () => {
      process.emit('SIGINT', 'SIGINT');
    });

    await expect(runDestroy(['--all', '--yes'])).rejects.toThrow();

    expect(mockRunDestroyForStack.mock.calls.map((c) => c[0] as string)).toEqual(['StackA']);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('exits 2 when the signal precedes the ONLY stack, which no index test can see', async () => {
    mockSynthesize.mockResolvedValue({ stacks: [makeStackInfo('StackA')] });
    mockListStacks.mockResolvedValue([{ stackName: 'StackA', region: 'us-east-1' }]);
    mockGetState.mockImplementationOnce(async (stackName: string) => {
      process.emit('SIGINT', 'SIGINT');
      return { state: makeStackState(stackName), etag: 'etag' };
    });

    await expect(runDestroy(['--all', '--yes'])).rejects.toThrow();

    expect(mockRunDestroyForStack).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(startedRecorders).toEqual([]);
  });

  it('exits 0 on a tail signal when a remaining APP stack has no state record', async () => {
    mockSynthesize.mockResolvedValue({ stacks: STACKS.map((s) => makeStackInfo(s)) });
    mockListStacks.mockResolvedValue([{ stackName: 'StackA', region: 'us-east-1' }]);
    finalizeHooks.set('StackA', () => {
      process.emit('SIGINT', 'SIGINT');
    });

    await runDestroy(['--all', '--yes']);

    expect(mockRunDestroyForStack.mock.calls.map((c) => c[0] as string)).toEqual(['StackA']);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('disposes the watch when the SIGTERM forwarder throws, so no listener leaks', async () => {
    const before = process.listenerCount('SIGINT');
    forwardOverride.fn = () => {
      throw new Error('SIGTERM forwarder blew up');
    };

    await expect(runDestroy(['--all', '--yes'])).rejects.toThrow();

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(process.listenerCount('SIGINT')).toBe(before);
    expect(mockRunDestroyForStack).not.toHaveBeenCalled();
  });
});
