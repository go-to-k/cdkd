import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { provisionResource } from '../../../src/deployment/deploy-engine/provision.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange } from '../../../src/types/state.js';
import { markAuxiliaryFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { awsSdkError, ccAlreadyExistsError } from '../_aws-sdk-error.js';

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

type StateRecord = {
  physicalId: string;
  resourceType: string;
  properties: Record<string, unknown>;
  attributes: Record<string, unknown>;
  dependencies: string[];
  provisionedBy?: 'sdk' | 'cc-api';
};

describe('DeployEngine — custom-named replacement collision', () => {
  let callOrder: string[];
  let provider: ResourceProvider;
  let createFailures: Error[];

  const TYPE = 'AWS::Pipes::Pipe';

  const alreadyExists = () =>
    ccAlreadyExistsError("CREATE failed for Pipe: Resource of type 'AWS::Pipes::Pipe' with identifier 'my-pipe' already exists.");

  const queueDeletedRecently = () =>
    new Error('Failed to create SQS queue Pipe: AWS.SimpleQueueService.QueueDeletedRecently');

  const alreadyExistSingular = () =>
    new Error('Failed to create Lambda function Pipe: Function already exist: MyStack-Pipe', {
      cause: awsSdkError('Function already exist: MyStack-Pipe'),
    });

  beforeEach(() => {
    deadline.expired = false;
    callOrder = [];
    createFailures = [];
    provider = {
      create: vi.fn().mockImplementation(async () => {
        callOrder.push('create');
        const failure = createFailures.shift();
        if (failure) throw failure;
        return { physicalId: 'my-pipe', attributes: {} };
      }),
      update: vi.fn(),
      delete: vi.fn().mockImplementation(async () => {
        callOrder.push('delete');
      }),
      getAttribute: vi.fn(),
    };
  });

  function makeEngine(opts: { replace?: boolean } = {}): InstanceType<typeof DeployEngine> {
    const mockStateBackend = { getState: vi.fn(), saveState: vi.fn().mockResolvedValue('etag-2') };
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
      getProvider: vi.fn().mockReturnValue(provider),
      // Pinned to Cloud Control: the collider holder proof accepts an identifier on that route.
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'cc-api' as const }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };

    return new DeployEngine(
      mockStateBackend as unknown as never,
      mockLockManager as unknown as never,
      mockDagBuilder as unknown as never,
      mockDiffCalculator as unknown as never,
      mockProviderRegistry as unknown as never,
      { ...(opts.replace !== undefined && { replace: opts.replace }) },
      'us-east-1'
    );
  }

  async function invokeProvision(
    engine: InstanceType<typeof DeployEngine>,
    { retain = false }: { retain?: boolean } = {}
  ): Promise<void> {
    const change: ResourceChange = {
      logicalId: 'Pipe',
      changeType: 'UPDATE',
      resourceType: TYPE,
      currentProperties: { Name: 'my-pipe', Source: 'arn:a' },
      desiredProperties: { Name: 'my-pipe', Source: 'arn:b' },
      propertyChanges: [
        { path: 'Source', oldValue: 'arn:a', newValue: 'arn:b', requiresReplacement: true },
      ],
    };
    const stateResources: Record<string, StateRecord> = {
      Pipe: {
        physicalId: 'my-pipe',
        resourceType: TYPE,
        properties: { Name: 'my-pipe', Source: 'arn:a' },
        attributes: {},
        dependencies: [],
        provisionedBy: 'cc-api',
      },
    };
    const template: CloudFormationTemplate = {
      Resources: {
        Pipe: {
          Type: TYPE,
          Properties: { Name: 'my-pipe', Source: 'arn:b' },
          ...(retain && { UpdateReplacePolicy: 'Retain' }),
        },
      },
    };
    await provisionResource(engine, 'Pipe', change, stateResources, 'MyStack', template);
  }

  it('fails with the actionable collision error without --replace (old resource untouched)', async () => {
    createFailures = [alreadyExists()];

    const err = await invokeProvision(makeEngine()).then(
      () => null,
      (e) => e as Error & { cause?: { message?: string } }
    );

    expect(err).not.toBeNull();
    expect(err!.cause?.message).toMatch(/custom-named resource requires replacing/);
    expect(err!.cause?.message).toMatch(/rename the resource/i);
    expect(err!.cause?.message).toContain(
      'or re-run with cdkd deploy --replace to delete the old resource FIRST'
    );
    expect(callOrder).toEqual(['create']);
  });

  it('fails with the actionable collision error for the SINGULAR spelling (#1625)', async () => {
    createFailures = [alreadyExistSingular()];

    const err = await invokeProvision(makeEngine()).then(
      () => null,
      (e) => e as Error & { cause?: { message?: string } }
    );

    expect(err).not.toBeNull();
    expect(err!.cause?.message).toMatch(/custom-named resource requires replacing/);
    expect(err!.cause?.message).toMatch(/cdkd deploy --replace/);
    expect(callOrder).toEqual(['create']);
  });

  it('falls back to delete-first for the SINGULAR spelling under --replace (#1625)', async () => {
    createFailures = [alreadyExistSingular()];

    await invokeProvision(makeEngine({ replace: true }));

    expect(callOrder).toEqual(['create', 'delete', 'create']);
  });

  it('falls back to delete-first under --replace and re-creates under the same name', async () => {
    createFailures = [alreadyExists()];

    await invokeProvision(makeEngine({ replace: true }));

    expect(callOrder).toEqual(['create', 'delete', 'create']);
    expect(provider.delete).toHaveBeenCalledWith(
      'Pipe',
      'my-pipe',
      TYPE,
      { Name: 'my-pipe', Source: 'arn:a' },
      {
        expectedRegion: 'us-east-1',
        forceDataDelete: false,
        deletionPolicy: 'Delete',
        stackHoldersStillAttached: true,
        recordedAttributes: {},
        maskSecrets: expect.any(Function),
        maskStackSecretNames: expect.any(Function),
      }
    );
  });

  it('does NOT delete the old resource when the collision is a replay of its own first attempt (#3972)', async () => {
    createFailures = [
      markAuxiliaryFailure(
        new ProvisioningError(
          'Failed to create Pipe: Rate exceeded',
          TYPE,
          'Pipe',
          'my-pipe',
          awsSdkError('Rate exceeded', 'ThrottlingException')
        ),
        'Pipe'
      ),
      new ProvisioningError(
        'Failed to create Pipe: Pipe my-pipe already exists.',
        TYPE,
        'Pipe',
        'my-pipe',
        awsSdkError('Pipe my-pipe already exists.', 'ConflictException')
      ),
    ];

    const err = await invokeProvision(makeEngine({ replace: true })).then(
      () => null,
      (e: unknown) => e
    );

    expect(provider.delete).not.toHaveBeenCalled();
    expect(callOrder).toEqual(['create', 'create']);
    expect(err).not.toBeNull();
  });

  it('neither the create-first attempt nor the --replace delete-first re-create sets replayingState; both pass a masker-ONLY context (#1463 inverse fence)', async () => {
    createFailures = [alreadyExists()];

    await invokeProvision(makeEngine({ replace: true }));

    const calls = vi.mocked(provider.create).mock.calls;
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call).toHaveLength(4);
      expect(Object.keys((call[3] ?? {}) as Record<string, unknown>)).toEqual(['maskSecrets']);
    }
  });

  it('refuses a same-name replacement under UpdateReplacePolicy: Retain even with --replace', async () => {
    createFailures = [alreadyExists()];

    const err = await invokeProvision(makeEngine({ replace: true }), { retain: true }).then(
      () => null,
      (e) => e as Error & { cause?: { message?: string } }
    );

    expect(err).not.toBeNull();
    expect(err!.cause?.message).toMatch(/UpdateReplacePolicy: Retain pins that resource/);
    expect(callOrder).toEqual(['create']);
  });

  it('retries the re-create while an async delete releases the name (bounded collision retry)', async () => {
    createFailures = [alreadyExists(), alreadyExists()];

    await invokeProvision(makeEngine({ replace: true }));

    expect(callOrder).toEqual(['create', 'delete', 'create', 'create']);
  }, 15_000);

  it('retries the re-create through the SQS QueueDeletedRecently cooldown (issue #1206)', async () => {
    // Makes `withRetry` single-shot: otherwise the inner retry absorbs the cooldown and hides the
    // outer filter.
    provider.disableOuterRetry = true;
    createFailures = [alreadyExists(), queueDeletedRecently()];

    await invokeProvision(makeEngine({ replace: true }));

    expect(callOrder).toEqual(['create', 'delete', 'create', 'create']);
  }, 15_000);

  it('keeps the delete-first re-create retrying through a sibling-failure interrupt: the old resource is already gone (go-to-k/cdkd#5111, A5)', async () => {
    const engine = makeEngine({ replace: true });
    const fields = engine as unknown as {
      interrupted: boolean;
      interruptCause: 'user' | 'sibling-failure' | null;
    };
    vi.mocked(provider.create).mockImplementation(async () => {
      callOrder.push('create');
      const creates = callOrder.filter((c) => c === 'create').length;
      if (creates === 1) throw alreadyExists();
      if (creates === 2) {
        fields.interrupted = true;
        fields.interruptCause = 'sibling-failure';
        throw alreadyExists();
      }
      return { physicalId: 'my-named-resource', attributes: {} };
    });

    await invokeProvision(engine);

    expect(callOrder).toEqual(['create', 'delete', 'create', 'create']);
  }, 15_000);

  it('stops the delete-first re-create retry on the user\'s interrupt, and the thrown cause says so', async () => {
    const engine = makeEngine({ replace: true });
    const fields = engine as unknown as {
      interrupted: boolean;
      interruptCause: 'user' | 'sibling-failure' | null;
      userInterrupted: boolean;
    };
    vi.mocked(provider.create).mockImplementation(async () => {
      callOrder.push('create');
      if (callOrder.filter((c) => c === 'create').length === 1) throw alreadyExists();
      fields.interrupted = true;
      fields.interruptCause = 'user';
      fields.userInterrupted = true;
      throw alreadyExists();
    });

    const err = await invokeProvision(engine).then(
      () => null,
      (e) => e as Error & { cause?: Error & { cause?: Error } }
    );

    expect(callOrder).toEqual(['create', 'delete', 'create']);
    expect(err).not.toBeNull();
    expect(err!.cause?.cause?.message).toMatch(/interrupted by user/);
  }, 15_000);

  it('reports that the old resource is already gone when the re-create ultimately fails', async () => {
    const raw = new Error('AccessDenied: not authorized');
    createFailures = [alreadyExists(), raw];

    const err = await invokeProvision(makeEngine({ replace: true })).then(
      () => null,
      (e) => e as Error & { cause?: { message?: string; cause?: unknown } }
    );

    expect(err).not.toBeNull();
    expect(err!.cause?.message).toMatch(/already deleted the old resource/);
    expect(err!.cause?.message).toMatch(/AccessDenied/);
    // `toBe` holds only with no recorded secret: the boundary masker otherwise clones the error
    // chain.
    expect(err!.cause?.cause).toBe(raw);
  });

  it('records the delete-first fallback, and only after the old resource is deleted', async () => {
    createFailures = [alreadyExists(), new Error('AccessDenied: not authorized')];
    const engine = makeEngine({ replace: true });
    await invokeProvision(engine).catch(() => undefined);
    expect(
      (engine as unknown as { replacementRun: { oldDeletedBeforeCreate: Set<string> } })
        .replacementRun.oldDeletedBeforeCreate.has('Pipe')
    ).toBe(true);
    const plain = makeEngine();
    createFailures = [alreadyExists()];
    await invokeProvision(plain).catch(() => undefined);
    expect(
      (plain as unknown as { replacementRun: { oldDeletedBeforeCreate: Set<string> } })
        .replacementRun.oldDeletedBeforeCreate.size
    ).toBe(0);
  });

  it('passes a NON-collision create failure through unchanged', async () => {
    createFailures = [new Error('AccessDenied: not authorized')];

    const err = await invokeProvision(makeEngine({ replace: true })).then(
      () => null,
      (e) => e as Error & { cause?: { message?: string } }
    );

    expect(err).not.toBeNull();
    expect(err!.cause?.message).toMatch(/AccessDenied/);
    expect(err!.cause?.message).not.toMatch(/custom-named/);
    expect(callOrder).toEqual(['create']);
  });

  it('stops the delete-first re-create retry once the deadline timing it fired, without waiting out a backoff (#8836)', async () => {
    createFailures = [alreadyExists(), alreadyExists()];
    vi.mocked(provider.create).mockImplementation(async () => {
      callOrder.push('create');
      if (callOrder.filter((c) => c === 'create').length === 2) deadline.expired = true;
      const failure = createFailures.shift();
      if (failure) throw failure;
      return { physicalId: 'my-pipe', attributes: {} };
    });

    const started = Date.now();
    const err = await invokeProvision(makeEngine({ replace: true })).then(
      () => null,
      (e: unknown) => e as Error
    );

    expect(err).not.toBeNull();
    expect(callOrder).toEqual(['create', 'delete', 'create']);
    // Stays below the 2s first backoff, proving no backoff was waited out.
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(String(err)).not.toMatch(/not started/);
  });
});
