import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { setStdinIsTty } from '../../stdin-tty.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

const warnSpy = vi.hoisted(() => vi.fn());
const printAboveSpy = vi.hoisted(() => vi.fn((write: () => void) => write()));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));

vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: printAboveSpy,
  }),
}));

const readlineQuestion = vi.hoisted(() =>
  vi.fn<(prompt: string) => Promise<string>>(async () => await Promise.resolve('y'))
);
const readlineClose = vi.hoisted(() => vi.fn());
vi.mock('node:readline/promises', () => ({
  createInterface: vi.fn(() => ({
    question: readlineQuestion,
    close: readlineClose,
  })),
}));

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { CdkdError } from '../../../src/utils/error-handler.js';

const REGION = 'us-east-1';

function res(dependencies: string[] = [], extra: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys-id',
    resourceType: 'AWS::S3::Bucket',
    properties: {},
    attributes: {},
    dependencies,
    ...extra,
  };
}

// The default getState echoes the last makeState result for the under-lock re-read, so build each
// case's state with it.
let lastMadeState: StackState | undefined;

function makeState(
  resources: Record<string, ResourceState>,
  extra: Partial<StackState> = {}
): StackState {
  const state: StackState = {
    version: 8,
    stackName: 'TestStack',
    region: REGION,
    resources,
    outputs: {},
    lastModified: 1,
    ...extra,
  };
  lastMadeState = state;
  return state;
}

describe('runDestroyForStack graceful SIGINT (issue #816)', () => {
  const mockSaveState = vi.fn();
  const mockDeleteState = vi.fn();
  const mockProviderDelete = vi.fn();
  const mockAcquireLock = vi.fn();
  const mockReleaseLock = vi.fn();
  const mockRemoveStack = vi.fn();

  let capturedSigintHandlers: Array<() => void>;
  let onSpy: ReturnType<typeof vi.spyOn>;
  let removeListenerSpy: ReturnType<typeof vi.spyOn>;

  function makeCtx() {
    return {
      stateBackend: {
        saveState: mockSaveState,
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState: mockDeleteState,
        getState: vi.fn(async () =>
          lastMadeState ? { state: lastMadeState, etag: 'e' } : null
        ),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock: mockAcquireLock,
        releaseLock: mockReleaseLock,
      } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: mockProviderDelete } }),
      } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      skipConfirmation: true,
      exportIndexStore: { removeStack: mockRemoveStack } as never,
    };
  }

  function savedResourcesAt(callIndex: number): Record<string, ResourceState> {
    return (mockSaveState.mock.calls[callIndex]![2] as StackState).resources;
  }

  beforeEach(() => {
    mockSaveState.mockReset().mockResolvedValue('"etag"');
    mockDeleteState.mockReset().mockResolvedValue(undefined);
    mockProviderDelete.mockReset();
    mockAcquireLock.mockReset().mockResolvedValue(true);
    mockReleaseLock.mockReset();
    mockRemoveStack.mockReset().mockResolvedValue({ ok: true, heldIn: [] });
    warnSpy.mockReset();

    capturedSigintHandlers = [];
    const realOn = process.on.bind(process);
    const realRemove = process.removeListener.bind(process);
    onSpy = vi.spyOn(process, 'on').mockImplementation((event: string | symbol, handler: () => void) => {
      if (event === 'SIGINT') {
        capturedSigintHandlers.push(handler);
        return process;
      }
      return realOn(event as never, handler as never);
    }) as never;
    removeListenerSpy = vi
      .spyOn(process, 'removeListener')
      .mockImplementation((event: string | symbol, handler: () => void) => {
        if (event === 'SIGINT') {
          capturedSigintHandlers = capturedSigintHandlers.filter((h) => h !== handler);
          return process;
        }
        return realRemove(event as never, handler as never);
      }) as never;
  });

  afterEach(() => {
    onSpy.mockRestore();
    removeListenerSpy.mockRestore();
  });

  it('on first SIGINT: finishes the in-flight delete, schedules no new deletes, preserves trimmed state, releases lock, marks interrupted', async () => {
    const state = makeState({ A: res(), B: res(['A']) });

    let firstDeleteResolve: () => void = () => {};
    mockProviderDelete.mockImplementation((logicalId: string) => {
      if (logicalId === 'B') {
        return new Promise<void>((resolve) => {
          firstDeleteResolve = resolve;
          expect(capturedSigintHandlers.length).toBe(1);
          capturedSigintHandlers[0]!();
          resolve();
        });
      }
      return Promise.resolve();
    });

    const result = await runDestroyForStack('TestStack', state, makeCtx());
    void firstDeleteResolve;

    expect(mockProviderDelete).toHaveBeenCalledTimes(1);
    expect(mockProviderDelete).toHaveBeenCalledWith('B', expect.anything(), expect.anything(), expect.anything(), expect.anything());
    expect(result.deletedCount).toBe(1);
    expect(result.errorCount).toBe(0);
    expect(result.interrupted).toBe(true);

    expect(mockDeleteState).not.toHaveBeenCalled();
    expect(mockRemoveStack).toHaveBeenLastCalledWith('TestStack', REGION, {
      recordIs: 'cleared',
      rewriteIn: [REGION],
    });
    const lastSave = savedResourcesAt(mockSaveState.mock.calls.length - 1);
    expect(Object.keys(lastSave)).toEqual(['A']);

    expect(mockReleaseLock).toHaveBeenCalledTimes(1);
    expect(capturedSigintHandlers.length).toBe(0);

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('interrupted'));
  });

  it('on first SIGINT: sends no superseded delete scheduled after the draining level, and keeps its row (#7073)', async () => {
    const old = {
      logicalId: 'Replaced',
      supersededAt: 1,
      state: res(['A'], { physicalId: 'old-copy' }),
    };
    const state = makeState(
      { A: res(), B: res(['A']) },
      { supersededResources: [old] }
    );
    mockProviderDelete.mockImplementation((logicalId: string) => {
      if (logicalId === 'B') capturedSigintHandlers[0]!();
      return Promise.resolve();
    });

    const result = await runDestroyForStack('TestStack', state, makeCtx());

    expect(mockProviderDelete.mock.calls.map((call) => call[0])).toEqual(['B']);
    expect(result.interrupted).toBe(true);
    expect(mockDeleteState).not.toHaveBeenCalled();
    const lastSave = mockSaveState.mock.calls.at(-1)![2] as StackState;
    expect(lastSave.supersededResources).toEqual([old]);
  });

  it('the first SIGINT prints the drain notice through the live renderer', async () => {
    const state = makeState({ A: res() });
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(((() => true) as unknown) as typeof process.stderr.write);
    printAboveSpy.mockClear();
    mockProviderDelete.mockImplementation(() => {
      capturedSigintHandlers[0]!();
      return Promise.resolve();
    });

    let text = '';
    try {
      await runDestroyForStack('TestStack', state, makeCtx());
      text = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    } finally {
      stderrSpy.mockRestore();
    }

    expect(printAboveSpy).toHaveBeenCalledOnce();
    expect(text).toContain(
      'Interrupted — finishing in-flight deletes, then flushing state and releasing the lock'
    );
  });

  it('schedules no deletes in subsequent levels once draining (level-boundary gate)', async () => {
    const state = makeState({
      A: res(),
      B: res(['A']),
      C: res(['A']),
      D: res(['B', 'C']),
    });

    mockProviderDelete.mockImplementation((logicalId: string) => {
      if (logicalId === 'D') {
        capturedSigintHandlers[0]!();
      }
      return Promise.resolve();
    });

    const result = await runDestroyForStack('TestStack', state, makeCtx());

    expect(mockProviderDelete).toHaveBeenCalledTimes(1);
    expect(mockProviderDelete).toHaveBeenCalledWith('D', expect.anything(), expect.anything(), expect.anything(), expect.anything());
    expect(result.deletedCount).toBe(1);
    expect(result.interrupted).toBe(true);

    expect(mockDeleteState).not.toHaveBeenCalled();
    const lastSave = savedResourcesAt(mockSaveState.mock.calls.length - 1);
    expect(Object.keys(lastSave).sort()).toEqual(['A', 'B', 'C']);
  });

  it('a second SIGINT force-quits via process.exit(130), prints the recovery command, and attempts a best-effort lock release', async () => {
    const state = makeState({ A: res() });
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(((() => undefined) as unknown) as typeof process.exit);
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(((() => true) as unknown) as typeof process.stderr.write);

    mockReleaseLock.mockResolvedValue(undefined);
    mockProviderDelete.mockImplementation(() => {
      capturedSigintHandlers[0]!();
      capturedSigintHandlers[0]!();
      return Promise.resolve();
    });

    await runDestroyForStack('TestStack', state, makeCtx());

    expect(exitSpy).toHaveBeenCalledWith(130);

    const stderrText = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(stderrText).toContain('Force-quit: stack lock may not be released');
    expect(stderrText).toContain('cdkd force-unlock TestStack');

    expect(mockReleaseLock).toHaveBeenCalledWith('TestStack', REGION);

    exitSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  it('the SIGINT listener is removed after a normal (uninterrupted) completion', async () => {
    const state = makeState({ A: res(), B: res(['A']) });
    mockProviderDelete.mockResolvedValue(undefined);

    const result = await runDestroyForStack('TestStack', state, makeCtx());

    expect(result.interrupted).toBe(false);
    expect(result.deletedCount).toBe(2);
    expect(mockDeleteState).toHaveBeenCalledTimes(1);
    expect(capturedSigintHandlers.length).toBe(0);
  });

  it('does NOT report interrupted when the signal lands after the state was DELETED', async () => {
    const state = makeState({ A: res() });
    mockProviderDelete.mockResolvedValue(undefined);
    mockDeleteState.mockImplementation(async () => {
      capturedSigintHandlers[0]!();
    });

    const result = await runDestroyForStack('TestStack', state, makeCtx());

    expect(mockProviderDelete).toHaveBeenCalledTimes(1);
    expect(mockDeleteState).toHaveBeenCalledTimes(1);
    expect(result.deletedCount).toBe(1);
    expect(result.errorCount).toBe(0);
    expect(result.interrupted).toBe(false);
  });

  it('DOES re-sync a tail signal when the stack left work behind', async () => {
    const state = makeState({ A: res(), B: res(['A']) });
    mockProviderDelete.mockImplementation((logicalId: string) =>
      logicalId === 'B' ? Promise.reject(new Error('delete blew up')) : Promise.resolve()
    );
    mockReleaseLock.mockImplementation(async () => {
      capturedSigintHandlers[0]!();
    });

    const result = await runDestroyForStack('TestStack', state, makeCtx());

    expect(result.errorCount).toBe(1);
    expect(mockDeleteState).not.toHaveBeenCalled();
    expect(result.interrupted).toBe(true);
  });

  it('removes the SIGINT listener via process.removeListener in the finally', async () => {
    const state = makeState({ A: res() });
    mockProviderDelete.mockResolvedValue(undefined);

    await runDestroyForStack('TestStack', state, makeCtx());

    expect(removeListenerSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
    expect(capturedSigintHandlers.length).toBe(0);
  });
});

describe('runDestroyForStack non-interactive confirmation (issue #2259)', () => {
  const mockSaveState = vi.fn();
  const mockDeleteState = vi.fn();
  const mockProviderDelete = vi.fn();
  const mockAcquireLock = vi.fn();
  const mockReleaseLock = vi.fn();
  const mockRemoveStack = vi.fn();

  let originalIsTTY: boolean | undefined;

  function makeConfirmCtx(skipConfirmation: boolean) {
    return {
      stateBackend: {
        saveState: mockSaveState,
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState: mockDeleteState,
        getState: vi.fn(async () =>
          lastMadeState ? { state: lastMadeState, etag: 'e' } : null
        ),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock: mockAcquireLock,
        releaseLock: mockReleaseLock,
      } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: mockProviderDelete } }),
      } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      skipConfirmation,
      exportIndexStore: { removeStack: mockRemoveStack } as never,
    };
  }

  beforeEach(() => {
    originalIsTTY = process.stdin.isTTY;
    mockSaveState.mockReset().mockResolvedValue('"etag"');
    mockDeleteState.mockReset().mockResolvedValue(undefined);
    mockProviderDelete.mockReset().mockResolvedValue(undefined);
    mockAcquireLock.mockReset().mockResolvedValue(true);
    mockReleaseLock.mockReset().mockResolvedValue(undefined);
    mockRemoveStack.mockReset().mockResolvedValue({ ok: true, heldIn: [] });
    readlineQuestion.mockReset().mockResolvedValue('y');
    readlineClose.mockReset();
  });

  afterEach(() => {
    setStdinIsTty(originalIsTTY);
  });

  it(
    'REFUSES on a non-TTY stdin instead of hanging on a question that never settles',
    async () => {
      setStdinIsTty(undefined);
      // Never settles, like an EOF stdin: without the guard this case hangs, and the per-case
      // timeout is what fails it.
      readlineQuestion.mockImplementation(async () => await new Promise<string>(() => {}));

      await expect(
        runDestroyForStack('TestStack', makeState({ A: res() }), makeConfirmCtx(false))
      ).rejects.toThrow(/cannot run in a non-interactive environment/);

      expect(readlineQuestion).not.toHaveBeenCalled();
      expect(mockAcquireLock).not.toHaveBeenCalled();
      expect(mockProviderDelete).not.toHaveBeenCalled();
      expect(mockDeleteState).not.toHaveBeenCalled();
    },
    5000
  );

  it('READS other stacks before refusing, but locks and deletes nothing', async () => {
    // Non-empty `outputs` is needed to trigger the strong-reference scan that reads other stacks.
    const ctx = makeConfirmCtx(false);
    const listStacks = ctx.stateBackend.listStacks as unknown as ReturnType<typeof vi.fn>;
    const state = makeState({ A: res() });
    (state as unknown as { outputs: Record<string, unknown> }).outputs = { Out: 'v' };

    await expect(runDestroyForStack('TestStack', state, ctx)).rejects.toMatchObject({
      code: 'NON_INTERACTIVE_CONFIRM',
    });

    expect(listStacks).toHaveBeenCalled();
    expect(mockAcquireLock).not.toHaveBeenCalled();
    expect(mockDeleteState).not.toHaveBeenCalled();
  });


  it('throws CdkdError with the NON_INTERACTIVE_CONFIRM code so CI can branch on it', async () => {
    setStdinIsTty(undefined);

    const error = await runDestroyForStack(
      'TestStack',
      makeState({ A: res() }),
      makeConfirmCtx(false)
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(CdkdError);
    expect((error as CdkdError).code).toBe('NON_INTERACTIVE_CONFIRM');
  });

  it('names --yes and the stack in the refusal, since that is the way through', async () => {
    setStdinIsTty(undefined);

    const error = await runDestroyForStack(
      'TestStack',
      makeState({ A: res() }),
      makeConfirmCtx(false)
    ).catch((e: unknown) => e);

    const message = (error as Error).message;
    expect(message).toContain('--yes');
    expect(message).toContain('TestStack');
  });

  it('still prompts, and still destroys, when stdin IS a TTY', async () => {
    setStdinIsTty(true);
    readlineQuestion.mockResolvedValue('y');

    const result = await runDestroyForStack(
      'TestStack',
      makeState({ A: res() }),
      makeConfirmCtx(false)
    );

    expect(readlineQuestion).toHaveBeenCalledTimes(1);
    expect(String(readlineQuestion.mock.calls[0]?.[0])).toContain('destroy stack TestStack and');
    expect(readlineClose).toHaveBeenCalled();
    expect(result.cancelled).toBe(false);
    expect(result.deletedCount).toBe(1);
    expect(mockProviderDelete).toHaveBeenCalledTimes(1);
  });

  it('renders a planted stack name inert in both prompts and the refusal (issue #3811)', async () => {
    // U+200B survives `displaySafe`, so it pins the use of `displayStackName`.
    const planted = 'Evil\x1b[2J\r\nStack\u2028\u202e\u200b';
    const bad = ['\x1b', '\r', '\n', '\u2028', '\u202e', '\u200b'];
    setStdinIsTty(true);
    readlineQuestion.mockResolvedValue('n');
    for (const removeProtection of [false, true]) {
      readlineQuestion.mockClear();
      await runDestroyForStack(planted, makeState({ A: res() }), {
        ...makeConfirmCtx(false),
        removeProtection,
      });
      const prompt = String(readlineQuestion.mock.calls[0]?.[0]);
      expect(prompt.includes('REMOVING DELETION PROTECTION')).toBe(removeProtection);
      expect(prompt).toContain('"Evil [2J  Stack"');
      // slice(1): the prompt's own leading newline is allowed.
      for (const b of bad) expect(prompt.slice(1)).not.toContain(b);
    }

    setStdinIsTty(undefined);
    const error = await runDestroyForStack(
      planted,
      makeState({ A: res() }),
      makeConfirmCtx(false)
    ).catch((e: unknown) => e);
    const message = (error as Error).message;
    expect(message).toContain('"Evil [2J  Stack"');
    for (const b of bad) expect(message).not.toContain(b);
  });

  it('a TTY user answering "n" still cancels, and destroys nothing', async () => {
    setStdinIsTty(true);
    readlineQuestion.mockResolvedValue('n');

    const result = await runDestroyForStack(
      'TestStack',
      makeState({ A: res() }),
      makeConfirmCtx(false)
    );

    expect(result.cancelled).toBe(true);
    expect(mockProviderDelete).not.toHaveBeenCalled();
    expect(mockAcquireLock).not.toHaveBeenCalled();
  });

  it('does not consult stdin at all under --yes / --force, even on a non-TTY', async () => {
    setStdinIsTty(undefined);
    readlineQuestion.mockImplementation(async () => await new Promise<string>(() => {}));

    const result = await runDestroyForStack(
      'TestStack',
      makeState({ A: res() }),
      makeConfirmCtx(true)
    );

    expect(readlineQuestion).not.toHaveBeenCalled();
    expect(result.cancelled).toBe(false);
    expect(result.deletedCount).toBe(1);
  });
});
