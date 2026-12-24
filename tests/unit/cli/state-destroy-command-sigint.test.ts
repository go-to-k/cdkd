import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import type { StackStateRef } from '../../../src/state/s3-state-backend.js';

const loggerMocks = vi.hoisted(() => ({
  setLevel: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    ...loggerMocks,
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: vi.fn(),
}));

const mockListStacks = vi.fn<() => Promise<StackStateRef[]>>();
const mockGetState =
  vi.fn<(stackName: string) => Promise<{ state: StackState; etag: string } | null>>();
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

const openedRecorderStacks = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/state/deployment-events-store.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/state/deployment-events-store.js')>();
  class FakeDeploymentEventsStore {
    readonly cdkdVersion = '0.0.0-test';
    constructor(_backend: unknown, options: { stackName: string }) {
      openedRecorderStacks.push(options.stackName);
    }
    record(): void {}
    async finalize(): Promise<void> {}
  }
  return { ...actual, DeploymentEventsStore: FakeDeploymentEventsStore };
});

const forwardOverride = vi.hoisted(() => ({ fn: undefined as (() => () => void) | undefined }));
vi.mock('../../../src/utils/interrupt-signals.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/interrupt-signals.js')>();
  return {
    ...actual,
    forwardSigtermToSigint: (): (() => void) =>
      forwardOverride.fn ? forwardOverride.fn() : actual.forwardSigtermToSigint(),
  };
});

import { createStateCommand } from '../../../src/cli/commands/state.js';

const STACKS = ['StackA', 'StackB'];
const REGION = 'us-east-1';

function makeStackState(stackName: string): StackState {
  return {
    version: 8,
    stackName,
    region: REGION,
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

function cleanRunResult(): Record<string, unknown> {
  return {
    stackName: '',
    cancelled: false,
    skippedEmpty: false,
    deletedCount: 1,
    retainedCount: 0,
    skippedCount: 0,
    errorCount: 0,
    interrupted: false,
  };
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

async function runStateDestroy(args: string[]): Promise<void> {
  const restore = silenceStd();
  try {
    const stateCmd = createStateCommand();
    stateCmd.exitOverride();
    stateCmd.commands.forEach((sub) => sub.exitOverride());
    await stateCmd.parseAsync(args, { from: 'user' });
  } finally {
    restore();
  }
}

/**
 * Register a listener as the real runner does, or the command watch force-quits and tests the
 * wrong branch.
 */
function runnerTailEmitsSignal(): void {
  mockRunDestroyForStack.mockImplementationOnce(async () => {
    const runnerHandler = (): void => {};
    process.on('SIGINT', runnerHandler);
    try {
      process.emit('SIGINT', 'SIGINT');
    } finally {
      process.removeListener('SIGINT', runnerHandler);
    }
    return cleanRunResult();
  });
}

describe('cdkd state destroy <stacks...>: a Ctrl-C the runner never reported stops the run (issue #2117)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    openedRecorderStacks.length = 0;
    mockListStacks.mockResolvedValue(STACKS.map((s) => ({ stackName: s, region: REGION })));
    mockGetState.mockImplementation(async (stackName: string) => ({
      state: makeStackState(stackName),
      etag: 'etag',
    }));
    mockRunDestroyForStack.mockResolvedValue(cleanRunResult());
    forwardOverride.fn = undefined;
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit-mock');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it('does not dispatch the next stack when the signal lands in the runner tail', async () => {
    runnerTailEmitsSignal();

    await expect(runStateDestroy(['destroy', ...STACKS, '--yes'])).rejects.toThrow();

    const dispatched = mockRunDestroyForStack.mock.calls.map((c) => c[0] as string);
    expect(dispatched).toEqual(['StackA']);
    expect(dispatched).not.toContain('StackB');
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('walks every stack when NO signal arrives', async () => {
    await runStateDestroy(['destroy', ...STACKS, '--yes']);

    expect(mockRunDestroyForStack.mock.calls.map((c) => c[0] as string)).toEqual([
      'StackA',
      'StackB',
    ]);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('still honours a runner-reported interrupt', async () => {
    mockRunDestroyForStack.mockResolvedValueOnce({ ...cleanRunResult(), interrupted: true });

    await expect(runStateDestroy(['destroy', ...STACKS, '--yes'])).rejects.toThrow();

    expect(mockRunDestroyForStack.mock.calls.map((c) => c[0] as string)).toEqual(['StackA']);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('stops before the FIRST stack when the signal precedes dispatch', async () => {
    mockGetState.mockImplementationOnce(async (stackName: string) => {
      process.emit('SIGINT', 'SIGINT');
      return { state: makeStackState(stackName), etag: 'etag' };
    });

    await expect(runStateDestroy(['destroy', ...STACKS, '--yes'])).rejects.toThrow();

    expect(mockRunDestroyForStack).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(openedRecorderStacks).toEqual([]);
  });

  /**
   * Only a legacy (region-less) ref beside a regional one gives the per-region loop more than one
   * target.
   */
  function twoTargetRefs(): void {
    mockListStacks.mockResolvedValue([
      { stackName: 'StackA', region: REGION },
      { stackName: 'StackA' } as StackStateRef,
    ]);
  }

  it('stops the per-REGION inner loop, not just the outer stack loop', async () => {
    twoTargetRefs();
    runnerTailEmitsSignal();

    await expect(
      runStateDestroy(['destroy', 'StackA', '--yes', '--stack-region', REGION])
    ).rejects.toThrow();

    expect(mockRunDestroyForStack).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('walks BOTH targets of a stack when no signal arrives', async () => {
    twoTargetRefs();

    await runStateDestroy(['destroy', 'StackA', '--yes', '--stack-region', REGION]);

    expect(mockRunDestroyForStack).toHaveBeenCalledTimes(2);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('reads no further state after the interrupt, and announces no stack it will not touch', async () => {
    runnerTailEmitsSignal();

    await expect(runStateDestroy(['destroy', ...STACKS, '--yes'])).rejects.toThrow();

    // The consumer-first ordering reads every named record read-only before the first destroy.
    const read = mockGetState.mock.calls
      .filter((c) => ((c as unknown[])[2] as { readOnly?: boolean } | undefined)?.readOnly !== true)
      .map((c) => c[0] as string);
    expect(read).toEqual(['StackA']);
    const announced = loggerMocks.info.mock.calls
      .map((c) => String(c[0]))
      .filter((line) => line.includes('Preparing to destroy stack'));
    expect(announced).toHaveLength(1);
    expect(announced[0]).toContain('StackA');
  });

  it('reads no further TARGET of the same stack after the interrupt', async () => {
    twoTargetRefs();
    runnerTailEmitsSignal();

    await expect(
      runStateDestroy(['destroy', 'StackA', '--yes', '--stack-region', REGION])
    ).rejects.toThrow();

    expect(mockGetState).toHaveBeenCalledTimes(1);
  });

  it('leaves no SIGINT listener behind after the command finishes', async () => {
    const before = process.listenerCount('SIGINT');
    await runStateDestroy(['destroy', ...STACKS, '--yes']);
    expect(process.listenerCount('SIGINT')).toBe(before);
  });

  it("brackets the per-stack destroy, so a second Ctrl-C is the RUNNER's to escalate", async () => {
    // The mocked runner must register a listener: the watch defers only while a graceful owner is
    // armed.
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

    await expect(runStateDestroy(['destroy', ...STACKS, '--yes'])).rejects.toThrow();

    expect(runnerHandler).toHaveBeenCalledTimes(2);
    expect(exitSpy).not.toHaveBeenCalledWith(130);
    expect(mockRunDestroyForStack.mock.calls.map((c) => c[0] as string)).toEqual(['StackA']);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('exits 0 when the signal lands in the TAIL of a run that destroyed everything', async () => {
    mockRunDestroyForStack.mockImplementation(async (name: string) => {
      if (name === 'StackB') {
        const runnerHandler = (): void => {};
        process.on('SIGINT', runnerHandler);
        try {
          process.emit('SIGINT', 'SIGINT');
        } finally {
          process.removeListener('SIGINT', runnerHandler);
        }
      }
      return cleanRunResult();
    });

    await runStateDestroy(['destroy', ...STACKS, '--yes']);

    expect(mockRunDestroyForStack.mock.calls.map((c) => c[0] as string)).toEqual([
      'StackA',
      'StackB',
    ]);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('exits 2 when the signal precedes the ONLY stack, which no later guard covers', async () => {
    // One stack only: with two, the outer-loop guard masks a missing pre-dispatch guard.
    mockListStacks.mockResolvedValue([{ stackName: 'StackA', region: REGION }]);
    mockGetState.mockImplementationOnce(async (stackName: string) => {
      process.emit('SIGINT', 'SIGINT');
      return { state: makeStackState(stackName), etag: 'etag' };
    });

    await expect(runStateDestroy(['destroy', 'StackA', '--yes'])).rejects.toThrow();

    expect(mockRunDestroyForStack).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('exits 0 when every REMAINING stack would have been region-skipped anyway', async () => {
    mockListStacks.mockResolvedValue([
      { stackName: 'StackA', region: REGION },
      { stackName: 'StackB', region: 'eu-west-1' },
    ]);
    runnerTailEmitsSignal();

    await runStateDestroy(['destroy', ...STACKS, '--yes', '--stack-region', REGION]);

    expect(mockRunDestroyForStack.mock.calls.map((c) => c[0] as string)).toEqual(['StackA']);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('still exits 2 when a remaining stack DOES match --stack-region', async () => {
    runnerTailEmitsSignal();

    await expect(
      runStateDestroy(['destroy', ...STACKS, '--yes', '--stack-region', REGION])
    ).rejects.toThrow();

    expect(mockRunDestroyForStack.mock.calls.map((c) => c[0] as string)).toEqual(['StackA']);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('disposes the watch when the SIGTERM forwarder throws, so no listener leaks', async () => {
    const before = process.listenerCount('SIGINT');
    forwardOverride.fn = () => {
      throw new Error('SIGTERM forwarder blew up');
    };

    await expect(runStateDestroy(['destroy', ...STACKS, '--yes'])).rejects.toThrow();

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(process.listenerCount('SIGINT')).toBe(before);
    expect(mockRunDestroyForStack).not.toHaveBeenCalled();
  });
});
