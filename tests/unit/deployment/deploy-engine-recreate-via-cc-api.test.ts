/**
 * Unit-level coverage of the `--recreate-via-cc-api` engine wire-through
 * (issue [#615]). The full happy path is verified end-to-end by
 * `tests/integration/recreate-via-cc-api/verify.sh`; this file covers
 * the failure path that the integ does NOT exercise:
 *
 *   - The destroy of the OLD resource throws → the engine re-throws
 *     (does NOT warn-and-continue, which is the legacy
 *     property-driven-replacement behavior). The re-throw is
 *     load-bearing — a swallowed destroy failure would produce a
 *     confusing `AlreadyExists` during the subsequent CREATE, since
 *     the recreate-via-cc-api path uses destroy-then-create ordering
 *     specifically because the user-supplied physical name collides
 *     with the still-alive old resource.
 *
 * Also covers the happy-path wire-through assertions a mocked test can
 * make cheaply:
 *
 *   - The destroy is called BEFORE the create (mocked provider
 *     instrumentation records the order).
 *   - The CREATE-side `getProviderFor` receives the synthetic
 *     `provisionedBy: 'cc-api'` hint so the sticky rule routes via CC
 *     even when the template carries no SDK-unwired property.
 *   - The DESTROY-side `getProviderFor` receives the RECORDED
 *     `provisionedBy` from existing state (SDK for the legacy case),
 *     so the destroy hits the right provider.
 *   - The new state record stamps `provisionedBy: 'cc-api'` so every
 *     subsequent op routes via CC (sticky).
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { provisionResource as provisionResourceFn } from '../../../src/deployment/deploy-engine/provision.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

// go-to-k/cdkd#4438: a Retain that leaves the old resource alive rotates the
// stack's create-token nonce; the type filter lives in the ledger module.
const noteRetained = vi.hoisted(() =>
  vi.fn(async (_resourceType: string, _logicalId: string) => undefined)
);
vi.mock('../../../src/provisioning/providers/create-token-ledger.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/provisioning/providers/create-token-ledger.js')
  >('../../../src/provisioning/providers/create-token-ledger.js');
  return { ...actual, noteRetainedResource: noteRetained };
});
beforeEach(() => {
  noteRetained.mockClear();
});

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((value: unknown) => Promise.resolve(value)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

// Bypass the per-resource-deadline wrapper so the recreate code path
// runs synchronously without the timer / `Promise.race` plumbing.
const deadline = vi.hoisted(() => ({ expired: false }));
vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
  // go-to-k/cdkd#8836: a case flips it to simulate the deadline firing.
  enclosingDeadlineExpired: () => deadline.expired,
}));

/**
 * The stack the recreate targets are validated against, and the stack the
 * engine is driven with. They must be the SAME string: since issue #2567 the
 * engine honours a target only in the stack the pre-flight validated it in.
 */
const STACK_NAME = 'MyStack';

describe('DeployEngine — --recreate-via-cc-api wire-through (#615)', () => {
  let callOrder: string[];
  let sdkProvider: ResourceProvider;
  let ccProvider: ResourceProvider;
  /** What the registry answers for `ccRouteUnavailableReason` (issue #3899). */
  let ccRouteUnavailable: string | undefined;
  let getProviderForCalls: Array<{
    resourceType: string;
    provisionedBy?: 'sdk' | 'cc-api';
    properties?: unknown;
  }>;

  beforeEach(() => {
    deadline.expired = false;
    callOrder = [];
    getProviderForCalls = [];
    ccRouteUnavailable = undefined;

    sdkProvider = {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn().mockImplementation(async () => {
        callOrder.push('sdk.delete');
      }),
      getAttribute: vi.fn(),
    };
    ccProvider = {
      create: vi.fn().mockImplementation(async () => {
        callOrder.push('cc.create');
        return { physicalId: 'new-cc-pid', attributes: {} };
      }),
      update: vi.fn(),
      delete: vi.fn(),
      getAttribute: vi.fn(),
    };
  });

  function makeEngine(): InstanceType<typeof DeployEngine> {
    const mockStateBackend = {
      getState: vi.fn(),
      saveState: vi.fn().mockResolvedValue('etag-2'),
    };
    const mockLockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
    const mockDagBuilder = {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    };
    const mockDiffCalculator = {
      calculateDiff: vi.fn().mockResolvedValue(new Map<string, ResourceChange>()),
      hasChanges: vi.fn().mockReturnValue(false),
      filterByType: vi.fn().mockReturnValue([]),
    };

    const mockProviderRegistry = {
      // Route based on the `provisionedBy` hint we pass — emulates the
      // real registry's rule 2 (sticky CC) without standing up the
      // whole property-coverage matrix.
      getProvider: vi.fn().mockReturnValue(sdkProvider),
      getProviderFor: vi.fn().mockImplementation((input: {
        resourceType: string;
        provisionedBy?: 'sdk' | 'cc-api';
        properties?: unknown;
      }) => {
        getProviderForCalls.push({
          resourceType: input.resourceType,
          ...(input.provisionedBy !== undefined && { provisionedBy: input.provisionedBy }),
          ...(input.properties !== undefined && { properties: input.properties }),
        });
        if (input.provisionedBy === 'cc-api') {
          return { provider: ccProvider, provisionedBy: 'cc-api' as const };
        }
        return { provider: sdkProvider, provisionedBy: 'sdk' as const };
      }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockImplementation(() => ccRouteUnavailable),
    };

    return new DeployEngine(
      mockStateBackend as unknown as never,
      mockLockManager as unknown as never,
      mockDagBuilder as unknown as never,
      mockDiffCalculator as unknown as never,
      mockProviderRegistry as unknown as never,
      {
        recreateTargets: {
          stackName: STACK_NAME,
          viaCcApi: new Set(['MyLambda']),
          viaSdkProvider: new Set<string>(),
        },
      },
      'us-east-1'
    );
  }

  /**
   * Reach into the engine's private `provisionResource` to exercise
   * the UPDATE branch directly. Mirrors the call signature the
   * top-level `executeDeployment` path uses internally.
   */
  async function invokeProvision(
    engine: InstanceType<typeof DeployEngine>,
    change: ResourceChange,
    stateResources: Record<string, { physicalId: string; resourceType: string; properties: Record<string, unknown>; attributes: Record<string, unknown>; dependencies: string[]; provisionedBy?: 'sdk' | 'cc-api' }>,
    template: CloudFormationTemplate
  ): Promise<void> {
    await provisionResourceFn(
      engine,
      'MyLambda',
      change,
      stateResources as unknown as Record<string, never>,
      STACK_NAME,
      template
    );
  }

  function makeUpdateChange(): ResourceChange {
    return {
      logicalId: 'MyLambda',
      changeType: 'UPDATE',
      resourceType: 'AWS::Lambda::Function',
      // Desired must differ from current so the early no-op short-circuit
      // (JSON.stringify-equality skip) does NOT fire and the recreate
      // replacement code path actually runs.
      currentProperties: { Runtime: 'nodejs20.x' },
      desiredProperties: { Runtime: 'nodejs22.x' },
      // No `requiresReplacement: true` — the recreate flag is the
      // only signal driving the replacement code path.
      propertyChanges: [
        { path: 'Runtime', oldValue: 'nodejs20.x', newValue: 'nodejs22.x', requiresReplacement: false },
      ],
    };
  }

  function makeState(): Record<
    string,
    {
      physicalId: string;
      resourceType: string;
      properties: Record<string, unknown>;
      attributes: Record<string, unknown>;
      dependencies: string[];
      provisionedBy?: 'sdk' | 'cc-api';
    }
  > {
    return {
      MyLambda: {
        physicalId: 'old-sdk-pid',
        resourceType: 'AWS::Lambda::Function',
        properties: { Runtime: 'nodejs20.x' },
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk',
      },
    };
  }

  function makeTemplate(): CloudFormationTemplate {
    return {
      Resources: {
        MyLambda: {
          Type: 'AWS::Lambda::Function',
          Properties: { Runtime: 'nodejs20.x' },
        },
      },
    };
  }

  it('destroys the OLD resource BEFORE creating the new one (destroy-then-create order)', async () => {
    const engine = makeEngine();
    await invokeProvision(engine, makeUpdateChange(), makeState(), makeTemplate());
    expect(callOrder).toEqual(['sdk.delete', 'cc.create']);
  });

  it('routes the destroy via the recorded provisionedBy (SDK) AND the create via the forced cc-api hint', async () => {
    const engine = makeEngine();
    await invokeProvision(engine, makeUpdateChange(), makeState(), makeTemplate());
    // First getProviderFor call: the live-progress label's peek (CREATE/UPDATE
    // routes via getProviderFor with the recorded sticky provisionedBy hint).
    // Subsequent calls: the replace-decision (provisionedBy: 'cc-api' forced)
    // and the old-delete-provider (recorded 'sdk').
    const replaceCall = getProviderForCalls.find(
      (c) => c.provisionedBy === 'cc-api'
    );
    const destroyCall = getProviderForCalls.find(
      (c) => c.provisionedBy === 'sdk' && c.properties === undefined
    );
    expect(replaceCall).toBeDefined();
    expect(destroyCall).toBeDefined();
  });

  it('stamps the new state record with provisionedBy: cc-api so subsequent deploys take the sticky CC path', async () => {
    const engine = makeEngine();
    const state = makeState();
    await invokeProvision(engine, makeUpdateChange(), state, makeTemplate());
    expect(state.MyLambda?.provisionedBy).toBe('cc-api');
    expect(state.MyLambda?.physicalId).toBe('new-cc-pid');
  });

  describe('the retain verdict this arm records for the rollback (issue #2603)', () => {
    // Coverage gap found by the test reviewer on PR 2634: three engine sites
    // call `retainedOldOnReplacement.add`, and this `--recreate-via-*` one
    // could stop recording with the whole suite green. The Set is what the
    // `completedOperations.push` site stamps `oldResourceRetained` from, and
    // `classifyRollbackOp` then chooses re-adopt vs re-create off that stamp —
    // so a missing entry here makes a rollback RE-CREATE a resource this arm
    // deliberately left running.
    const retainedSet = (engine: InstanceType<typeof DeployEngine>): Set<string> =>
      (engine as unknown as { replacementRun: { retainedOldOnReplacement: Set<string> } })
        .replacementRun.retainedOldOnReplacement;

    function templateWithRetain(): CloudFormationTemplate {
      return {
        Resources: {
          MyLambda: {
            Type: 'AWS::Lambda::Function',
            Properties: { Runtime: 'nodejs20.x' },
            UpdateReplacePolicy: 'Retain',
          },
        },
      };
    }

    it('records the logical id when Retain makes this arm leak the old resource', async () => {
      const engine = makeEngine();
      const state = makeState();
      await invokeProvision(engine, makeUpdateChange(), state, templateWithRetain());
      expect([...retainedSet(engine)]).toEqual(['MyLambda']);
      // go-to-k/cdkd#4438: the kept resource holds the stack's create token.
      expect(noteRetained).toHaveBeenCalledWith('AWS::Lambda::Function', 'MyLambda');
      // The verdict has to match what the arm DID: under Retain this path
      // warns and skips the destroy entirely.
      expect(sdkProvider.delete).not.toHaveBeenCalled();
    });

    it('records NOTHING on the default arm, which destroys the old resource', async () => {
      const engine = makeEngine();
      await invokeProvision(engine, makeUpdateChange(), makeState(), makeTemplate());
      expect([...retainedSet(engine)]).toEqual([]);
      expect(noteRetained).not.toHaveBeenCalled();
      expect(sdkProvider.delete).toHaveBeenCalled();
    });
  });

  it('re-throws when the destroy fails — does NOT warn-and-continue (load-bearing for the destroy-then-create path)', async () => {
    // Override sdkProvider.delete to reject.
    sdkProvider.delete = vi.fn().mockImplementation(async () => {
      throw new Error('AWS SDK: ResourceNotFoundException (transient)');
    });
    const engine = makeEngine();
    // The engine's provisionResource catch wraps errors in
    // ProvisioningError; the original "Failed to destroy old resource"
    // is the `cause`. Both the wrapped surface AND the inner cause
    // matter: the inner message proves the recreate-specific re-throw
    // fired (not a swallowed-then-failed-create chain), and the wrap
    // means the deploy engine's standard rollback path treats the
    // failure consistently with other provisioning failures.
    try {
      await invokeProvision(engine, makeUpdateChange(), makeState(), makeTemplate());
      throw new Error('expected provisionResource to throw');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toMatch(/Failed to update resource MyLambda/);
      const cause = error instanceof Error ? (error as Error & { cause?: Error }).cause : undefined;
      const causeMsg = cause instanceof Error ? cause.message : String(cause);
      expect(causeMsg).toMatch(/Failed to destroy old resource MyLambda/);
    }
    // The re-throw fires BEFORE any create attempt — verifies the
    // engine doesn't swallow-and-create-anyway (which would hit the
    // AlreadyExists collision the destroy-then-create order was designed
    // to avoid).
    expect(ccProvider.create).not.toHaveBeenCalled();
  });

  describe('a type Cloud Control cannot create (issue #3899)', () => {
    // `validateRecreateTargets` refuses such a type pre-flight (#3887); this is
    // the engine's own guard, for a caller that hands it recreate targets
    // without running that validator. `forceCcApi` routes the create to Cloud
    // Control whatever the type, so without the guard the old resource is
    // deleted and the create then fails.
    it('refuses BEFORE the old resource is deleted, naming the reason', async () => {
      ccRouteUnavailable = 'no Cloud Control handlers';
      const engine = makeEngine();

      const err = await invokeProvision(
        engine,
        makeUpdateChange(),
        makeState(),
        makeTemplate()
      ).then(
        () => null,
        (e) => (e as { cause?: unknown }).cause as Error & { code?: string }
      );

      expect(err).not.toBeNull();
      expect(err!.code).toBe('RECREATE_TARGETS_INVALID');
      expect(err!.message).toContain('no Cloud Control handlers');
      expect(err!.message).toContain('Nothing was deleted');
      expect(isMarkedNonRetryable(err)).toBe(true);
      expect(sdkProvider.delete).not.toHaveBeenCalled();
      expect(ccProvider.create).not.toHaveBeenCalled();
      expect(callOrder).toEqual([]);
    });

    it('refuses a cc-broken TEMPLATE type before deleting anything (issue #4119)', async () => {
      const state = makeState();
      state.MyLambda!.resourceType = 'AWS::Scheduler::Schedule';
      const template = makeTemplate();
      template.Resources!['MyLambda']!.Type = 'AWS::Scheduler::Schedule';
      const change = { ...makeUpdateChange(), resourceType: 'AWS::Scheduler::Schedule' };
      const engine = makeEngine();

      const err = await invokeProvision(engine, change, state, template).then(
        () => null,
        (e) => (e as { cause?: unknown }).cause as Error & { code?: string }
      );

      expect(err).not.toBeNull();
      expect(err!.code).toBe('RECREATE_TARGETS_INVALID');
      expect(err!.message).toContain("Cloud Control's handler cannot manage this type correctly");
      expect(err!.message).toContain('Nothing was deleted');
      expect(isMarkedNonRetryable(err)).toBe(true);
      expect(callOrder).toEqual([]);
    });

    it('asks about the TEMPLATE type', async () => {
      // A Type-change row, so the two candidate types differ.
      const state = makeState();
      state.MyLambda!.resourceType = 'AWS::SQS::Queue';
      const engine = makeEngine();
      await invokeProvision(engine, makeUpdateChange(), state, makeTemplate());
      const registry = (engine as unknown as {
        providerRegistry: { ccRouteUnavailableReason: ReturnType<typeof vi.fn> };
      }).providerRegistry;
      expect(registry.ccRouteUnavailableReason).toHaveBeenCalledWith('AWS::Lambda::Function');
      expect(registry.ccRouteUnavailableReason).not.toHaveBeenCalledWith('AWS::SQS::Queue');
      // The type is routable, so the recreate ran.
      expect(callOrder).toEqual(['sdk.delete', 'cc.create']);
    });
  });

  it('stops the re-create retry once the deadline timing it fired, without waiting out a backoff (#8836)', async () => {
    // The re-create collides while the old copy's name is still releasing,
    // and the deadline fires during that attempt.
    vi.mocked(ccProvider.create).mockImplementation(async () => {
      callOrder.push('cc.create');
      deadline.expired = true;
      throw new Error('Resource of type AWS::Pipes::Pipe with identifier my-pipe already exists.');
    });

    const started = Date.now();
    const err = await invokeProvision(makeEngine(), makeUpdateChange(), makeState(), makeTemplate()).then(
      () => null,
      (e: unknown) => e as Error
    );

    expect(err).not.toBeNull();
    expect(callOrder).toEqual(['sdk.delete', 'cc.create']);
    // The 2 s first backoff never ran, and the refusal is the collision,
    // not the engine's "not started" refusal of a later attempt.
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(String(err)).not.toMatch(/not started/);
  });
});
