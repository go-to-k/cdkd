import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { InterruptedWaitError } from '../../../src/provisioning/interrupt-watch.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { assertRegionMatch } from '../../../src/provisioning/region-check.js';
import { isMarkedNonRetryable, markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { markNotGone } from '../../../src/provisioning/not-gone.js';
import { markWaitAbandoned } from '../../../src/provisioning/wait-abandoned.js';
import { nestedStackChildFailureMessage } from '../../../src/provisioning/nested-stack-messages.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

const TYPE = 'AWS::AppSync::Resolver';

const STACK = 'delete-interrupt-not-found-test';

const NEEDLE = 'HandleNotFoundException';

type JournalMocks = {
  appendRollbackJournalSegment: ReturnType<typeof vi.fn>;
  deleteRollbackJournal: ReturnType<typeof vi.fn>;
  loadRollbackJournal: ReturnType<typeof vi.fn>;
  popRollbackJournalSegment: ReturnType<typeof vi.fn>;
};


describe('DeployEngine DELETE — an interrupt is never "already deleted" (#2053 / #1952)', () => {
  let saveState: ReturnType<typeof vi.fn>;
  let deleteError: Error | undefined;
  let deleteCalls = 0;

  beforeEach(() => {
    vi.clearAllMocks();
    deleteError = undefined;
    deleteCalls = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function buildEngine() {
    const provider = {
      create: vi.fn().mockResolvedValue({ physicalId: 'phys-x', attributes: {} }),
      update: vi.fn().mockResolvedValue({ physicalId: 'phys-x', wasReplaced: false }),
      delete: vi.fn().mockImplementation(() => {
        deleteCalls++;
        return deleteError ? Promise.reject(deleteError) : Promise.resolve(undefined);
      }),
    };

    const currentState: StackState = {
      version: 8,
      stackName: STACK,
      region: 'us-east-1',
      resources: {
        [NEEDLE]: {
          physicalId: `phys-${NEEDLE}`,
          resourceType: TYPE,
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
      outputs: {},
      lastModified: Date.now(),
    };

    saveState = vi.fn().mockResolvedValue('etag-1');

    const changes = new Map<string, ResourceChange>([
      [
        NEEDLE,
        {
          logicalId: NEEDLE,
          changeType: 'DELETE',
          resourceType: TYPE,
          propertyChanges: [],
        } as unknown as ResourceChange,
      ],
    ]);

    const mockStateBackend = {
      getState: vi.fn().mockResolvedValue({ state: currentState, etag: 'e0' }),
      saveState,
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    };
    const mockLockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
    const mockDagBuilder = {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([[]]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    };
    const mockDiffCalculator = {
      calculateDiff: vi.fn().mockResolvedValue(changes),
      hasChanges: vi.fn().mockReturnValue(true),
      filterByType: vi
        .fn()
        .mockImplementation((all: Map<string, ResourceChange>, type: string) =>
          [...all.values()].filter((c) => c.changeType === type)
        ),
    };
    const mockProviderRegistry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      getCloudControlProvider: vi.fn(),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };

    return new DeployEngine(
      mockStateBackend as never,
      mockLockManager as never,
      mockDagBuilder as never,
      mockDiffCalculator as never,
      mockProviderRegistry as never,
      { concurrency: 4, noRollback: true, roleArn: 'arn:aws:iam::1:role/r' },
      'us-east-1'
    );
  }

  const template: CloudFormationTemplate = { Resources: {} };

  function persistedResources(): Record<string, unknown> {
    const lastSave = saveState.mock.calls.at(-1);
    return ((lastSave?.[2] as StackState | undefined)?.resources ?? {}) as Record<string, unknown>;
  }

  it('keeps the state row when the interrupt message carries the needle', async () => {
    const interrupt = new InterruptedWaitError(`DynamoDB Table ${NEEDLE} delete`);
    expect(interrupt.message).toContain('NotFoundException');
    deleteError = interrupt;

    const result = await buildEngine().deploy(STACK, template);
    expect(result.deleteSkipped).toBe(1);
    expect(result.deleted).toBe(0);

    expect(persistedResources()[NEEDLE]).toMatchObject({ physicalId: `phys-${NEEDLE}` });
  });

  it('...and when the interrupt is WRAPPED, which is the normal shape', async () => {
    deleteError = new ProvisioningError(
      `Failed to delete ${NEEDLE}: interrupted`,
      TYPE,
      NEEDLE,
      `phys-${NEEDLE}`,
      new InterruptedWaitError(`DynamoDB Table ${NEEDLE} delete`)
    );

    const result = await buildEngine().deploy(STACK, template);
    expect(result.deleteSkipped).toBe(1);
    expect(result.deleted).toBe(0);

    expect(persistedResources()[NEEDLE]).toMatchObject({ physicalId: `phys-${NEEDLE}` });
  });

  it('keeps the state row for a REGION REFUSAL carrying the needle (issue #2301)', async () => {
    let refusal: Error | undefined;
    try {
      assertRegionMatch('us-east-1', 'us-west-2', TYPE, NEEDLE, `phys-${NEEDLE}`, 'pre-delete');
    } catch (error) {
      refusal = markNonRetryable(error as Error);
    }
    expect(refusal?.message).toContain('NotFoundException');
    deleteError = refusal;

    const result = await buildEngine().deploy(STACK, template);
    expect(result.deleteSkipped).toBe(1);
    expect(result.deleted).toBe(0);

    expect(persistedResources()[NEEDLE]).toMatchObject({ physicalId: `phys-${NEEDLE}` });
  });

  it('keeps the state row for an ABANDONED WAIT carrying the needle (issue #3236)', async () => {
    const abandoned = markWaitAbandoned(
      new Error(
        `DELETE of ${NEEDLE} was accepted by Cloud Control API, but cdkd stopped waiting for it`
      )
    );
    expect(abandoned.message).toContain('NotFoundException');
    expect(isMarkedNonRetryable(abandoned)).toBe(false);
    deleteError = abandoned;

    const result = await buildEngine().deploy(STACK, template);
    expect(result.deleteSkipped).toBe(1);
    expect(result.deleted).toBe(0);

    expect(persistedResources()[NEEDLE]).toMatchObject({ physicalId: `phys-${NEEDLE}` });
  });

  it('keeps the state row for a NOT-GONE-marked failure carrying the needle (go-to-k/cdkd#5228)', async () => {
    const notGone = markNotGone(
      new Error(`Failed to delete ECS cluster ${NEEDLE}: KeyNotFoundFault`)
    );
    expect(notGone.message).toContain('NotFoundException');
    expect(isMarkedNonRetryable(notGone)).toBe(false);
    deleteError = notGone;

    const result = await buildEngine().deploy(STACK, template);
    expect(result.deleteSkipped).toBe(1);
    expect(result.deleted).toBe(0);

    expect(persistedResources()[NEEDLE]).toMatchObject({ physicalId: `phys-${NEEDLE}` });
  });

  describe('a TRANSIENT failure carrying the needle, through withRetry (go-to-k/cdkd#5228)', () => {
    const throttle = (): Error => new Error(`Failed to delete ECS cluster ${NEEDLE}: key not found; Rate exceeded`);

    async function deployUnderFakeTimers(): Promise<{ rejected: unknown }> {
      vi.useFakeTimers();
      let settled = false;
      let rejected: unknown;
      const run = buildEngine()
        .deploy(STACK, template)
        .then(
          () => undefined,
          (e: unknown) => {
            rejected = e;
          }
        )
        .finally(() => {
          settled = true;
        });
      // The delete backoff starts at 5s and doubles, so step well past it.
      for (let i = 0; i < 300 && !settled; i++) await vi.advanceTimersByTimeAsync(1_000);
      await run;
      return { rejected };
    }

    it('is retried, and once the retries run out the state row is kept', async () => {
      deleteError = markNotGone(throttle());
      expect(isMarkedNonRetryable(deleteError)).toBe(false);

      const { rejected } = await deployUnderFakeTimers();

      expect(deleteCalls).toBe(4);
      expect(rejected).toBeUndefined();
      expect(persistedResources()[NEEDLE]).toMatchObject({ physicalId: `phys-${NEEDLE}` });
    });

    it('CONTROL — unmarked, the exhausted throttle WAS read as already deleted', async () => {
      deleteError = throttle();

      const { rejected } = await deployUnderFakeTimers();

      expect(deleteCalls).toBe(4);
      expect(rejected).toBeUndefined();
      expect(persistedResources()[NEEDLE]).toBeUndefined();
    });
  });

  const nestedChildFailure = (): string =>
    nestedStackChildFailureMessage(`${STACK}~OrderNotFoundExceptionChild`, 1, 0, false, 'cdkd state show <stack>');

  it('UNMARKED, a nested child-failure message naming the needle WAS read as already-deleted (#1889)', async () => {
    expect(nestedChildFailure()).toContain('NotFoundException');
    deleteError = new Error(nestedChildFailure());

    const result = await buildEngine().deploy(STACK, template);

    expect(result.deleted).toBe(1);
    expect(persistedResources()[NEEDLE]).toBeUndefined();
  });

  it('MARKED, the same nested child-failure message keeps the state row (#1889)', async () => {
    deleteError = markNonRetryable(new Error(nestedChildFailure()));

    const result = await buildEngine().deploy(STACK, template);
    expect(result.deleteSkipped).toBe(1);
    expect(result.deleted).toBe(0);

    expect(persistedResources()[NEEDLE]).toMatchObject({ physicalId: `phys-${NEEDLE}` });
  });

  it('keeps the state row when only the ids spell the needle (#8947)', async () => {
    deleteError = new Error(`Failed to delete ${NEEDLE} (phys-${NEEDLE}): AccessDeniedException`);

    const result = await buildEngine().deploy(STACK, template);

    expect(result.deleted).toBe(0);
    expect(persistedResources()[NEEDLE]).toMatchObject({ physicalId: `phys-${NEEDLE}` });
  });

  it('INVERTED CONTROL — a genuine not-found on the SAME name is still already-deleted', async () => {
    deleteError = new Error('Resource NotFoundException: already gone');

    const result = await buildEngine().deploy(STACK, template);

    expect(result.deleted).toBe(1);
    expect(persistedResources()[NEEDLE]).toBeUndefined();
  });
});
