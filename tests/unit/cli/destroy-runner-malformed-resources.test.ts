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
import {
  STATE_RESOURCES_MALFORMED,
  repairMalformedResourcesForReadOnly,
} from '../../../src/state/malformed-resources-bag.js';
import { CdkdError } from '../../../src/utils/error-handler.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

const REGION = 'us-east-1';
const STACK = 'TestStack';

function stateWithResources(resources: unknown): StackState {
  return {
    version: 9,
    stackName: STACK,
    region: REGION,
    resources: resources as StackState['resources'],
    outputs: {},
    lastModified: 1,
  };
}

function stateWithoutResources(): StackState {
  const state = stateWithResources({});
  delete (state as Partial<StackState>).resources;
  return state;
}

function makeCtx() {
  const deleteState = vi.fn().mockResolvedValue(undefined);
  const acquireLock = vi.fn().mockResolvedValue(true);
  const releaseLock = vi.fn().mockResolvedValue(undefined);
  const listStacks = vi.fn().mockResolvedValue([]);
  const getProviderFor = vi.fn();
  return {
    deleteState,
    acquireLock,
    releaseLock,
    listStacks,
    getProviderFor,
    ctx: {
      stateBackend: {
        getState: vi.fn().mockResolvedValue(null),
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState,
        saveState: vi.fn(),
        listStacks,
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

describe('runDestroyForStack refuses a malformed `resources` bag (go-to-k/cdkd#3161)', () => {
  beforeEach(() => vi.clearAllMocks());

  const MALFORMED: Array<[string, unknown]> = [
    ['a list bag', []],
    ['a populated list bag', [{ physicalId: 'p' }]],
    ['a number bag', 5],
    ['a boolean bag', true],
    ['a string bag', 'ab'],
    ['a null bag', null],
  ];

  for (const [label, bag] of MALFORMED) {
    it(`refuses ${label} with the shared code, and deletes nothing`, async () => {
      const h = makeCtx();
      let thrown: unknown;
      try {
        await runDestroyForStack(STACK, stateWithResources(bag), h.ctx);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(CdkdError);
      expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
      expect(
        h.deleteState,
        'the destroy deleted the state record before refusing, so the damaged record is gone ' +
          'and the live resources it named are now untraceable'
      ).not.toHaveBeenCalled();
      expect(h.acquireLock).not.toHaveBeenCalled();
      expect(h.getProviderFor).not.toHaveBeenCalled();
    });
  }

  it('refuses an ABSENT resources bag — unlike `outputs`, absence is a defect here', async () => {
    const h = makeCtx();
    const thrown = await runDestroyForStack(STACK, stateWithoutResources(), h.ctx).catch(
      (e: unknown) => e
    );
    expect(thrown).toBeInstanceOf(CdkdError);
    expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
    expect(h.deleteState).not.toHaveBeenCalled();
  });

  it('marks the refusal non-retryable — a retry cannot change a persisted record', async () => {
    const h = makeCtx();
    const thrown = await runDestroyForStack(STACK, stateWithResources([]), h.ctx).catch(
      (e: unknown) => e
    );
    expect(isMarkedNonRetryable(thrown)).toBe(true);
  });

  it('names the DESTROY consequence, not the deploy or the save one', async () => {
    const h = makeCtx();
    const err = await runDestroyForStack(STACK, stateWithResources([]), h.ctx).catch(
      (e: unknown) => e
    );
    const message = (err as Error).message;
    expect(message).toContain('DELETES state');
    expect(message).toContain('empty-stack fast path');
    expect(
      message,
      'the destroy refusal borrowed the generic write-capable text, which describes a save ' +
        'that never happens here'
    ).not.toContain('saving over a record');
    expect(message).toContain('cdkd state orphan');
  });

  it('lets a LEGITIMATELY EMPTY `{}` bag through to the fast path — which is also why repairing is not the safe half', async () => {
    const h = makeCtx();
    const result = await runDestroyForStack(STACK, stateWithResources({}), h.ctx);
    expect(result.skippedEmpty).toBe(true);
    expect(h.deleteState).toHaveBeenCalledWith(STACK, REGION);
  });

  it('refuses a re-read record whose bag went unreadable under the lock', async () => {
    const h = makeCtx();
    (h.ctx.stateBackend.getState as ReturnType<typeof vi.fn>).mockResolvedValue({
      state: stateWithResources([]),
      etag: 'e',
    });
    const thrown = await runDestroyForStack(STACK, stateWithResources({}), h.ctx).catch(
      (e: unknown) => e
    );
    expect(thrown).toBeInstanceOf(CdkdError);
    expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
    expect(
      h.deleteState,
      'the re-read record counted 0 through an unreadable bag and the state was deleted anyway'
    ).not.toHaveBeenCalled();
    expect(
      h.releaseLock,
      'the re-read refusal escaped the try/finally, so it strands the stack lock'
    ).toHaveBeenCalledWith(STACK, REGION);
    expect(h.acquireLock).toHaveBeenCalled();
  });

  it('still deletes when the re-read record is genuinely empty — the control for the case above', async () => {
    const h = makeCtx();
    (h.ctx.stateBackend.getState as ReturnType<typeof vi.fn>).mockResolvedValue({
      state: stateWithResources({}),
      etag: 'e',
    });
    const result = await runDestroyForStack(STACK, stateWithResources({}), h.ctx);
    expect(result.skippedEmpty).toBe(true);
    expect(h.deleteState).toHaveBeenCalledWith(STACK, REGION);
  });

  it('MEASUREMENT: a `[]` record put through the read-only repair reaches deleteState', async () => {
    const h = makeCtx();
    const repaired = stateWithResources([]);
    expect(
      repairMalformedResourcesForReadOnly(repaired),
      'the repair declined this record, so the measurement below is about something else'
    ).toBe(true);
    expect(repaired.resources).toEqual({});
    const result = await runDestroyForStack(STACK, repaired, h.ctx);
    expect(result.skippedEmpty).toBe(true);
    expect(
      h.deleteState,
      'repairing a `[]` record no longer reaches the fast path, so the refuse-not-repair ' +
        'contract rests on nothing measured'
    ).toHaveBeenCalledWith(STACK, REGION);
  });

  it('names `resources` when BOTH containers are malformed', async () => {
    const h = makeCtx();
    const state = stateWithResources([]);
    state.outputs = 'abcdef' as unknown as StackState['outputs'];
    const err = (await runDestroyForStack(STACK, state, h.ctx).catch(
      (e: unknown) => e
    )) as CdkdError;
    expect(err.code).toBe(STATE_RESOURCES_MALFORMED);
    expect(err.message).toContain(`'resources'`);
    expect(
      err.message,
      'the outputs guard now runs first, so a record broken in both reports the wrong container'
    ).not.toContain('SKIPS the check');
    expect(h.deleteState).not.toHaveBeenCalled();
  });

  it('still names `outputs` when only that container is malformed', async () => {
    const h = makeCtx();
    const state = stateWithResources({});
    state.outputs = 'abcdef' as unknown as StackState['outputs'];
    const err = (await runDestroyForStack(STACK, state, h.ctx).catch(
      (e: unknown) => e
    )) as CdkdError;
    expect(err.code).toBe(STATE_RESOURCES_MALFORMED);
    expect(err.message).toContain('SKIPS the check');
  });

  it('names the caller`s baseRegion for a legacy record that carries none', async () => {
    const h = makeCtx();
    const state = stateWithResources([]);
    delete (state as Partial<StackState>).region;
    const err = (await runDestroyForStack(STACK, state, h.ctx).catch(
      (e: unknown) => e
    )) as CdkdError;
    expect(err.message).toContain(REGION);
  });

  it('lets a POPULATED bag through to the ordinary delete path', async () => {
    const h = makeCtx();
    const state = stateWithResources({
      Param: { physicalId: 'p', resourceType: 'AWS::SSM::Parameter', properties: {} },
    });
    (h.ctx.stateBackend.getState as ReturnType<typeof vi.fn>).mockResolvedValue({
      state,
      etag: 'e',
    });
    await runDestroyForStack(STACK, state, h.ctx).catch(() => undefined);
    expect(
      h.getProviderFor,
      'a healthy record no longer reaches the delete path at all'
    ).toHaveBeenCalled();
  });

  it('separates the unreadable from the empty although both count zero', async () => {
    const readable = makeCtx();
    await runDestroyForStack(STACK, stateWithResources({}), readable.ctx);
    expect(Object.keys({} as Record<string, unknown>)).toHaveLength(0);
    expect(Object.keys([] as unknown as Record<string, unknown>)).toHaveLength(0);
    expect(readable.deleteState).toHaveBeenCalled();

    const unreadable = makeCtx();
    await runDestroyForStack(STACK, stateWithResources([]), unreadable.ctx).catch(
      () => undefined
    );
    expect(unreadable.deleteState).not.toHaveBeenCalled();
  });
});
