import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

const logs = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...logs, child: () => logs }),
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
vi.mock('../../../src/utils/live-renderer.js', () => {
  const renderer = {
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  };
  return { getLiveRenderer: () => renderer };
});

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { getLiveRenderer } from '../../../src/utils/live-renderer.js';
import { InterruptedWaitError } from '../../../src/provisioning/interrupt-watch.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const REGION = 'us-east-1';

/**
 * The logical id deliberately contains `NotFoundException`, an already-deleted needle of the
 * classifier.
 */
const NEEDLE_LOGICAL_ID = 'HandleNotFoundException';

function makeState(logicalId: string): StackState {
  const resource: ResourceState = {
    physicalId: 'phys-id',
    resourceType: 'AWS::DynamoDB::Table',
    properties: {},
    attributes: {},
    dependencies: [],
  };
  return {
    version: 8,
    stackName: 'TestStack',
    region: REGION,
    resources: { [logicalId]: resource },
    outputs: {},
    lastModified: 1,
  };
}

function makeCtx(mockProviderDelete: ReturnType<typeof vi.fn>, current: StackState = makeState('Table')) {
  const saveState = vi.fn().mockResolvedValue('"etag"');
  const deleteState = vi.fn().mockResolvedValue(undefined);
  return {
    saveState,
    deleteState,
    ctx: {
      stateBackend: {
        saveState,
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState,
        getState: vi.fn().mockResolvedValue({ state: current, etag: 'e' }),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn(),
      } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: mockProviderDelete } }),
      } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
      skipConfirmation: true,
    },
  };
}

describe('runDestroyForStack releases the lock BEFORE unregistering its SIGINT handler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function ctxObservingRelease(): {
    ctx: ReturnType<typeof makeCtx>['ctx'];
    listenersDuringRelease: () => readonly unknown[];
    releaseLock: ReturnType<typeof vi.fn>;
  } {
    let observed: readonly unknown[] = [];
    const releaseLock = vi.fn().mockImplementation(() => {
      observed = [...process.listeners('SIGINT')];
      return Promise.resolve(undefined);
    });
    const base = makeCtx(vi.fn().mockResolvedValue(undefined));
    return {
      ctx: {
        ...base.ctx,
        lockManager: {
          acquireLock: vi.fn().mockResolvedValue(true),
          releaseLock,
        } as unknown as LockManager,
      },
      listenersDuringRelease: () => observed,
      releaseLock,
    };
  }

  it('keeps its handler armed for the whole release round-trip', async () => {
    const before = process.listeners('SIGINT');
    const { ctx, listenersDuringRelease, releaseLock } = ctxObservingRelease();

    await runDestroyForStack('TestStack', makeState('Table'), ctx);

    expect(releaseLock).toHaveBeenCalledOnce();
    const during = listenersDuringRelease();
    expect(during.length).toBe(before.length + 1);
  });

  it('a FAILING release warns instead of failing the destroy (issue #2168)', async () => {
    const mockProviderDelete = vi.fn().mockResolvedValue(undefined);
    const { ctx, deleteState } = makeCtx(mockProviderDelete);
    const releaseLock = vi.fn().mockRejectedValue(new Error('SlowDown'));
    (ctx.lockManager as unknown as { releaseLock: unknown }).releaseLock = releaseLock;

    const result = await runDestroyForStack('TestStack', makeState('Table'), ctx);

    expect(releaseLock).toHaveBeenCalledOnce();
    expect(result.errorCount).toBe(0);
    expect(result.interrupted).toBe(false);
    expect(mockProviderDelete).toHaveBeenCalledOnce();
    expect(deleteState).toHaveBeenCalled();
  });

  it('...and removes it once the release has resolved', async () => {
    const before = process.listeners('SIGINT');
    const { ctx } = ctxObservingRelease();

    await runDestroyForStack('TestStack', makeState('Table'), ctx);

    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('removes it even when a RENDERER teardown throws, and still releases', async () => {
    const before = process.listeners('SIGINT');
    const { ctx, releaseLock } = ctxObservingRelease();
    const renderer = getLiveRenderer() as unknown as { stop: ReturnType<typeof vi.fn> };
    renderer.stop.mockImplementationOnce(() => {
      throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    });

    await runDestroyForStack('TestStack', makeState('Table'), ctx);

    expect(releaseLock).toHaveBeenCalledOnce();
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('reports interrupted=true when the Ctrl-C lands DURING the release of a PRESERVED stack', async () => {
    const base = makeCtx(vi.fn().mockRejectedValue(new Error('delete blew up')));
    const ctx = {
      ...base.ctx,
      lockManager: {
        acquireLock: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockImplementation(() => {
          for (const listener of process.listeners('SIGINT')) {
            (listener as unknown as () => void)();
          }
          return Promise.resolve(undefined);
        }),
      } as unknown as LockManager,
    };

    const result = await runDestroyForStack('TestStack', makeState('Table'), ctx);

    expect(result.errorCount).toBe(1);
    expect(base.deleteState).not.toHaveBeenCalled();
    expect(result.interrupted).toBe(true);
  });

  it('INVERTED CONTROL — an uninterrupted destroy still reports interrupted=false', async () => {
    const { ctx } = ctxObservingRelease();

    const result = await runDestroyForStack('TestStack', makeState('Table'), ctx);

    expect(result.interrupted).toBe(false);
  });

  it('removes it even when the release THROWS', async () => {
    const before = process.listeners('SIGINT');
    const base = makeCtx(vi.fn().mockResolvedValue(undefined));
    const ctx = {
      ...base.ctx,
      lockManager: {
        acquireLock: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockRejectedValue(new Error('S3 DeleteObject failed')),
      } as unknown as LockManager,
    };

    await expect(runDestroyForStack('TestStack', makeState('Table'), ctx)).resolves.toBeDefined();

    // Assert the warning: the rejection is caught, so nothing else proves the release failed.
    expect(logs.warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'Failed to release lock'
    );
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('removes it when the LOGGING throws, the one path left that reaches the finally', async () => {
    const before = process.listeners('SIGINT');
    const { ctx } = makeCtx(vi.fn().mockResolvedValue(undefined));
    logs.debug.mockImplementation((msg: unknown) => {
      if (String(msg).includes('Releasing lock')) throw new Error('EPIPE: broken pipe');
    });

    try {
      await expect(runDestroyForStack('TestStack', makeState('Table'), ctx)).rejects.toThrow(
        /EPIPE/
      );
      expect(process.listeners('SIGINT')).toEqual(before);
    } finally {
      logs.debug.mockReset();
    }
  });
  it('releases the lock when the nested-child secret-principal WARNING throws (EPIPE on stderr)', async () => {
    const before = process.listeners('SIGINT');
    const { ctx, releaseLock } = ctxObservingRelease();
    const child = {
      ...makeState('Q'),
      resources: {
        Q: {
          physicalId: 'p',
          resourceType: 'AWS::IAM::Policy',
          properties: { PolicyName: 'p', Roles: ['{{resolve:secretsmanager:n:SecretString:r::}}'] },
          attributes: {},
          dependencies: [],
        },
      },
      parentStack: 'Parent',
    } as unknown as StackState;
    (ctx.stateBackend.getState as ReturnType<typeof vi.fn>).mockResolvedValue({
      state: child,
      etag: 'e',
    });
    logs.warn.mockImplementation((msg: unknown) => {
      if (String(msg).includes('destroy it through its parent stack')) {
        throw new Error('EPIPE: broken pipe');
      }
    });

    try {
      await expect(
        runDestroyForStack('Parent~Child', child, {
          ...ctx,
          resolveSecretDerivedPrincipals: {},
        } as typeof ctx)
      ).rejects.toThrow(/EPIPE/);
      expect(releaseLock).toHaveBeenCalledOnce();
      expect(process.listeners('SIGINT')).toEqual(before);
    } finally {
      logs.warn.mockReset();
    }
  });

  it('drains a pending incremental state write BEFORE releasing, even when the loop throws', async () => {
    const order: string[] = [];
    const base = makeCtx(vi.fn().mockResolvedValue(undefined));
    const ctx = {
      ...base.ctx,
      stateBackend: {
        ...base.ctx.stateBackend,
        saveState: vi.fn(
          () =>
            new Promise((resolve) =>
              setTimeout(() => {
                order.push('save');
                resolve('"etag"');
              }, 20)
            )
        ),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn(async () => {
          order.push('release');
        }),
      } as unknown as LockManager,
    };
    const state = makeState('A');
    state.resources['B'] = { ...state.resources['A']!, dependencies: ['A'] };
    let armed = false;
    const recordA = state.resources['A']!;
    const deletionPolicyA = recordA.deletionPolicy;
    Object.defineProperty(recordA, 'deletionPolicy', {
      get() {
        if (armed) throw new Error('EPIPE: broken pipe');
        return deletionPolicyA;
      },
    });
    (ctx.stateBackend.getState as ReturnType<typeof vi.fn>).mockResolvedValue({
      state,
      etag: 'e',
    });
    // Arm on B's deleted line, so that only the dispatch of A reads A's policy afterwards (the
    // pre-delete marker save reads every record's policy before then).
    logs.info.mockImplementation((msg: unknown) => {
      // eslint-disable-next-line no-control-regex
      const line = String(msg).replace(/\u001b\[[0-9;]*m/g, '');
      if (/✓ B \(AWS::DynamoDB::Table\) deleted/.test(line)) {
        armed = true;
      }
    });

    try {
      await expect(runDestroyForStack('TestStack', state, ctx)).rejects.toThrow(/EPIPE/);
    } finally {
      logs.info.mockReset();
    }

    // The marker save before the first delete, then B's incremental save, then the release.
    expect(order).toEqual(['save', 'save', 'release']);
  });

  function producerState(): StackState {
    return { ...makeState('Table'), outputs: { Out: 'v' } };
  }

  function strongRefRefusalCtx(releaseImpl: () => Promise<undefined>) {
    const base = makeCtx(vi.fn().mockResolvedValue(undefined));
    const releaseLock = vi.fn().mockImplementation(releaseImpl);
    const consumerState = {
      ...makeState('Other'),
      stackName: 'Consumer',
      imports: [{ sourceStack: 'TestStack', sourceRegion: REGION, exportName: 'Out' }],
    };
    return {
      releaseLock,
      ctx: {
        ...base.ctx,
        stateBackend: {
          ...base.ctx.stateBackend,
          listStacks: vi
            .fn()
            .mockResolvedValueOnce([])
            .mockResolvedValue([{ stackName: 'Consumer', region: REGION }]),
          getState: vi.fn(async (name: string) =>
            name === 'Consumer'
              ? { state: consumerState, etag: '"e"' }
              : { state: producerState(), etag: 'e' }
          ),
        } as unknown as S3StateBackend,
        lockManager: {
          acquireLock: vi.fn().mockResolvedValue(true),
          releaseLock,
        } as unknown as LockManager,
      },
    };
  }

  it('the strong-ref REFUSAL keeps the handler armed across its release, then removes it', async () => {
    const before = process.listeners('SIGINT');
    let during = -1;
    const { ctx, releaseLock } = strongRefRefusalCtx(async () => {
      during = process.listeners('SIGINT').length;
      return undefined;
    });

    await expect(runDestroyForStack('TestStack', producerState(), ctx)).rejects.toThrow(
      /Consumer/
    );

    expect(releaseLock).toHaveBeenCalledOnce();
    expect(during).toBe(before.length + 1);
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('a FAILING strong-ref release warns with its own wording and the refusal still surfaces', async () => {
    logs.warn.mockClear();
    const before = process.listeners('SIGINT');
    const { ctx } = strongRefRefusalCtx(async () => {
      throw new Error('SlowDown');
    });

    await expect(runDestroyForStack('TestStack', producerState(), ctx)).rejects.toThrow(
      /Consumer/
    );

    expect(logs.warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'Failed to release lock after strong-ref refusal/failure: '
    );
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('a FAILING main release warns naming the stack', async () => {
    logs.warn.mockClear();
    const { ctx } = makeCtx(vi.fn().mockResolvedValue(undefined));
    (ctx.lockManager as unknown as { releaseLock: unknown }).releaseLock = vi
      .fn()
      .mockRejectedValue(new Error('SlowDown'));

    await runDestroyForStack('TestStack', makeState('Table'), ctx);

    expect(logs.warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'Failed to release lock for stack TestStack: '
    );
  });
});
