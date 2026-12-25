import { describe, it, expect, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

const infoSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: infoSpy,
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    setCustomResourceResponseBucket: vi.fn(),
    allowUnsupportedTypes: vi.fn(),
    getProviderFor: () => ({ provider: { delete: vi.fn() } }),
  })),
}));
const awsClientsMock = vi.hoisted(() => {
  const instances: Array<{ region?: string; destroy: ReturnType<typeof vi.fn> }> = [];
  return { instances, setAwsClients: vi.fn(), destroyThrows: false };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn((opts?: { region?: string }) => {
    const inst = {
      region: opts?.region,
      destroy: vi.fn(() => {
        if (awsClientsMock.destroyThrows) throw new Error('client destroy boom');
      }),
    };
    awsClientsMock.instances.push(inst);
    return inst;
  }),
  setAwsClients: awsClientsMock.setAwsClients,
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

import { beforeEach } from 'vite-plus/test';
import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { registerAllProviders } from '../../../src/provisioning/register-providers.js';
import { getLiveRenderer } from '../../../src/utils/live-renderer.js';

const REGION = 'us-east-1';

function makeState(): StackState {
  const resource: ResourceState = {
    physicalId: 'phys-id',
    resourceType: 'AWS::SSM::Parameter',
    properties: {},
    attributes: {},
    dependencies: [],
  };
  return {
    version: 8,
    stackName: 'TestStack',
    region: REGION,
    resources: { Param: resource },
    outputs: {},
    lastModified: 1,
  };
}

function makeCtx(): {
  ctx: Parameters<typeof runDestroyForStack>[2];
  acquireLock: ReturnType<typeof vi.fn>;
  releaseLock: ReturnType<typeof vi.fn>;
  deleteState: ReturnType<typeof vi.fn>;
  providerDelete: ReturnType<typeof vi.fn>;
} {
  // `acquireLock` must RESOLVE false, not reject: that is how contention with a live lock is
  // reported.
  const acquireLock = vi.fn().mockResolvedValue(false);
  const releaseLock = vi.fn().mockResolvedValue(undefined);
  const deleteState = vi.fn().mockResolvedValue(undefined);
  const saveState = vi.fn().mockResolvedValue('"etag"');
  const providerDelete = vi.fn().mockResolvedValue(undefined);
  return {
    acquireLock,
    releaseLock,
    deleteState,
    providerDelete,
    ctx: {
      stateBackend: {
        saveState,
        deleteState,
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock,
        releaseLock,
      } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: providerDelete } }),
      } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
      skipConfirmation: true,
    } as unknown as Parameters<typeof runDestroyForStack>[2],
  };
}

describe('runDestroyForStack refuses to proceed when another process holds the lock (issue #2161)', () => {
  it('rejects instead of deleting resources under contention', async () => {
    const { ctx, acquireLock, providerDelete } = makeCtx();

    await expect(runDestroyForStack('TestStack', makeState(), ctx)).rejects.toThrow(
      /Could not acquire lock/
    );

    expect(acquireLock).toHaveBeenCalledOnce();
    expect(providerDelete).not.toHaveBeenCalled();
  });

  it('does NOT release the foreign lock and does NOT delete state', async () => {
    const { ctx, releaseLock, deleteState } = makeCtx();

    await expect(runDestroyForStack('TestStack', makeState(), ctx)).rejects.toThrow();

    expect(releaseLock).not.toHaveBeenCalled();
    expect(deleteState).not.toHaveBeenCalled();
  });
});

describe('a cross-region destroy restores region + clients when the lock is held (issue #2161)', () => {
  beforeEach(() => {
    awsClientsMock.instances.length = 0;
    awsClientsMock.setAwsClients.mockClear();
    awsClientsMock.destroyThrows = false;
    process.env['AWS_REGION'] = REGION;
    process.env['AWS_DEFAULT_REGION'] = REGION;
  });

  it('destroys the switched client, restores AWS_REGION + global clients, and removes the SIGINT listener', async () => {
    const stackRegion = 'us-west-2';
    const baseAwsClients = { marker: 'base' } as unknown as AwsClients;
    const { ctx } = makeCtx();
    const crossCtx = {
      ...ctx,
      baseRegion: REGION,
      baseAwsClients,
    } as unknown as Parameters<typeof runDestroyForStack>[2];
    const state = makeState();
    state.region = stackRegion;

    const before = process.listeners('SIGINT');

    await expect(runDestroyForStack('TestStack', state, crossCtx)).rejects.toThrow(
      /Could not acquire lock/
    );

    expect(awsClientsMock.instances).toHaveLength(1);
    expect(awsClientsMock.instances[0]!.region).toBe(stackRegion);
    expect(awsClientsMock.instances[0]!.destroy).toHaveBeenCalledOnce();

    expect(process.env['AWS_REGION']).toBe(REGION);
    expect(process.env['AWS_DEFAULT_REGION']).toBe(REGION);
    expect(awsClientsMock.setAwsClients).toHaveBeenLastCalledWith(baseAwsClients);

    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('also restores region + clients when the lock-protected strong-ref scan fails (lock acquired)', async () => {
    const stackRegion = 'us-west-2';
    const baseAwsClients = { marker: 'base' } as unknown as AwsClients;
    const acquireLock = vi.fn().mockResolvedValue(true);
    const releaseLock = vi.fn().mockResolvedValue(undefined);
    const state = makeState();
    state.region = stackRegion;
    state.outputs = { X: 'export-value' };
    const crossCtx = {
      stateBackend: {
        saveState: vi.fn().mockResolvedValue('"etag"'),
        deleteState: vi.fn(),
        getState: vi.fn(async () => ({ state, etag: 'e' })),
        listStacks: vi
          .fn()
          .mockResolvedValueOnce([])
          .mockRejectedValueOnce(new Error('scan failed under the lock')),
      } as unknown as S3StateBackend,
      lockManager: { acquireLock, releaseLock } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: vi.fn() } }),
      } as unknown as ProviderRegistry,
      baseAwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
      skipConfirmation: true,
    } as unknown as Parameters<typeof runDestroyForStack>[2];

    const before = process.listeners('SIGINT');

    await expect(runDestroyForStack('TestStack', state, crossCtx)).rejects.toThrow(
      /scan failed under the lock/
    );

    expect(releaseLock).toHaveBeenCalledWith('TestStack', stackRegion);
    expect(awsClientsMock.instances).toHaveLength(1);
    expect(awsClientsMock.instances[0]!.destroy).toHaveBeenCalledOnce();
    expect(process.env['AWS_REGION']).toBe(REGION);
    expect(awsClientsMock.setAwsClients).toHaveBeenLastCalledWith(baseAwsClients);
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('restores region + clients when the cross-region SETUP itself throws (issue #2161)', async () => {
    const stackRegion = 'us-west-2';
    const baseAwsClients = { marker: 'base' } as unknown as AwsClients;
    (registerAllProviders as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error('provider registration boom');
    });
    const { ctx } = makeCtx();
    const crossCtx = {
      ...ctx,
      baseRegion: REGION,
      baseAwsClients,
    } as unknown as Parameters<typeof runDestroyForStack>[2];
    const state = makeState();
    state.region = stackRegion;

    const before = process.listeners('SIGINT');

    await expect(runDestroyForStack('TestStack', state, crossCtx)).rejects.toThrow(
      /provider registration boom/
    );

    expect(awsClientsMock.instances[0]!.destroy).toHaveBeenCalledOnce();
    expect(process.env['AWS_REGION']).toBe(REGION);
    expect(awsClientsMock.setAwsClients).toHaveBeenLastCalledWith(baseAwsClients);
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('restores region + clients even when releaseLock REJECTS on the success path (issue #2161)', async () => {
    const stackRegion = 'us-west-2';
    const baseAwsClients = { marker: 'base' } as unknown as AwsClients;
    const acquireLock = vi.fn().mockResolvedValue(true);
    const releaseLock = vi.fn().mockRejectedValue(new Error('S3 DeleteObject failed'));
    const state = makeState();
    state.region = stackRegion;
    const crossCtx = {
      stateBackend: {
        saveState: vi.fn().mockResolvedValue('"etag"'),
        deleteState: vi.fn().mockResolvedValue(undefined),
        getState: vi.fn(async () => ({ state, etag: 'e' })),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: { acquireLock, releaseLock } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: vi.fn().mockResolvedValue(undefined) } }),
      } as unknown as ProviderRegistry,
      baseAwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
      skipConfirmation: true,
    } as unknown as Parameters<typeof runDestroyForStack>[2];

    const before = process.listeners('SIGINT');

    await expect(runDestroyForStack('TestStack', state, crossCtx)).resolves.toBeDefined();
    // Assert the release really rejected, or this case can silently become the happy path.
    expect(releaseLock).toHaveBeenCalledOnce();
    expect(releaseLock.mock.results[0]!.type).toBe('return');
    await expect(releaseLock.mock.results[0]!.value).rejects.toThrow(/S3 DeleteObject failed/);

    expect(awsClientsMock.instances[0]!.destroy).toHaveBeenCalledOnce();
    expect(process.env['AWS_REGION']).toBe(REGION);
    expect(awsClientsMock.setAwsClients).toHaveBeenLastCalledWith(baseAwsClients);
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('swallows a throwing client destroy() — original error surfaces, cleanup still runs (issue #2161)', async () => {
    const stackRegion = 'us-west-2';
    const baseAwsClients = { marker: 'base' } as unknown as AwsClients;
    awsClientsMock.destroyThrows = true;
    const { ctx } = makeCtx();
    const crossCtx = {
      ...ctx,
      baseRegion: REGION,
      baseAwsClients,
    } as unknown as Parameters<typeof runDestroyForStack>[2];
    const state = makeState();
    state.region = stackRegion;

    const before = process.listeners('SIGINT');

    await expect(runDestroyForStack('TestStack', state, crossCtx)).rejects.toThrow(
      /Could not acquire lock/
    );

    expect(process.env['AWS_REGION']).toBe(REGION);
    expect(awsClientsMock.setAwsClients).toHaveBeenLastCalledWith(baseAwsClients);
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('restores region + removes the listener when the Acquiring-lock log throws (issue #2170)', async () => {
    const stackRegion = 'us-west-2';
    const baseAwsClients = { marker: 'base' } as unknown as AwsClients;
    const acquireLock = vi.fn().mockResolvedValue(true);
    const releaseLock = vi.fn().mockResolvedValue(undefined);
    const epipe = Object.assign(new Error('acquiring-lock log EPIPE'), { code: 'EPIPE' });
    infoSpy.mockImplementation((msg: unknown) => {
      if (typeof msg === 'string' && msg.includes('Acquiring lock for stack')) throw epipe;
    });
    const crossCtx = {
      stateBackend: {
        saveState: vi.fn().mockResolvedValue('"etag"'),
        deleteState: vi.fn(),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: { acquireLock, releaseLock } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: vi.fn() } }),
      } as unknown as ProviderRegistry,
      baseAwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
      skipConfirmation: true,
    } as unknown as Parameters<typeof runDestroyForStack>[2];
    const state = makeState();
    state.region = stackRegion;

    const before = process.listeners('SIGINT');

    await expect(runDestroyForStack('TestStack', state, crossCtx)).rejects.toThrow(
      /acquiring-lock log EPIPE/
    );

    expect(releaseLock).not.toHaveBeenCalled();
    expect(process.env['AWS_REGION']).toBe(REGION);
    expect(awsClientsMock.setAwsClients).toHaveBeenLastCalledWith(baseAwsClients);
    expect(awsClientsMock.instances[0]!.destroy).toHaveBeenCalledOnce();
    expect(process.listeners('SIGINT')).toEqual(before);

    infoSpy.mockReset();
  });

  it('releases the lock + restores region when renderer.start() throws AFTER the lock (issue #2161)', async () => {
    const stackRegion = 'us-west-2';
    const baseAwsClients = { marker: 'base' } as unknown as AwsClients;
    const acquireLock = vi.fn().mockResolvedValue(true);
    const releaseLock = vi.fn().mockResolvedValue(undefined);
    const renderer = getLiveRenderer() as unknown as { start: ReturnType<typeof vi.fn> };
    renderer.start.mockImplementationOnce(() => {
      throw new Error('renderer start EPIPE');
    });
    const state = makeState();
    state.region = stackRegion;
    const crossCtx = {
      stateBackend: {
        saveState: vi.fn().mockResolvedValue('"etag"'),
        deleteState: vi.fn(),
        getState: vi.fn(async () => ({ state, etag: 'e' })),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: { acquireLock, releaseLock } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: vi.fn() } }),
      } as unknown as ProviderRegistry,
      baseAwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
      skipConfirmation: true,
    } as unknown as Parameters<typeof runDestroyForStack>[2];

    const before = process.listeners('SIGINT');

    await expect(runDestroyForStack('TestStack', state, crossCtx)).rejects.toThrow(
      /renderer start EPIPE/
    );

    expect(releaseLock).toHaveBeenCalledWith('TestStack', stackRegion);
    expect(process.env['AWS_REGION']).toBe(REGION);
    expect(awsClientsMock.setAwsClients).toHaveBeenLastCalledWith(baseAwsClients);
    expect(process.listeners('SIGINT')).toEqual(before);
  });
});
