import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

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
import { InterruptedWaitError } from '../../../src/provisioning/interrupt-watch.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { assertRegionMatch } from '../../../src/provisioning/region-check.js';
import { isMarkedNonRetryable, markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { markNotGone } from '../../../src/provisioning/not-gone.js';
import { CloudControlWaitAbandonedError } from '../../../src/provisioning/cloud-control-provider.js';
import { nestedStackChildFailureMessage } from '../../../src/provisioning/nested-stack-messages.js';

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

function makeCtx(mockProviderDelete: ReturnType<typeof vi.fn>, current: StackState) {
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
        getState: vi.fn(async () => ({ state: current, etag: 'e' })),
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

describe('an interrupted delete is never read as "already deleted"', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the state row when the interrupt message carries the needle', async () => {
    const interrupt = new InterruptedWaitError(`DynamoDB Table ${NEEDLE_LOGICAL_ID} delete`);
    expect(interrupt.message).toContain('NotFoundException');

    const mockProviderDelete = vi.fn().mockRejectedValue(interrupt);
    const { ctx, deleteState } = makeCtx(mockProviderDelete, makeState(NEEDLE_LOGICAL_ID));

    const result = await runDestroyForStack(
      'TestStack',
      makeState(NEEDLE_LOGICAL_ID),
      ctx
    );

    expect(result.deletedCount).toBe(0);
    expect(result.errorCount).toBe(1);
    expect(deleteState).not.toHaveBeenCalled();
  });

  it('...and when the interrupt is WRAPPED, which is the normal shape', async () => {
    const wrapped = new ProvisioningError(
      `Failed to delete DynamoDB table ${NEEDLE_LOGICAL_ID}: interrupted`,
      'AWS::DynamoDB::Table',
      NEEDLE_LOGICAL_ID,
      'phys-id',
      new InterruptedWaitError(`DynamoDB Table ${NEEDLE_LOGICAL_ID} delete`)
    );

    const mockProviderDelete = vi.fn().mockRejectedValue(wrapped);
    const { ctx, deleteState } = makeCtx(mockProviderDelete, makeState(NEEDLE_LOGICAL_ID));

    const result = await runDestroyForStack('TestStack', makeState(NEEDLE_LOGICAL_ID), ctx);

    expect(result.errorCount).toBe(1);
    expect(deleteState).not.toHaveBeenCalled();
  });

  it('keeps the state row for a REGION REFUSAL carrying the needle (issue #2301)', async () => {
    let refusal: Error | undefined;
    try {
      assertRegionMatch(
        'us-east-1',
        'us-west-2',
        'AWS::DynamoDB::Table',
        NEEDLE_LOGICAL_ID,
        'phys-id',
        'pre-delete'
      );
    } catch (error) {
      refusal = markNonRetryable(error as Error);
    }
    expect(refusal?.message).toContain('NotFoundException');

    const mockProviderDelete = vi.fn().mockRejectedValue(refusal);
    const { ctx, saveState, deleteState } = makeCtx(mockProviderDelete, makeState(NEEDLE_LOGICAL_ID));

    const result = await runDestroyForStack('TestStack', makeState(NEEDLE_LOGICAL_ID), ctx);

    expect(result.deletedCount).toBe(0);
    expect(result.errorCount).toBe(1);
    expect(deleteState).not.toHaveBeenCalled();
    const lastSave = saveState.mock.calls.at(-1);
    expect(lastSave, 'expected the runner to persist the surviving state').toBeDefined();
    expect(Object.keys((lastSave![2] as StackState).resources)).toContain(NEEDLE_LOGICAL_ID);
  });

  it('keeps the state row for an ABANDONED WAIT carrying the needle (issue #3236)', async () => {
    const abandoned = new CloudControlWaitAbandonedError(
      `DELETE of ${NEEDLE_LOGICAL_ID} was accepted by Cloud Control API, but cdkd stopped waiting for it`,
      'AWS::DynamoDB::Table',
      NEEDLE_LOGICAL_ID,
      'tok-abandoned',
      'DELETE',
      undefined
    );
    expect(abandoned.message).toContain('NotFoundException');
    expect(isMarkedNonRetryable(abandoned)).toBe(false);

    const mockProviderDelete = vi.fn().mockRejectedValue(abandoned);
    const { ctx, saveState, deleteState } = makeCtx(mockProviderDelete, makeState(NEEDLE_LOGICAL_ID));

    const result = await runDestroyForStack('TestStack', makeState(NEEDLE_LOGICAL_ID), ctx);

    expect(result.deletedCount).toBe(0);
    expect(result.errorCount).toBe(1);
    expect(deleteState).not.toHaveBeenCalled();
    const lastSave = saveState.mock.calls.at(-1);
    expect(lastSave, 'expected the runner to persist the surviving state').toBeDefined();
    expect(Object.keys((lastSave![2] as StackState).resources)).toContain(NEEDLE_LOGICAL_ID);
  });

  it('keeps the state row for a NOT-GONE-marked failure carrying the needle (go-to-k/cdkd#5228)', async () => {
    const notGone = markNotGone(
      new ProvisioningError(
        `Failed to delete ECS cluster ${NEEDLE_LOGICAL_ID}: KeyNotFoundFault`,
        'AWS::ECS::Cluster',
        NEEDLE_LOGICAL_ID,
        `phys-${NEEDLE_LOGICAL_ID}`
      )
    );
    expect(notGone.message).toContain('NotFoundException');
    expect(isMarkedNonRetryable(notGone)).toBe(false);

    const mockProviderDelete = vi.fn().mockRejectedValue(notGone);
    const { ctx, deleteState } = makeCtx(mockProviderDelete, makeState(NEEDLE_LOGICAL_ID));

    const result = await runDestroyForStack('TestStack', makeState(NEEDLE_LOGICAL_ID), ctx);

    expect(result.deletedCount).toBe(0);
    expect(result.errorCount).toBe(1);
    expect(deleteState).not.toHaveBeenCalled();
  });

  describe('a TRANSIENT failure carrying the needle (go-to-k/cdkd#5228)', () => {
    const transient = (reason: string) => (): Error =>
      new ProvisioningError(
        `Failed to delete ECS cluster ${NEEDLE_LOGICAL_ID}: key not found; ${reason}`,
        'AWS::ECS::Cluster',
        NEEDLE_LOGICAL_ID,
        `phys-${NEEDLE_LOGICAL_ID}`
      );
    const refusal = transient('DependencyViolation: resource sg-1 has a dependent object');
    const throttle = transient('Rate exceeded');

    async function destroyUnderFakeTimers(error: () => Error) {
      vi.useFakeTimers();
      const mockProviderDelete = vi.fn().mockImplementation(() => Promise.reject(error()));
      const { ctx, deleteState } = makeCtx(mockProviderDelete, makeState(NEEDLE_LOGICAL_ID));
      let settled = false;
      const run = runDestroyForStack('TestStack', makeState(NEEDLE_LOGICAL_ID), ctx).finally(() => {
        settled = true;
      });
      for (let i = 0; i < 700 && !settled; i++) await vi.advanceTimersByTimeAsync(1_000);
      return { result: await run, mockProviderDelete, deleteState };
    }

    it('is retried, and once the retries run out the state row is kept', async () => {
      const { result, mockProviderDelete, deleteState } = await destroyUnderFakeTimers(() =>
        markNotGone(refusal())
      );

      expect(mockProviderDelete).toHaveBeenCalledTimes(4);
      expect(result.deletedCount).toBe(0);
      expect(result.errorCount).toBe(1);
      expect(deleteState).not.toHaveBeenCalled();
    });

    it('an exhausted throttle keeps the state row, marked or not', async () => {
      const { result, mockProviderDelete, deleteState } = await destroyUnderFakeTimers(throttle);

      expect(mockProviderDelete.mock.calls.length).toBeGreaterThan(4);
      expect(result.deletedCount).toBe(0);
      expect(result.errorCount).toBe(1);
      expect(deleteState).not.toHaveBeenCalled();
    });

    it('CONTROL — unmarked, the exhausted refusal IS read as already deleted', async () => {
      const { result, mockProviderDelete, deleteState } = await destroyUnderFakeTimers(refusal);

      expect(mockProviderDelete).toHaveBeenCalledTimes(4);
      expect(result.deletedCount).toBe(1);
      expect(result.errorCount).toBe(0);
      expect(deleteState).toHaveBeenCalled();
    });
  });

  it('INVERTED CONTROL — a genuine not-found IS still read as already deleted', async () => {
    const mockProviderDelete = vi
      .fn()
      .mockRejectedValue(new Error('Requested resource not found'));
    const { ctx, deleteState } = makeCtx(mockProviderDelete, makeState('Table'));

    const result = await runDestroyForStack('TestStack', makeState('Table'), ctx);

    expect(result.deletedCount).toBe(1);
    expect(result.errorCount).toBe(0);
    expect(deleteState).toHaveBeenCalled();
  });

  it('keeps the parent row for a nested child failure whose child id spells the needle (go-to-k/cdkd#1889)', async () => {
    const message = nestedStackChildFailureMessage(
      'TestStack~OrderNotFoundExceptionChild',
      1,
      0,
      false,
      "cdkd state show 'TestStack~OrderNotFoundExceptionChild'"
    );
    expect(message).toContain('NotFoundException');

    const unmarked = makeCtx(vi.fn().mockRejectedValue(new Error(message)), makeState(NEEDLE_LOGICAL_ID));
    const dropped = await runDestroyForStack(
      'TestStack',
      makeState(NEEDLE_LOGICAL_ID),
      unmarked.ctx
    );
    expect(dropped.deletedCount).toBe(1);

    const marked = makeCtx(vi.fn().mockRejectedValue(markNonRetryable(new Error(message))), makeState(NEEDLE_LOGICAL_ID));
    const kept = await runDestroyForStack('TestStack', makeState(NEEDLE_LOGICAL_ID), marked.ctx);
    expect(kept.deletedCount).toBe(0);
    expect(kept.errorCount).toBe(1);
    expect(marked.deleteState).not.toHaveBeenCalled();
  });

  it.each([
    ['logical', NEEDLE_LOGICAL_ID, 'phys-id'],
    ['physical', 'Table', 'orders-NotFoundException'],
  ])('keeps the state row when only the %s id spells the needle (#8947)', async (_w, id, phys) => {
    const failure = new Error(`Failed to delete ${id} (${phys}): AccessDeniedException`);
    const state = (): StackState => {
      const made = makeState(id);
      made.resources[id]!.physicalId = phys;
      return made;
    };
    const { ctx, deleteState } = makeCtx(vi.fn().mockRejectedValue(failure), state());

    const result = await runDestroyForStack('TestStack', state(), ctx);

    expect(result.deletedCount).toBe(0);
    expect(result.errorCount).toBe(1);
    expect(deleteState).not.toHaveBeenCalled();
  });

  it('INVERTED CONTROL — a needle-named resource with a REAL not-found still passes', async () => {
    const mockProviderDelete = vi
      .fn()
      .mockRejectedValue(new Error('Requested resource not found'));
    const { ctx, deleteState } = makeCtx(mockProviderDelete, makeState(NEEDLE_LOGICAL_ID));

    const result = await runDestroyForStack('TestStack', makeState(NEEDLE_LOGICAL_ID), ctx);

    expect(result.deletedCount).toBe(1);
    expect(deleteState).toHaveBeenCalled();
  });
});
