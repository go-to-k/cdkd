import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { provisionResource as provisionResourceFn } from '../../../src/deployment/deploy-engine/provision.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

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

const deadline = vi.hoisted(() => ({ expired: false }));
vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
  enclosingDeadlineExpired: () => deadline.expired,
}));

const STACK_NAME = 'MyStack';

describe('DeployEngine — --recreate-via-cc-api wire-through (#615)', () => {
  let callOrder: string[];
  let sdkProvider: ResourceProvider;
  let ccProvider: ResourceProvider;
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
      // Desired must differ from current, or the no-op short-circuit skips the recreate path.
      currentProperties: { Runtime: 'nodejs20.x' },
      desiredProperties: { Runtime: 'nodejs22.x' },
      // Keep requiresReplacement false: the recreate flag must be the only signal driving the
      // replacement.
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
    // The first getProviderFor call is the progress label's peek, so find the call by its 'cc-api'
    // hint.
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
      expect(noteRetained).toHaveBeenCalledWith('AWS::Lambda::Function', 'MyLambda', 'old-sdk-pid');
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
    sdkProvider.delete = vi.fn().mockImplementation(async () => {
      throw new Error('AWS SDK: ResourceNotFoundException (transient)');
    });
    const engine = makeEngine();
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
    expect(ccProvider.create).not.toHaveBeenCalled();
  });

  describe('a type Cloud Control cannot create (issue #3899)', () => {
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
      // A Type change, so the two candidate types differ.
      const state = makeState();
      state.MyLambda!.resourceType = 'AWS::SQS::Queue';
      const engine = makeEngine();
      await invokeProvision(engine, makeUpdateChange(), state, makeTemplate());
      const registry = (engine as unknown as {
        providerRegistry: { ccRouteUnavailableReason: ReturnType<typeof vi.fn> };
      }).providerRegistry;
      expect(registry.ccRouteUnavailableReason).toHaveBeenCalledWith('AWS::Lambda::Function');
      expect(registry.ccRouteUnavailableReason).not.toHaveBeenCalledWith('AWS::SQS::Queue');
      expect(callOrder).toEqual(['sdk.delete', 'cc.create']);
    });
  });

  it('stops the re-create retry once the deadline timing it fired, without waiting out a backoff (#8836)', async () => {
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
    // Under 1.5 s proves the 2 s first backoff never ran.
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(String(err)).not.toMatch(/not started/);
  });
});
