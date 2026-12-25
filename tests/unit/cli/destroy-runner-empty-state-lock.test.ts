import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

vi.mock('../../../src/utils/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/logger.js')>();
  const quiet = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    setLevel: vi.fn(),
    child: (): unknown => quiet,
  };
  return { ...actual, getLogger: () => quiet };
});
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({ getProviderFor: vi.fn() })),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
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
import { getLogger } from '../../../src/utils/logger.js';

const REGION = 'us-east-1';

function emptyState(): StackState {
  return {
    version: 8,
    stackName: 'TestStack',
    region: REGION,
    resources: {},
    outputs: {},
    lastModified: 1,
  };
}

function populatedResource(): ResourceState {
  return {
    physicalId: 'phys-id',
    resourceType: 'AWS::SSM::Parameter',
    properties: {},
    attributes: {},
    dependencies: [],
  };
}

function makeCtx(opts: {
  acquired?: boolean;
  recheck?: Awaited<ReturnType<S3StateBackend['getState']>>;
  getLockInfo?: unknown;
  statePrefix?: string;
}) {
  const acquireLock = vi.fn().mockResolvedValue(opts.acquired ?? true);
  const releaseLock = vi.fn().mockResolvedValue(undefined);
  const deleteState = vi.fn().mockResolvedValue(undefined);
  const getState = vi.fn().mockResolvedValue(opts.recheck ?? null);
  const getLockInfo = vi.fn().mockResolvedValue(opts.getLockInfo ?? null);
  const order: string[] = [];
  acquireLock.mockImplementation(async () => {
    order.push('acquire');
    return opts.acquired ?? true;
  });
  deleteState.mockImplementation(async () => {
    order.push('deleteState');
  });
  releaseLock.mockImplementation(async () => {
    order.push('release');
  });
  return {
    acquireLock,
    releaseLock,
    deleteState,
    getState,
    order,
    ctx: {
      stateBackend: {
        getState,
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState,
        saveState: vi.fn(),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: { acquireLock, releaseLock, getLockInfo } as unknown as LockManager,
      providerRegistry: { getProviderFor: vi.fn() } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      ...(opts.statePrefix !== undefined && { statePrefix: opts.statePrefix }),
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
      skipConfirmation: true,
    } as unknown as Parameters<typeof runDestroyForStack>[2],
  };
}

describe('runDestroyForStack — empty-state cleanup takes the lock (issue #2171)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('acquires the lock BEFORE deleting the state record, and releases it after', async () => {
    const h = makeCtx({ acquired: true, recheck: null });

    const result = await runDestroyForStack('TestStack', emptyState(), h.ctx);

    expect(result.skippedEmpty).toBe(true);
    expect(h.deleteState).toHaveBeenCalledWith('TestStack', REGION);
    expect(h.order).toEqual(['acquire', 'deleteState', 'release']);
  });

  it('purges the history after the kept write and before the release when ctx.purgeStateHistory is set', async () => {
    const h = makeCtx({ acquired: true, recheck: null });
    const backend = h.ctx.stateBackend as unknown as Record<string, unknown>;
    backend['ensureRetainedTombstone'] = vi.fn(async () => {
      h.order.push('kept');
    });
    backend['purgeDeletedStateHistory'] = vi.fn(async () => {
      h.order.push('purge');
    });

    await runDestroyForStack('TestStack', emptyState(), { ...h.ctx, purgeStateHistory: true });

    expect(h.deleteState.mock.calls).toEqual([['TestStack', REGION]]);
    expect(h.order).toEqual(['acquire', 'deleteState', 'kept', 'purge', 'release']);
  });

  it('refuses when the lock is held, and deletes nothing', async () => {
    const h = makeCtx({ acquired: false });
    const before = process.listeners('SIGINT');

    await expect(runDestroyForStack('TestStack', emptyState(), h.ctx)).rejects.toThrow(
      /Could not acquire lock/
    );
    expect(h.deleteState).not.toHaveBeenCalled();
    expect(h.releaseLock).not.toHaveBeenCalled();
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('RE-READS under the lock and refuses when the record is no longer empty', async () => {
    const h = makeCtx({
      acquired: true,
      recheck: {
        state: { ...emptyState(), resources: { Param: populatedResource() } },
        etag: '"e"',
      } as Awaited<ReturnType<S3StateBackend['getState']>>,
    });

    await expect(runDestroyForStack('TestStack', emptyState(), h.ctx)).rejects.toThrow(
      /now has 1 resource\(s\)/
    );
    expect(h.deleteState).not.toHaveBeenCalled();
    expect(h.releaseLock).toHaveBeenCalledWith('TestStack', REGION);
  });

  it('renders a planted stack name inert in the no-longer-empty refusal (issue #3811)', async () => {
    const planted = 'Evil\x1b[2J\r\nStack\u202e\u200b';
    const h = makeCtx({
      acquired: true,
      recheck: {
        state: { ...emptyState(), resources: { Param: populatedResource() } },
        etag: '"e"',
      } as Awaited<ReturnType<S3StateBackend['getState']>>,
    });

    // U+200B survives `displaySafe`, so it pins `asciiOnly`.
    const state = { ...emptyState(), region: `${REGION}\u200b\n\u202e` };
    const message = await runDestroyForStack(planted, state, h.ctx).catch(
      (e: Error) => e.message
    );
    expect(message).toContain('Stack "Evil [2J  Stack" (us-east-1) was empty');
    for (const bad of ['\x1b', '\r', '\n', '\u202e', '\u200b']) {
      expect(message).not.toContain(bad);
    }
  });

  it('renders a planted stack name inert in the no-resources line (issue #3811)', async () => {
    const planted = 'Evil\x1b[2J\r\n  \u2713 Bar (AWS::S3::Bucket) deleted\u202e\u200b';
    const h = makeCtx({ acquired: true, recheck: null });
    const info = vi.mocked(getLogger().info);

    await runDestroyForStack(planted, { ...emptyState(), stackName: planted }, h.ctx);

    const line = info.mock.calls.map((c) => String(c[0])).find((l) => l.includes('has no resources') && l.includes('Evil'));
    expect(line).toContain('Stack "Evil [2J');
    for (const bad of ['\x1b', '\r', '\n', '\u202e', '\u200b']) expect(line).not.toContain(bad);
  });

  it('reads the state back for the same stack and region it locked', async () => {
    const h = makeCtx({ acquired: true, recheck: null });
    await runDestroyForStack('TestStack', emptyState(), h.ctx);
    expect(h.getState).toHaveBeenCalledWith('TestStack', REGION);
    expect(h.acquireLock).toHaveBeenCalledWith('TestStack', REGION, undefined, 'destroy');
  });

  it('removes its SIGINT listener when the acquire THROWS, not just when it returns false', async () => {
    const h = makeCtx({ acquired: true });
    h.acquireLock.mockRejectedValue(new Error('S3 unavailable'));
    const before = process.listeners('SIGINT');

    await expect(runDestroyForStack('TestStack', emptyState(), h.ctx)).rejects.toThrow(
      'S3 unavailable'
    );

    expect(process.listeners('SIGINT')).toEqual(before);
    expect(h.releaseLock).not.toHaveBeenCalled();
  });

  it('DRAINS on the first SIGINT rather than exiting the process', async () => {
    const h = makeCtx({ acquired: true, recheck: null });
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);
    let handler: NodeJS.SignalsListener | undefined;
    h.acquireLock.mockImplementation(async () => {
      handler = process.listeners('SIGINT').at(-1) as NodeJS.SignalsListener;
      return true;
    });

    const result = await runDestroyForStack('TestStack', emptyState(), h.ctx);
    expect(handler, 'no SIGINT handler was registered by the empty branch').toBeDefined();

    handler!('SIGINT');
    expect(exitSpy).not.toHaveBeenCalled();
    handler!('SIGINT');
    expect(exitSpy).toHaveBeenCalledWith(130);

    expect(result.skippedEmpty).toBe(true);
    exitSpy.mockRestore();
  });

  it('renders a planted stack name inert in the first-SIGINT notice (issue #3811)', async () => {
    const planted = 'Evil\x1b[2J\r\nStack\u2028\u202e\u200b';
    const h = makeCtx({ acquired: true, recheck: null });
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    h.acquireLock.mockImplementation(async () => {
      (process.listeners('SIGINT').at(-1) as NodeJS.SignalsListener)('SIGINT');
      return true;
    });

    try {
      await runDestroyForStack(planted, { ...emptyState(), stackName: planted }, h.ctx);
    } finally {
      writeSpy.mockRestore();
    }

    const notice = writes.find((w) => w.includes('finishing the state cleanup'));
    expect(notice, 'the first-SIGINT notice was not written').toBeDefined();
    expect(notice).toContain('Evil');
    // U+200B survives `displaySafe`, so it pins the `displayStackName` choice.
    for (const bad of ['\x1b', '\r', '\u2028', '\u202e', '\u200b']) {
      expect(notice).not.toContain(bad);
    }
    expect(notice!.trim()).not.toContain('\n');
  });

  it('does NOT report `interrupted` after DELETING the state record', async () => {
    const h = makeCtx({ acquired: true, recheck: null });
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);
    h.getState.mockImplementation(async () => {
      // Fire from INSIDE the branch: the flag is not observable once the call has resolved.
      (process.listeners('SIGINT').at(-1) as NodeJS.SignalsListener)('SIGINT');
      return null;
    });

    const result = await runDestroyForStack('TestStack', emptyState(), h.ctx);

    expect(h.deleteState).toHaveBeenCalledWith('TestStack', REGION);
    expect(result.interrupted).toBe(false);
    expect(result.skippedEmpty).toBe(true);
    expect(exitSpy).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('leaves `interrupted` false on the clean, signal-free empty branch too', async () => {
    const h = makeCtx({ acquired: true, recheck: null });
    const result = await runDestroyForStack('TestStack', emptyState(), h.ctx);
    expect(result.interrupted).toBe(false);
    expect(result.skippedEmpty).toBe(true);
  });

  it('carries --state-prefix into the recovery hint when it is not the default', async () => {
    const h = makeCtx({ acquired: false, statePrefix: 'team-a' });
    h.ctx.lockManager.getLockInfo = vi.fn().mockResolvedValue(null);

    await expect(runDestroyForStack('TestStack', emptyState(), h.ctx)).rejects.toThrow(
      /--state-prefix team-a/
    );
  });

  it('omits --state-prefix when it is the default', async () => {
    const h = makeCtx({ acquired: false, statePrefix: 'cdkd' });
    h.ctx.lockManager.getLockInfo = vi.fn().mockResolvedValue(null);

    await expect(runDestroyForStack('TestStack', emptyState(), h.ctx)).rejects.toThrow(
      /Could not acquire lock/
    );
    const thrown = await runDestroyForStack('TestStack', emptyState(), h.ctx).catch(
      (e: Error) => e.message
    );
    expect(thrown).not.toContain('--state-prefix');
  });

  it('keeps its SIGINT handler armed across the release, then removes it (go-to-k/cdkd#2174)', async () => {
    const h = makeCtx({ acquired: true, recheck: null });
    const before = process.listeners('SIGINT');
    let during = -1;
    h.releaseLock.mockImplementation(async () => {
      during = process.listeners('SIGINT').length;
    });

    await runDestroyForStack('TestStack', emptyState(), h.ctx);

    expect(during).toBe(before.length + 1);
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('a FAILING release warns with the empty-cleanup wording and the cleanup still succeeds', async () => {
    const h = makeCtx({ acquired: true, recheck: null });
    h.releaseLock.mockRejectedValue(new Error('SlowDown'));
    const warn = vi.mocked(getLogger().warn);
    warn.mockClear();
    const before = process.listeners('SIGINT');

    const result = await runDestroyForStack('TestStack', emptyState(), h.ctx);

    expect(result.skippedEmpty).toBe(true);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'Failed to release lock after empty-state cleanup: '
    );
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('releases the lock even when the delete itself fails', async () => {
    const h = makeCtx({ acquired: true, recheck: null });
    h.deleteState.mockRejectedValue(new Error('S3 down'));

    await expect(runDestroyForStack('TestStack', emptyState(), h.ctx)).rejects.toThrow('S3 down');
    expect(h.releaseLock).toHaveBeenCalledWith('TestStack', REGION);
  });
});

describe('a stack holding orphan records is NOT empty (issue #2934)', () => {
  beforeEach(() => vi.clearAllMocks());

  function withOrphan(): StackState {
    return {
      ...emptyState(),
      orphans: [
        {
          logicalId: 'KeptRole',
          orphanedAt: 1,
          state: {
            physicalId: 'TestStack-KeptRole',
            resourceType: 'AWS::IAM::Role',
            properties: {},
          },
        },
      ],
    } as StackState;
  }

  it('does NOT take the empty fast path, so state.json is not deleted unconfirmed', async () => {
    const h = makeCtx({ acquired: true, recheck: { state: withOrphan(), etag: '"e"' } });

    const result = await runDestroyForStack('TestStack', withOrphan(), h.ctx);

    // Assert `skippedEmpty`, not `deleteState`: the ordinary destroy path deletes state too.
    expect(result.skippedEmpty).toBe(false);
  });

  it('a record-free stack still takes it — the guard is the records, not the change', async () => {
    const h = makeCtx({ acquired: true, recheck: null });

    const result = await runDestroyForStack('TestStack', emptyState(), h.ctx);

    expect(result.skippedEmpty).toBe(true);
  });

  it('the recheck under the lock ALSO counts records, not just resources', async () => {
    const h = makeCtx({
      acquired: true,
      recheck: {
        state: withOrphan(),
        etag: '"e"',
      } as Awaited<ReturnType<S3StateBackend['getState']>>,
    });

    await expect(runDestroyForStack('TestStack', emptyState(), h.ctx)).rejects.toThrow(
      /rollback-orphaned/
    );
    expect(h.deleteState).not.toHaveBeenCalled();
  });
});
