import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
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
import { STATE_RESOURCES_MALFORMED } from '../../../src/state/malformed-resources-bag.js';
import { CdkdError } from '../../../src/utils/error-handler.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

const REGION = 'us-east-1';
const STACK = 'TestStack';

const HEALTHY = { physicalId: 'p-good', resourceType: 'AWS::SSM::Parameter', properties: {} };

function stateWith(resources: unknown): StackState {
  return {
    version: 9,
    stackName: STACK,
    region: REGION,
    resources: resources as StackState['resources'],
    outputs: {},
    lastModified: 1,
  };
}

function makeCtx() {
  const deleteState = vi.fn().mockResolvedValue(undefined);
  const acquireLock = vi.fn().mockResolvedValue(true);
  const releaseLock = vi.fn().mockResolvedValue(undefined);
  const getProviderFor = vi.fn();
  return {
    deleteState,
    acquireLock,
    releaseLock,
    getProviderFor,
    ctx: {
      stateBackend: {
        getState: vi.fn().mockResolvedValue(null),
        deleteState,
        saveState: vi.fn(),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock,
        releaseLock,
        getLockInfo: vi.fn().mockResolvedValue(null),
      } as unknown as LockManager,
      providerRegistry: { getProviderFor } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
      skipConfirmation: true,
    } as unknown as Parameters<typeof runDestroyForStack>[2],
  };
}

const refusal = async (state: StackState, h = makeCtx()): Promise<CdkdError> => {
  const thrown = await runDestroyForStack(STACK, state, h.ctx).catch((e: unknown) => e);
  expect(thrown).toBeInstanceOf(CdkdError);
  return thrown as CdkdError;
};

describe('runDestroyForStack refuses an unreadable resource ROW (go-to-k/cdkd#3202)', () => {
  beforeEach(() => vi.clearAllMocks());

  const UNREADABLE: Array<[string, unknown]> = [
    ['null', null],
    ['a string', 'abc'],
    ['a number', 5],
    ['a boolean', true],
    ['false', false],
    ['zero', 0],
    ['an empty string', ''],
    ['a list', [{ physicalId: 'p', resourceType: 'T' }]],
    ['an object with no resourceType', { physicalId: 'p-bad', properties: {} }],
    ['an object whose resourceType is not a string', { physicalId: 'p-bad', resourceType: 7 }],
  ];

  for (const [label, row] of UNREADABLE) {
    it(`refuses a row that is ${label}, naming it, and touches nothing`, async () => {
      const h = makeCtx();
      const err = await refusal(stateWith({ Good: HEALTHY, Bad: row }), h);
      expect(err.code).toBe(STATE_RESOURCES_MALFORMED);
      expect(err.message).toContain('Bad');
      expect(err.message, 'the healthy row was named as unreadable').not.toContain('Good');
      expect(h.acquireLock).not.toHaveBeenCalled();
      expect(h.deleteState).not.toHaveBeenCalled();
      expect(h.getProviderFor).not.toHaveBeenCalled();
    });
  }

  it('marks the refusal non-retryable — a nested child reaches this inside its parent`s withRetry', async () => {
    const err = await refusal(stateWith({ Bad: null }));
    expect(isMarkedNonRetryable(err)).toBe(true);
  });

  it('names the DESTROY consequence, not the rebuilt-map save', async () => {
    const err = await refusal(stateWith({ Bad: null }));
    expect(err.message).toContain('cannot be read as resources');
    expect(err.message).not.toContain("no readable 'resources' map");
    expect(err.message).toContain('cdkd destroy');
    expect(err.message).toContain('bare TypeError');
    expect(err.message).toContain('not found in state');
    expect(err.message).toContain('routed to a provider');
    expect(err.message).not.toContain('saving over the record');
    expect(err.message).toMatch(
      /cdkd state show TestStack --stack-region us-east-1 --json --state-bucket test-bucket$/
    );
  });

  it('names EVERY unreadable row in one refusal', async () => {
    const err = await refusal(stateWith({ A: null, Good: HEALTHY, B: 'x', C: { physicalId: 'p' } }));
    for (const id of ['A', 'B', 'C']) expect(err.message).toContain(id);
    expect(err.message).not.toContain('Good');
  });

  it('names the BAG when the map itself is unreadable, not a row', async () => {
    const err = await refusal(stateWith('abc'));
    expect(err.code).toBe(STATE_RESOURCES_MALFORMED);
    expect(err.message).toContain("no readable 'resources' map");
    expect(err.message).not.toContain('cannot be read as resources');
  });

  it('refuses a re-read record that gained an unreadable row under the lock, and releases the lock', async () => {
    const h = makeCtx();
    (h.ctx.stateBackend.getState as ReturnType<typeof vi.fn>).mockResolvedValue({
      state: stateWith({ Late: null }),
      etag: 'e',
    });
    const err = await refusal(stateWith({}), h);
    expect(err.code).toBe(STATE_RESOURCES_MALFORMED);
    expect(err.message).toContain('Late');
    expect(h.deleteState).not.toHaveBeenCalled();
    expect(h.acquireLock).toHaveBeenCalled();
    expect(h.releaseLock).toHaveBeenCalledWith(STACK, REGION);
  });

  it('lets a map of readable rows through to the delete path', async () => {
    const h = makeCtx();
    const state = stateWith({ Good: HEALTHY });
    (h.ctx.stateBackend.getState as ReturnType<typeof vi.fn>).mockResolvedValue({
      state,
      etag: 'e',
    });
    await runDestroyForStack(STACK, state, h.ctx).catch(() => undefined);
    expect(h.getProviderFor, 'a healthy record no longer reaches the delete path').toHaveBeenCalled();
  });

  it('does not refuse a typed row with no physicalId — it is skipped per-resource, in its own terms', async () => {
    const h = makeCtx();
    const state = stateWith({ Typed: { resourceType: 'AWS::SSM::Parameter', properties: {} } });
    (h.ctx.stateBackend.getState as ReturnType<typeof vi.fn>).mockResolvedValue({
      state,
      etag: 'e',
    });
    const result = await runDestroyForStack(STACK, state, h.ctx);
    expect(result.skippedCount).toBe(1);
    expect(h.getProviderFor).not.toHaveBeenCalled();
    expect(h.deleteState).not.toHaveBeenCalled();
  });
});
