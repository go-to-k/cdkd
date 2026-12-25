import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { withMarkerSave } from './_destroy-marker-save.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

const warnSpy = vi.hoisted(() => vi.fn());
const debugSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: debugSpy,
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
    printAbove: (write: () => void) => write(),
  }),
}));

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';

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

function makeState(
  resources: Record<string, ResourceState>,
  extra: Partial<StackState> = {}
): StackState {
  return {
    version: 8,
    stackName: 'TestStack',
    region: REGION,
    resources,
    outputs: {},
    lastModified: 1,
    ...extra,
  };
}

describe('runDestroyForStack incremental state persistence (issue #804)', () => {
  const mockSaveState = vi.fn();
  const mockDeleteState = vi.fn();
  const mockProviderDelete = vi.fn();
  const mockAcquireLock = vi.fn();
  const mockReleaseLock = vi.fn();

  function makeCtx(current?: StackState) {
    return {
      stateBackend: {
        saveState: withMarkerSave(mockSaveState).saveState,
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState: mockDeleteState,
        getState: vi.fn(async () => (current ? { state: current, etag: 'e' } : null)),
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
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
      skipConfirmation: true,
    };
  }

  function savedResourcesAt(callIndex: number): Record<string, ResourceState> {
    return savedStateAt(callIndex).resources;
  }

  function savedStateAt(callIndex: number): StackState {
    return mockSaveState.mock.calls[callIndex]![2] as StackState;
  }

  beforeEach(() => {
    mockSaveState.mockReset().mockResolvedValue('"etag"');
    mockDeleteState.mockReset().mockResolvedValue(undefined);
    mockProviderDelete.mockReset();
    mockAcquireLock.mockReset().mockResolvedValue(true);
    mockReleaseLock.mockReset();
    warnSpy.mockReset();
    debugSpy.mockReset();
  });

  it('persists state without each resource as deletes complete, then deletes the state file', async () => {
    const state = makeState({ A: res(), B: res(['A']) });

    mockProviderDelete.mockResolvedValue(undefined);

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(result.deletedCount).toBe(2);
    expect(result.errorCount).toBe(0);

    expect(mockSaveState).toHaveBeenCalledTimes(2);
    expect(mockSaveState).toHaveBeenCalledWith('TestStack', REGION, expect.anything());
    expect(Object.keys(savedResourcesAt(0))).toEqual(['A']);
    expect(Object.keys(savedResourcesAt(1))).toEqual([]);

    expect(mockDeleteState).toHaveBeenCalledTimes(1);
    const lastSaveOrder = mockSaveState.mock.invocationCallOrder.at(-1)!;
    const deleteOrder = mockDeleteState.mock.invocationCallOrder[0]!;
    expect(deleteOrder).toBeGreaterThan(lastSaveOrder);
  });

  it('a mid-destroy failure preserves only not-yet-deleted + failed resources in state', async () => {
    const state = makeState({ Failing: res(), Ok: res() });

    mockProviderDelete.mockImplementation((logicalId: string) =>
      logicalId === 'Failing' ? Promise.reject(new Error('boom')) : Promise.resolve()
    );

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(result.deletedCount).toBe(1);
    expect(result.errorCount).toBe(1);

    expect(mockDeleteState).not.toHaveBeenCalled();
    const lastSave = savedResourcesAt(mockSaveState.mock.calls.length - 1);
    expect(Object.keys(lastSave)).toEqual(['Failing']);
  });

  it('treats "not found" as already deleted and removes the resource from persisted state', async () => {
    const state = makeState({ Gone: res() });

    mockProviderDelete.mockRejectedValue(new Error('NotFoundException: resource is gone'));

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(result.deletedCount).toBe(1);
    expect(result.errorCount).toBe(0);
    expect(Object.keys(savedResourcesAt(0))).toEqual([]);
    expect(mockDeleteState).toHaveBeenCalledTimes(1);
  });

  it('an incremental persist failure does not fail the destroy', async () => {
    const state = makeState({ A: res() });

    mockProviderDelete.mockResolvedValue(undefined);
    mockSaveState.mockReset().mockRejectedValue(new Error('S3 write denied'));

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(result.deletedCount).toBe(1);
    expect(result.errorCount).toBe(0);
    expect(mockDeleteState).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to persist state after deleting A')
    );
    expect(mockReleaseLock).toHaveBeenCalledTimes(1);
  });

  it('a failed final preserve-write on partial destroy is non-fatal too', async () => {
    const state = makeState({ Failing: res() });

    mockProviderDelete.mockRejectedValue(new Error('boom'));
    mockSaveState.mockReset().mockRejectedValue(new Error('S3 write denied'));

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(result.errorCount).toBe(1);
    expect(mockDeleteState).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to persist remaining state after partial destroy')
    );
    expect(mockReleaseLock).toHaveBeenCalledTimes(1);
  });

  it('retained resources stay in the incrementally persisted state', async () => {
    const state = makeState({
      Normal: res(),
      Kept: res([], { deletionPolicy: 'Retain' }),
    });

    mockProviderDelete.mockResolvedValue(undefined);

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(result.deletedCount).toBe(1);
    expect(result.retainedCount).toBe(1);
    expect(result.errorCount).toBe(0);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    expect(Object.keys(savedResourcesAt(0))).toEqual(['Kept']);
    expect(mockDeleteState).toHaveBeenCalledTimes(1);
  });

  it('partial-failure banner names cdkd state orphan as the last resort', async () => {
    const state = makeState({ Failing: res(), Ok: res() });
    mockProviderDelete.mockImplementation((logicalId: string) =>
      logicalId === 'Failing' ? Promise.reject(new Error('boom')) : Promise.resolve()
    );

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(result.errorCount).toBe(1);
    const banner = warnSpy.mock.calls
      .map((c) => String(c[0]))
      .find((m) => m.includes('partially destroyed'));
    expect(banner).toBeDefined();
    expect(banner).toMatch(/cdkd state orphan TestStack(?![\w~])/);
    expect(banner).toContain('without deleting AWS resources');
  });

  it('clears outputs and drops imports/outputReads in every persisted partial-destroy snapshot', async () => {
    const state = makeState(
      { Failing: res(), Ok: res() },
      {
        outputs: { BucketArn: 'arn:aws:s3:::my-bucket' },
        imports: [
          { sourceStack: 'ProducerStack', sourceRegion: REGION, exportName: 'SomeExport' },
        ],
        outputReads: [
          { sourceStack: 'OtherStack', sourceRegion: REGION, outputName: 'SomeOutput' },
        ],
      }
    );

    mockProviderDelete.mockImplementation((logicalId: string) =>
      logicalId === 'Failing' ? Promise.reject(new Error('boom')) : Promise.resolve()
    );

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(result.errorCount).toBe(1);
    expect(mockDeleteState).not.toHaveBeenCalled();

    expect(mockSaveState.mock.calls.length).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < mockSaveState.mock.calls.length; i++) {
      const saved = savedStateAt(i);
      expect(saved.outputs).toEqual({});
      expect(saved.exportNames).toEqual([]);
      expect(saved.imports).toBeUndefined();
      expect(saved.outputReads).toBeUndefined();
    }

    expect(state.outputs).toEqual({ BucketArn: 'arn:aws:s3:::my-bucket' });
    expect(state.imports).toHaveLength(1);
    expect(state.outputReads).toHaveLength(1);
  });

  it('CARRIES skippedOutputs through the partial-destroy snapshot, unlike outputs / exportNames (issue #2740)', async () => {
    const record = { NeverResolved: 'digest-recorded-by-the-last-deploy' };
    const state = makeState(
      { Failing: res(), Ok: res() },
      { outputs: { BucketArn: 'arn:aws:s3:::my-bucket' }, skippedOutputs: record }
    );
    mockProviderDelete.mockImplementation((logicalId: string) =>
      logicalId === 'Failing' ? Promise.reject(new Error('boom')) : Promise.resolve()
    );

    await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(mockSaveState.mock.calls.length).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < mockSaveState.mock.calls.length; i++) {
      const saved = savedStateAt(i);
      expect(saved.outputs).toEqual({});
      expect(saved.exportNames).toEqual([]);
      expect(saved.skippedOutputs).toEqual(record);
    }
  });

  it('also clears outputs in incremental snapshots on a clean destroy', async () => {
    const state = makeState(
      { A: res(), B: res(['A']) },
      { outputs: { Out: 'value' } }
    );
    mockProviderDelete.mockResolvedValue(undefined);

    await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(mockSaveState).toHaveBeenCalledTimes(2);
    expect(savedStateAt(0).outputs).toEqual({});
    expect(savedStateAt(1).outputs).toEqual({});
    expect(mockDeleteState).toHaveBeenCalledTimes(1);
  });

  it('a mid-chain incremental persist failure does not poison later links or the final deleteState', async () => {
    const state = makeState({ A: res(), B: res(), C: res() });
    mockProviderDelete.mockResolvedValue(undefined);

    let saveCall = 0;
    mockSaveState.mockReset().mockImplementation(() => {
      saveCall++;
      return saveCall === 2
        ? Promise.reject(new Error('transient S3 error mid-chain'))
        : Promise.resolve('"etag"');
    });

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(result.deletedCount).toBe(3);
    expect(result.errorCount).toBe(0);
    expect(mockSaveState).toHaveBeenCalledTimes(3);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to persist state'));
    expect(mockDeleteState).toHaveBeenCalledTimes(1);
    const lastSaveOrder = mockSaveState.mock.invocationCallOrder.at(-1)!;
    const deleteOrder = mockDeleteState.mock.invocationCallOrder[0]!;
    expect(deleteOrder).toBeGreaterThan(lastSaveOrder);
  });

  it('produces monotonically shrinking snapshots for 3 concurrent siblings in one level', async () => {
    const state = makeState({ A: res(), B: res(), C: res() });
    mockProviderDelete.mockResolvedValue(undefined);

    const result = await runDestroyForStack('TestStack', state, makeCtx(state));

    expect(result.deletedCount).toBe(3);
    expect(result.errorCount).toBe(0);

    // Snapshots are spread at flush time, so exact intermediate sizes are not deterministic for
    // concurrent siblings.
    expect(mockSaveState).toHaveBeenCalledTimes(3);
    const sizes = mockSaveState.mock.calls.map(
      (c) => Object.keys((c[2] as StackState).resources).length
    );
    for (let i = 1; i < sizes.length; i++) {
      expect(sizes[i]!).toBeLessThanOrEqual(sizes[i - 1]!);
    }
    expect(sizes.at(-1)).toBe(0);
    expect(mockDeleteState).toHaveBeenCalledTimes(1);
  });

  it('a nested-stack child delete drives its own state key and flushes before the parent deleteState', async () => {
    const PARENT = 'ParentStack';
    const CHILD_KEY = 'ParentStack~Nested';
    const state = makeState({
      Nested: res([], { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'child-arn' }),
    });

    mockProviderDelete.mockImplementation(async () => {
      await mockSaveState(CHILD_KEY, REGION, makeState({ GrandA: res() }));
      await mockSaveState(CHILD_KEY, REGION, makeState({}));
      await mockDeleteState(CHILD_KEY, REGION);
    });

    const result = await runDestroyForStack(PARENT, state, makeCtx(state));

    expect(result.deletedCount).toBe(1);
    expect(result.errorCount).toBe(0);

    const childKeySaves = mockSaveState.mock.calls.filter((c) => c[0] === CHILD_KEY);
    const parentKeySaves = mockSaveState.mock.calls.filter((c) => c[0] === PARENT);
    expect(childKeySaves.length).toBe(2);
    expect(parentKeySaves.length).toBe(1);

    const childDeleteOrder = mockDeleteState.mock.calls.findIndex((c) => c[0] === CHILD_KEY);
    const parentDeleteOrder = mockDeleteState.mock.calls.findIndex((c) => c[0] === PARENT);
    expect(childDeleteOrder).toBeGreaterThanOrEqual(0);
    expect(parentDeleteOrder).toBeGreaterThanOrEqual(0);
    expect(
      mockDeleteState.mock.invocationCallOrder[childDeleteOrder]!
    ).toBeLessThan(mockDeleteState.mock.invocationCallOrder[parentDeleteOrder]!);
  });
});
