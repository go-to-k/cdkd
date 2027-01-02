import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { provisionResource as provisionResourceFn } from '../../../src/deployment/deploy-engine/provision.js';
import { getLogger } from '../../../src/utils/logger.js';
import { withStackScope } from '../../../src/provisioning/resource-name.js';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../src/utils/error-handler.js';
import {
  hasRedactedCause,
  isMarkedNonRetryable,
  isUpdateUnsupportedError,
  markNonRetryable,
} from '../../../src/deployment/retryable-errors.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import { ccUpdateUnsupportedRejection, handleErrorWrapper } from '../_cc-unsupported-action.js';
import type { ResourceChange } from '../../../src/types/state.js';
import { awsSdkError } from '../_aws-sdk-error.js';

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

vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

type StateRecord = {
  physicalId: string;
  resourceType: string;
  properties: Record<string, unknown>;
  attributes: Record<string, unknown>;
  dependencies: string[];
  provisionedBy?: 'sdk' | 'cc-api';
  updateReplacePolicy?: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate';
};

describe('DeployEngine — --replace wire-through', () => {
  let callOrder: string[];
  let provider: ResourceProvider;
  let updateRejection: (resourceType: string, logicalId: string) => unknown;

  beforeEach(() => {
    callOrder = [];
    updateRejection = (rt, logicalId) =>
      new ResourceUpdateNotSupportedError(
        rt,
        logicalId,
        'immutable on AWS — there is no update API; replacement required'
      );
    provider = {
      create: vi.fn().mockImplementation(async () => {
        callOrder.push('create');
        return { physicalId: 'new-pid', attributes: {} };
      }),
      update: vi.fn().mockImplementation(async (logicalId: string, _p: string, rt: string) => {
        callOrder.push('update');
        throw updateRejection(rt, logicalId);
      }),
      delete: vi.fn().mockImplementation(async () => {
        callOrder.push('delete');
      }),
      getAttribute: vi.fn(),
    };
  });

  function makeEngine(opts: {
    replace?: boolean;
    forceStatefulRecreation?: boolean;
  }): InstanceType<typeof DeployEngine> {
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
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi
        .fn()
        .mockReturnValue({ provider, provisionedBy: 'sdk' as const }),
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
      {
        ...(opts.replace !== undefined && { replace: opts.replace }),
        ...(opts.forceStatefulRecreation !== undefined && {
          forceStatefulRecreation: opts.forceStatefulRecreation,
        }),
      },
      'us-east-1'
    );
  }

  async function invokeProvision(
    engine: InstanceType<typeof DeployEngine>,
    resourceType: string,
    updateReplacePolicy?: 'Delete' | 'Retain' | 'Snapshot',
    recordedUpdateReplacePolicy?: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate',
    bags?: {
      recorded?: Record<string, unknown>;
      desired?: Record<string, unknown>;
      observed?: Record<string, unknown>;
    },
    // The default id takes the user-supplied name branch; the GENERATED branch needs
    // `${stackName}-${logicalId}` inside `withStackScope`.
    physicalId = 'old-pid'
  ): Promise<Record<string, StateRecord>> {
    const recordedProps = bags?.recorded ?? { Mode: 'a' };
    const desiredProps = bags?.desired ?? { Mode: 'b' };
    const change: ResourceChange = {
      logicalId: 'MyResource',
      changeType: 'UPDATE',
      resourceType,
      currentProperties: recordedProps,
      desiredProperties: desiredProps,
      propertyChanges: [
        {
          path: Object.keys(recordedProps)[0] ?? 'Mode',
          oldValue: Object.values(recordedProps)[0] ?? 'a',
          newValue: Object.values(desiredProps)[0] ?? 'b',
          requiresReplacement: false,
        },
      ],
    };
    const stateResources: Record<string, StateRecord> = {
      MyResource: {
        physicalId,
        resourceType,
        properties: recordedProps,
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk',
        ...(bags?.observed !== undefined && { observedProperties: bags.observed }),
        ...(recordedUpdateReplacePolicy !== undefined && {
          updateReplacePolicy: recordedUpdateReplacePolicy,
        }),
      },
    };
    const template: CloudFormationTemplate = {
      Resources: {
        MyResource: {
          Type: resourceType,
          Properties: { Mode: 'a' },
          ...(updateReplacePolicy !== undefined && { UpdateReplacePolicy: updateReplacePolicy }),
        },
      },
    };
    await provisionResourceFn(
      engine,
      'MyResource',
      change,
      stateResources as unknown as Record<string, never>,
      'MyStack',
      template
    );
    return stateResources;
  }

  it('replace=true on a non-stateful type falls back to DELETE then CREATE', async () => {
    const engine = makeEngine({ replace: true });
    await invokeProvision(engine, 'AWS::Glue::SecurityConfiguration');
    expect(callOrder).toEqual(['update', 'delete', 'create']);
  });

  it('the update-failure replacement create passes a masker-ONLY context, never replayingState (#1463 inverse fence)', async () => {
    // Assert the context's exact key set, so `replayingState` or any other new field on a
    // template-driven create fails.
    const engine = makeEngine({ replace: true });
    await invokeProvision(engine, 'AWS::Glue::SecurityConfiguration');
    const calls = vi.mocked(provider.create).mock.calls;
    expect(calls).toHaveLength(1);
    for (const call of calls) {
      expect(call).toHaveLength(4);
      expect(Object.keys((call[3] ?? {}) as Record<string, unknown>)).toEqual(['maskSecrets']);
    }
  });

  it('without --replace the ResourceUpdateNotSupportedError propagates (deploy fails)', async () => {
    const engine = makeEngine({});
    const err = await invokeProvision(engine, 'AWS::Glue::SecurityConfiguration').then(
      () => null,
      (e) => e as Error & { cause?: unknown }
    );
    expect(err).not.toBeNull();
    expect(err!.cause).toBeInstanceOf(ResourceUpdateNotSupportedError);
    expect(callOrder).toEqual(['update']);
  });

  it('a non-retryable ProvisioningError (a rotated secret-derived address) is never replaced, even under --replace + Retain (go-to-k/cdkd#4275)', async () => {
    updateRejection = (rt, logicalId) =>
      markNonRetryable(
        new ProvisioningError('the value its secret now resolves to addresses a different target group', rt, logicalId, 'old-pid')
      );
    for (const policy of ['Retain', undefined] as const) {
      callOrder = [];
      const err = await invokeProvision(
        makeEngine({ replace: true }),
        'AWS::RDS::DBProxyTargetGroup',
        policy
      ).then(
        () => null,
        (e) => e as Error
      );
      expect(err).not.toBeNull();
      expect(callOrder).toEqual(['update']);
    }
    expect(provider.create).not.toHaveBeenCalled();
  });

  it('without --replace a typed rejection quoting "does not support UPDATE" still propagates (issue #3757)', async () => {
    updateRejection = (rt, logicalId) =>
      new ResourceUpdateNotSupportedError(
        rt,
        logicalId,
        `renaming to 'does not support UPDATE' requires --replace`
      );
    const err = await invokeProvision(makeEngine({}), 'AWS::Glue::SecurityConfiguration').then(
      () => null,
      (e) => e as Error & { cause?: unknown }
    );
    expect(err).not.toBeNull();
    expect(err!.cause).toBeInstanceOf(ResourceUpdateNotSupportedError);
    expect(callOrder).toEqual(['update']);
  });

  it('replace=true on a STATEFUL type is blocked without --force-stateful-recreation', async () => {
    const engine = makeEngine({ replace: true });
    const err = await invokeProvision(engine, 'AWS::DynamoDB::Table').then(
      () => null,
      (e) => e as Error & { cause?: { message?: string } }
    );
    expect(err).not.toBeNull();
    expect(err!.cause?.message).toMatch(/--force-stateful-recreation/);
    expect(callOrder).toEqual(['update']);
  });

  it('replace=true + --force-stateful-recreation replaces a stateful type', async () => {
    const engine = makeEngine({ replace: true, forceStatefulRecreation: true });
    await invokeProvision(engine, 'AWS::DynamoDB::Table');
    expect(callOrder).toEqual(['update', 'delete', 'create']);
    expect(provider.delete).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ forceDataDelete: true, stackHoldersStillAttached: true })
    );
  });

  it('replace=true on an S3 bucket is blocked without --force-stateful-recreation (no mid-deploy probe)', async () => {
    const engine = makeEngine({ replace: true });
    const err = await invokeProvision(engine, 'AWS::S3::Bucket').then(
      () => null,
      (e) => e as Error & { cause?: { message?: string } }
    );
    expect(err).not.toBeNull();
    expect(err!.cause?.message).toMatch(/--force-stateful-recreation/);
    expect(callOrder).toEqual(['update']);
  });

  describe('the Cloud Control auto-fallback consults the same stateful guard (issue #2514)', () => {
    // Production shape: `UnsupportedActionException` is only the raw error's `name`, not its
    // message; `handleError` wraps it as `cause`.
    function rejectWith(message: string): void {
      updateRejection = (rt, logicalId) => {
        const raw = new Error(message);
        raw.name = 'UnsupportedActionException';
        return handleErrorWrapper(rt, logicalId, raw, 'old-pid');
      };
    }

    it("does NOT replace on AWS's prose flat at the top level (issue #3810)", async () => {
      updateRejection = () =>
        new Error('Resource type AWS::Glue::SecurityConfiguration does not support UPDATE action');
      const err = await invokeProvision(makeEngine({}), 'AWS::Glue::SecurityConfiguration').then(
        () => null,
        (e) => e as Error
      );
      expect(err).not.toBeNull();
      expect(provider.delete).not.toHaveBeenCalled();
      expect(provider.create).not.toHaveBeenCalled();
      expect(callOrder).toEqual(['update']);
    });

    it('does NOT replace on a cdkd refusal quoting a template value that carries the phrase (issue #3810)', async () => {
      updateRejection = (rt, logicalId) =>
        new ProvisioningError(
          `${rt} DynamoDBConfig.DeltaSyncConfig.DeltaSyncTableTTL must be a number of minutes ` +
            `(CFn types it as a string), got "does not support UPDATE" — cdkd refuses to drop ` +
            `it silently`,
          rt,
          logicalId
        );
      const err = await invokeProvision(makeEngine({}), 'AWS::AppSync::DataSource').then(
        () => null,
        (e) => e as Error
      );
      expect(err).not.toBeNull();
      expect(provider.delete).not.toHaveBeenCalled();
      expect(callOrder).toEqual(['update']);
    });

      it("blocks a STATEFUL type with no flags at all — production's object graph", async () => {
        updateRejection = (rt, logicalId) => ccUpdateUnsupportedRejection(rt, logicalId, 'old-pid');
        const engine = makeEngine({});
        const err = await invokeProvision(engine, 'AWS::DynamoDB::Table').then(
          () => null,
          (e) => e as Error & { cause?: { message?: string; code?: string } }
        );
        expect(err).not.toBeNull();
        expect(err!.cause?.code).toBe('STATEFUL_REPLACE_BLOCKED');
        expect(err!.cause?.message).toMatch(/--force-stateful-recreation/);
        expect(provider.delete).not.toHaveBeenCalled();
        expect(provider.create).not.toHaveBeenCalled();
        expect(callOrder).toEqual(['update']);
      });

    it('blocks an S3 bucket conservatively (no mid-deploy object-count probe)', async () => {
      rejectWith('Resource type AWS::S3::Bucket does not support UPDATE action');
      const engine = makeEngine({});
      const err = await invokeProvision(engine, 'AWS::S3::Bucket').then(
        () => null,
        (e) => e as Error & { cause?: { message?: string; code?: string } }
      );
      expect(err).not.toBeNull();
      expect(err!.cause?.code).toBe('STATEFUL_REPLACE_BLOCKED');
      expect(provider.delete).not.toHaveBeenCalled();
      expect(callOrder).toEqual(['update']);
    });

    it('still auto-replaces a NON-stateful type with no flags (the fallback itself is unchanged)', async () => {
      rejectWith(
        'Resource type AWS::Glue::SecurityConfiguration does not support UPDATE action'
      );
      const engine = makeEngine({});
      await invokeProvision(engine, 'AWS::Glue::SecurityConfiguration');
      expect(callOrder).toEqual(['update', 'delete', 'create']);
    });

    it('--force-stateful-recreation ALONE (no --replace) lets a stateful type through and carries the consent to the delete', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      const engine = makeEngine({ forceStatefulRecreation: true });
      await invokeProvision(engine, 'AWS::DynamoDB::Table');
      expect(callOrder).toEqual(['update', 'delete', 'create']);
      expect(provider.delete).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ forceDataDelete: true })
      );
    });

    it('names the trigger the user actually hit — the CC arm never tells them to pass --replace', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      const ccErr = await invokeProvision(makeEngine({}), 'AWS::DynamoDB::Table').then(
        () => null,
        (e) => e as Error & { cause?: { message?: string } }
      );
      expect(ccErr!.cause?.message).toMatch(/cannot be updated in place by the provisioning layer/);
      expect(ccErr!.cause?.message).not.toMatch(/--replace/);

      callOrder = [];
      updateRejection = (rt, logicalId) => new ResourceUpdateNotSupportedError(rt, logicalId);
      const replaceErr = await invokeProvision(
        makeEngine({ replace: true }),
        'AWS::DynamoDB::Table'
      ).then(
        () => null,
        (e) => e as Error & { cause?: { message?: string } }
      );
      expect(replaceErr!.cause?.message).toMatch(/--replace would DELETE \+ CREATE/);
    });

    it('EXEMPTS a stateful type under UpdateReplacePolicy: Retain, retaining the old resource (issue #2518)', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      await invokeProvision(makeEngine({}), 'AWS::DynamoDB::Table', 'Retain');
      expect(callOrder).toEqual(['update', 'create']);
      expect(provider.delete).not.toHaveBeenCalled();
    });

    it('deletes the old resource when the template declares NO Retain (the exemption is conditional)', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      await invokeProvision(makeEngine({ forceStatefulRecreation: true }), 'AWS::DynamoDB::Table');
      expect(callOrder).toEqual(['update', 'delete', 'create']);
    });

    it('reads Retain from the TEMPLATE for the retain decision too, not from the state record', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      const err = await invokeProvision(
        makeEngine({}),
        'AWS::DynamoDB::Table',
        undefined,
        'Retain'
      ).then(
        () => null,
        (e) => e as Error & { cause?: { code?: string } }
      );
      expect(err).not.toBeNull();
      expect(err!.cause?.code).toBe('STATEFUL_REPLACE_BLOCKED');
      expect(provider.delete).not.toHaveBeenCalled();
    });

    it('a state-recorded Snapshot does not resurrect the delete under a template Retain', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      await invokeProvision(makeEngine({}), 'AWS::DynamoDB::Table', 'Retain', 'Snapshot');
      expect(callOrder).toEqual(['update', 'create']);
      expect(provider.delete).not.toHaveBeenCalled();
    });

    it('refuses with NAMED_REPLACEMENT_COLLISION when the retained resource still holds the name', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      vi.mocked(provider.create).mockImplementation(async () => {
        callOrder.push('create');
        throw awsSdkError('Table already exists: my-table');
      });
      const err = await invokeProvision(makeEngine({}), 'AWS::DynamoDB::Table', 'Retain').then(
        () => null,
        (e) => e as Error & { cause?: { message?: string; code?: string } }
      );
      expect(err).not.toBeNull();
      expect(err!.cause?.code).toBe('NAMED_REPLACEMENT_COLLISION');
      expect(err!.cause?.message).toMatch(/UpdateReplacePolicy: Retain pins that resource/);
      expect(err!.cause?.message).toMatch(/Removing UpdateReplacePolicy: Retain/);
      expect(provider.delete).not.toHaveBeenCalled();
    });

    it('marks both Retain refusals non-retryable, and chains the create rejection on the collision one', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      vi.mocked(provider.create).mockImplementation(async () => {
        callOrder.push('create');
        throw awsSdkError('Table already exists: my-table');
      });
      const collision = await invokeProvision(makeEngine({}), 'AWS::DynamoDB::Table', 'Retain').then(
        () => null,
        (e) => e as Error & { cause?: Error & { cause?: Error; code?: string } }
      );
      expect(collision!.cause?.code).toBe('NAMED_REPLACEMENT_COLLISION');
      expect(isMarkedNonRetryable(collision!.cause!)).toBe(true);
      expect(collision!.cause?.cause?.message).toBe('Table already exists: my-table');

      callOrder = [];
      vi.mocked(provider.create).mockImplementation(async () => {
        callOrder.push('create');
        return { physicalId: 'old-pid', attributes: {} };
      });
      const idempotent = await invokeProvision(
        makeEngine({}),
        'AWS::DynamoDB::Table',
        'Retain'
      ).then(
        () => null,
        (e) => e as Error & { cause?: Error & { cause?: unknown; code?: string } }
      );
      expect(idempotent!.cause?.code).toBe('NAMED_REPLACEMENT_IDEMPOTENT_CREATE');
      expect(isMarkedNonRetryable(idempotent!.cause!)).toBe(true);
      expect(idempotent!.cause?.cause).toBeUndefined();
    });

    it('neither Retain refusal can re-fire the fallback it was raised from', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      vi.mocked(provider.create).mockImplementation(async () => {
        callOrder.push('create');
        throw awsSdkError('Table already exists: my-table');
      });
      const err = await invokeProvision(makeEngine({}), 'AWS::DynamoDB::Table', 'Retain').then(
        () => null,
        (e) => e as Error
      );
      expect(isUpdateUnsupportedError(err!, 'MyResource')).toBe(false);
      expect(isUpdateUnsupportedError(err!.cause as Error, 'MyResource')).toBe(false);
    });

    it('leaves a NON-Retain create failure completely alone — the translation is Retain-only', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      vi.mocked(provider.create).mockImplementation(async () => {
        callOrder.push('create');
        throw awsSdkError('Table already exists: my-table');
      });
      const err = await invokeProvision(
        makeEngine({ forceStatefulRecreation: true }),
        'AWS::DynamoDB::Table'
      ).then(
        () => null,
        (e) => e as Error & { cause?: Error & { code?: string } }
      );
      expect(err).not.toBeNull();
      expect(err!.cause?.code).not.toBe('NAMED_REPLACEMENT_COLLISION');
      expect(err!.cause?.message).toContain(
        "Cause: ResourceConflictException. Re-run with --verbose for AWS's own message."
      );
      expect((err!.cause?.cause as Error | undefined)?.message).toBe(
        'Table already exists: my-table'
      );
      expect(err!.cause?.message).not.toMatch(/UpdateReplacePolicy: Retain/);
      expect(isMarkedNonRetryable(err!.cause!)).toBe(false);
      expect(callOrder).toEqual(['update', 'delete', 'create']);
    });

    it('names an AWS-authored create failure after the fallback by its class, with its text in debug', async () => {
      const debugFn = vi.mocked(getLogger().debug);
      debugFn.mockClear();
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      const denial = awsSdkError(
        'User: arn:aws:sts::123456789012:assumed-role/Deployer/s is denied dynamodb:CreateTable',
        'AccessDeniedException'
      );
      vi.mocked(provider.create).mockImplementation(async () => {
        callOrder.push('create');
        throw denial;
      });

      const err = await invokeProvision(
        makeEngine({ forceStatefulRecreation: true }),
        'AWS::DynamoDB::Table'
      ).then(
        () => null,
        (e) => e as Error & { cause?: Error }
      );

      const wrap = err!.cause!;
      expect(wrap.message).toContain(
        "is now gone. Re-run the deploy to create it fresh. Cause: AccessDeniedException. Re-run with --verbose for AWS's own message."
      );
      expect(wrap.message).not.toContain('123456789012');
      expect(wrap.message).not.toContain('Deployer');
      expect((wrap.cause as Error | undefined)?.message).toBe(denial.message);
      expect(hasRedactedCause(wrap)).toBe(true);
      const debugLine = debugFn.mock.calls.map(([m]) => String(m)).find((m) => m.includes('Deployer'));
      expect(debugLine).toContain('after the UPDATE-not-supported replacement');
    });

    it('keeps a transport create failure text after the fallback, unstamped', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      vi.mocked(provider.create).mockImplementation(async () => {
        callOrder.push('create');
        throw markNonRetryable(new Error('connect ECONNREFUSED 127.0.0.1:443'));
      });

      const err = await invokeProvision(
        makeEngine({ forceStatefulRecreation: true }),
        'AWS::DynamoDB::Table'
      ).then(
        () => null,
        (e) => e as Error & { cause?: Error }
      );

      expect(err!.cause!.message).toContain('Cause: connect ECONNREFUSED 127.0.0.1:443');
      expect(err!.cause!.message).not.toContain('--verbose');
      expect(hasRedactedCause(err!.cause!)).toBe(false);
    });

    it('WARNS that the retained resource is untracked and still costing money', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      vi.mocked(getLogger().info).mockClear();
      vi.mocked(getLogger().warn).mockClear();
      await invokeProvision(makeEngine({}), 'AWS::DynamoDB::Table', 'Retain');
      const info = vi.mocked(getLogger().info).mock.calls.map((c) => String(c[0]));
      const warn = vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
      expect(info.some((l) => l.includes('CREATE only — UpdateReplacePolicy: Retain'))).toBe(true);
      const leak = warn.find((l) => l.includes('UpdateReplacePolicy: Retain'));
      expect(leak).toBeDefined();
      expect(leak).toContain('⚠');
      expect(leak).toContain('old-pid');
      expect(leak).toContain('no longer');
      expect(leak).toContain('incurring cost');
      expect(leak).toContain('cdkd destroy');
      expect(info.some((l) => l.includes('incurring cost'))).toBe(false);

      vi.mocked(getLogger().info).mockClear();
      vi.mocked(getLogger().warn).mockClear();
      callOrder = [];
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      await invokeProvision(makeEngine({ forceStatefulRecreation: true }), 'AWS::DynamoDB::Table');
      const plainInfo = vi.mocked(getLogger().info).mock.calls.map((c) => String(c[0]));
      const plainWarn = vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
      expect(callOrder).toEqual(['update', 'delete', 'create']);
      expect(plainWarn.some((l) => l.includes('UpdateReplacePolicy: Retain'))).toBe(false);
      expect(plainInfo.some((l) => l.includes('replacing (DELETE → CREATE)'))).toBe(true);
    });

    it('reports the retain arm as a PARTIAL update, so the run summary is not byte-identical to a clean one', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      vi.mocked(getLogger().warn).mockClear();
      vi.mocked(getLogger().info).mockClear();
      await invokeProvision(makeEngine({}), 'AWS::DynamoDB::Table', 'Retain');
      const warn = vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
      const row = warn.find((l) => l.includes('partial ('));
      expect(row).toBeDefined();
      expect(row).toContain('old-pid');
      expect(row).toContain('UpdateReplacePolicy: Retain');
      expect(row).toContain('MyResource');
      // Match the status-row shape, not the logical id, which the fallback's progress lines also
      // carry.
      expect(
        vi
          .mocked(getLogger().info)
          .mock.calls.map((c) => String(c[0]))
          .filter((l) => /\bupdated\b/.test(l) && l.includes('MyResource'))
      ).toEqual([]);

      callOrder = [];
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      vi.mocked(getLogger().warn).mockClear();
      await invokeProvision(makeEngine({ forceStatefulRecreation: true }), 'AWS::DynamoDB::Table');
      expect(callOrder).toEqual(['update', 'delete', 'create']);
      expect(
        vi
          .mocked(getLogger().warn)
          .mock.calls.map((c) => String(c[0]))
          .some((l) => l.includes('partial ('))
      ).toBe(false);
    });

    describe('both Retain refusals name the ORIGIN of the physical name (issue #1636 class)', () => {
      const STACK = 'MyStack';
      const GENERATED_PID = 'MyStack-MyResource';

      function collideOnCreate(): void {
        vi.mocked(provider.create).mockImplementation(async () => {
          callOrder.push('create');
          throw awsSdkError('Table already exists');
        });
      }

      it('the COLLISION refusal quotes a user-supplied name as user-supplied', async () => {
        rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
        collideOnCreate();
        const err = await invokeProvision(
          makeEngine({}),
          'AWS::DynamoDB::Table',
          'Retain'
        ).then(
          () => null,
          (e) => e as Error & { cause?: { message?: string; code?: string } }
        );
        expect(err!.cause?.code).toBe('NAMED_REPLACEMENT_COLLISION');
        expect(err!.cause?.message).toMatch(/user-supplied physical name \(old-pid\)/);
        expect(err!.cause?.message).toMatch(/rename the resource in your CDK code/);
        expect(err!.cause?.message).not.toMatch(/GENERATED by cdkd/);
      });

      it('the COLLISION refusal says GENERATED for a name cdkd derived, and never claims the user supplied it', async () => {
        // The classifier reads `withStackScope`; outside it every case takes the unresolvable-name
        // branch.
        rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
        collideOnCreate();
        const err = await withStackScope({ stackName: STACK, stackInstanceId: undefined, nameGenerations: new Map() }, () =>
          invokeProvision(
            makeEngine({}),
            'AWS::DynamoDB::Table',
            'Retain',
            undefined,
            undefined,
            GENERATED_PID
          ).then(
            () => null,
            (e) => e as Error & { cause?: { message?: string; code?: string } }
          )
        );
        expect(err!.cause?.code).toBe('NAMED_REPLACEMENT_COLLISION');
        expect(err!.cause?.message).toMatch(/GENERATED by cdkd/);
        expect(err!.cause?.message).toMatch(/rename the CONSTRUCT/);
        expect(err!.cause?.message).not.toMatch(/user-supplied physical name/);
      });

      it('the IDEMPOTENT-CREATE refusal quotes a user-supplied name as user-supplied', async () => {
        rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
        vi.mocked(provider.create).mockImplementation(async () => {
          callOrder.push('create');
          return { physicalId: 'old-pid', attributes: {} };
        });
        const err = await invokeProvision(
          makeEngine({}),
          'AWS::DynamoDB::Table',
          'Retain'
        ).then(
          () => null,
          (e) => e as Error & { cause?: { message?: string; code?: string } }
        );
        expect(err!.cause?.code).toBe('NAMED_REPLACEMENT_IDEMPOTENT_CREATE');
        expect(err!.cause?.message).toMatch(/user-supplied physical name \(old-pid\)/);
        expect(err!.cause?.message).not.toMatch(/GENERATED by cdkd/);
      });

      it('the IDEMPOTENT-CREATE refusal says GENERATED for a derived name', async () => {
        rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
        vi.mocked(provider.create).mockImplementation(async () => {
          callOrder.push('create');
          return { physicalId: GENERATED_PID, attributes: {} };
        });
        const err = await withStackScope({ stackName: STACK, stackInstanceId: undefined, nameGenerations: new Map() }, () =>
          invokeProvision(
            makeEngine({}),
            'AWS::DynamoDB::Table',
            'Retain',
            undefined,
            undefined,
            GENERATED_PID
          ).then(
            () => null,
            (e) => e as Error & { cause?: { message?: string; code?: string } }
          )
        );
        expect(err!.cause?.code).toBe('NAMED_REPLACEMENT_IDEMPOTENT_CREATE');
        expect(err!.cause?.message).toMatch(/GENERATED by cdkd/);
        expect(err!.cause?.message).toMatch(/rename the CONSTRUCT/);
        expect(err!.cause?.message).not.toMatch(/user-supplied physical name/);
      });
    });

    it('lets a NON-collision create failure through untranslated', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      vi.mocked(provider.create).mockImplementation(async () => {
        callOrder.push('create');
        throw new Error('ValidationException: BillingMode is invalid');
      });
      const err = await invokeProvision(makeEngine({}), 'AWS::DynamoDB::Table', 'Retain').then(
        () => null,
        (e) => e as Error & { cause?: { message?: string; code?: string } }
      );
      expect(err).not.toBeNull();
      expect(err!.cause?.code).not.toBe('NAMED_REPLACEMENT_COLLISION');
      expect(err!.cause?.message).toMatch(/BillingMode is invalid/);
    });

    it.each([
      ['AWS::DynamoDB::Table', 'old-pid'],
      // AWS folds the case of this name, so both spellings are the retained resource.
      ['AWS::RDS::DBProxy', 'Old-Pid'],
    ])('refuses with NAMED_REPLACEMENT_IDEMPOTENT_CREATE when the create returns the retained %s as %s', async (type, answered) => {
      rejectWith(`Resource type ${type} does not support UPDATE action`);
      vi.mocked(provider.create).mockImplementation(async () => {
        callOrder.push('create');
        return { physicalId: answered, attributes: {} };
      });
      const err = await invokeProvision(makeEngine({}), type, 'Retain').then(
        () => null,
        (e) => e as Error & { cause?: { message?: string; code?: string } }
      );
      expect(err).not.toBeNull();
      expect(err!.cause?.code).toBe('NAMED_REPLACEMENT_IDEMPOTENT_CREATE');
      expect(err!.cause?.message).toMatch(/name-idempotent/);
      expect(provider.delete).not.toHaveBeenCalled();
    });

    it('does NOT refuse when the create returns a genuinely new id (the idempotency check is conditional)', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      await invokeProvision(makeEngine({}), 'AWS::DynamoDB::Table', 'Retain');
      expect(callOrder).toEqual(['update', 'create']);
    });

    it('does not add the Retain note when the template declares no such policy', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      const err = await invokeProvision(makeEngine({}), 'AWS::DynamoDB::Table').then(
        () => null,
        (e) => e as Error & { cause?: { message?: string } }
      );
      expect(err!.cause?.message).not.toMatch(/Retain/);
    });

    it('marks the refusal non-retryable', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      const err = await invokeProvision(makeEngine({}), 'AWS::DynamoDB::Table').then(
        () => null,
        (e) => e as Error & { cause?: Error }
      );
      expect(isMarkedNonRetryable(err!.cause!)).toBe(true);
    });

    it('a typed rejection whose message ALSO carries the trigger phrase takes the --replace wording', async () => {
      updateRejection = (rt, logicalId) =>
        new ResourceUpdateNotSupportedError(rt, logicalId, 'AWS does not support UPDATE for this');
      const err = await invokeProvision(
        makeEngine({ replace: true }),
        'AWS::DynamoDB::Table'
      ).then(
        () => null,
        (e) => e as Error & { cause?: { message?: string; code?: string } }
      );
      expect(err!.cause?.code).toBe('STATEFUL_REPLACE_BLOCKED');
      expect(err!.cause?.message).toMatch(/--replace would DELETE \+ CREATE/);
      expect(err!.cause?.message).not.toMatch(/cannot be updated in place/);
      expect(callOrder).toEqual(['update']);
    });

    it('the Retain exemption covers the --replace trigger too, not only the Cloud Control one', async () => {
      await invokeProvision(makeEngine({ replace: true }), 'AWS::DynamoDB::Table', 'Retain');
      expect(callOrder).toEqual(['update', 'create']);
      expect(provider.delete).not.toHaveBeenCalled();
    });

    it('no refusal message anywhere still claims Retain fails to protect this path', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      const err = await invokeProvision(makeEngine({}), 'AWS::DynamoDB::Table').then(
        () => null,
        (e) => e as Error & { cause?: { message?: string; code?: string } }
      );
      expect(err!.cause?.code).toBe('STATEFUL_REPLACE_BLOCKED');
      expect(err!.cause?.message).not.toMatch(/does NOT protect this path/);
      expect(err!.cause?.message).not.toMatch(/Retain/);
    });

    it('reads the Retain policy from the TEMPLATE, not from the state record', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      const err = await invokeProvision(
        makeEngine({}),
        'AWS::DynamoDB::Table',
        undefined,
        'Retain'
      ).then(
        () => null,
        (e) => e as Error & { cause?: { message?: string; code?: string } }
      );
      expect(err!.cause?.code).toBe('STATEFUL_REPLACE_BLOCKED');
      expect(err!.cause?.message).not.toMatch(/Retain/);
    });

    it('chains the update rejection as the refusal cause', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      const err = await invokeProvision(makeEngine({}), 'AWS::DynamoDB::Table').then(
        () => null,
        (e) => e as Error & { cause?: { cause?: Error & { cause?: Error } } }
      );
      expect(err!.cause?.cause).toBeInstanceOf(ProvisioningError);
      expect(err!.cause?.cause?.cause?.message).toBe(
        'Resource type AWS::DynamoDB::Table does not support UPDATE action'
      );
    });

    describe('the guard reads the RECORDED property bag, not the desired one', () => {
      const CC_REJECTION = 'Resource type AWS::Logs::LogGroup does not support UPDATE action';

      it('blocks when the RECORDED bag carries the retention and the desired bag does not', async () => {
        rejectWith(CC_REJECTION);
        const err = await invokeProvision(
          makeEngine({}),
          'AWS::Logs::LogGroup',
          undefined,
          undefined,
          { recorded: { RetentionInDays: 30 }, desired: { LogGroupName: 'x' } }
        ).then(
          () => null,
          (e) => e as Error & { cause?: { message?: string; code?: string } }
        );
        expect(err).not.toBeNull();
        expect(err!.cause?.code).toBe('STATEFUL_REPLACE_BLOCKED');
        expect(err!.cause?.message).toMatch(/log group retains data/);
        expect(provider.delete).not.toHaveBeenCalled();
        expect(callOrder).toEqual(['update']);
      });

      it('blocks with the NOT-PROVABLY-EMPTY reason when only the DESIRED bag carries the retention', async () => {
        rejectWith(CC_REJECTION);
        const err = await invokeProvision(
          makeEngine({}),
          'AWS::Logs::LogGroup',
          undefined,
          undefined,
          { recorded: { LogGroupName: 'x' }, desired: { RetentionInDays: 30 } }
        ).then(
          () => null,
          (e) => e as Error & { cause?: { message?: string; code?: string } }
        );
        expect(err).not.toBeNull();
        expect(err!.cause?.code).toBe('STATEFUL_REPLACE_BLOCKED');
        expect(err!.cause?.message).toMatch(/log group is not provably empty/);
        expect(err!.cause?.message).not.toMatch(/log group retains data/);
        expect(provider.delete).not.toHaveBeenCalled();
        expect(callOrder).toEqual(['update']);
      });

      it('reads the OBSERVED bag when only it carries the retention (#2521)', async () => {
        rejectWith(CC_REJECTION);
        const err = await invokeProvision(
          makeEngine({}),
          'AWS::Logs::LogGroup',
          undefined,
          undefined,
          {
            // The template bags must differ, or `provisionResource` short-circuits as a no-op and
            // never reaches the guard.
            recorded: { LogGroupName: 'x' },
            desired: { LogGroupName: 'y' },
            observed: { LogGroupName: 'x', RetentionInDays: 30 },
          }
        ).then(
          () => null,
          (e) => e as Error & { cause?: { message?: string; code?: string } }
        );
        expect(err).not.toBeNull();
        expect(err!.cause?.code).toBe('STATEFUL_REPLACE_BLOCKED');
        expect(err!.cause?.message).toMatch(/log group retains data/);
        expect(err!.cause?.message).not.toMatch(/log group is not provably empty/);
        expect(provider.delete).not.toHaveBeenCalled();
        expect(callOrder).toEqual(['update']);
      });

      it('a ZERO observed retention does not veto a positive RECORDED one (#2521)', async () => {
        rejectWith(CC_REJECTION);
        const err = await invokeProvision(
          makeEngine({}),
          'AWS::Logs::LogGroup',
          undefined,
          undefined,
          {
            recorded: { RetentionInDays: 30 },
            desired: { LogGroupName: 'x' },
            observed: { LogGroupName: 'x', RetentionInDays: 0 },
          }
        ).then(
          () => null,
          (e) => e as Error & { cause?: { message?: string; code?: string } }
        );
        expect(err).not.toBeNull();
        expect(err!.cause?.message).toMatch(/log group retains data/);
      });

      it('replaces a log group under --force-stateful-recreation, deleting the old one', async () => {
        rejectWith(CC_REJECTION);
        await invokeProvision(
          makeEngine({ forceStatefulRecreation: true }),
          'AWS::Logs::LogGroup',
          undefined,
          undefined,
          { recorded: { LogGroupName: 'x' }, desired: { RetentionInDays: 30 } }
        );
        expect(callOrder).toEqual(['update', 'delete', 'create']);
        expect(provider.delete).toHaveBeenCalledWith(
          'MyResource',
          'old-pid',
          'AWS::Logs::LogGroup',
          expect.anything(),
          expect.objectContaining({ forceDataDelete: true })
        );
      });
    });

    it('`--force-stateful-recreation` does NOT override Retain — the old resource still survives', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      const engine = makeEngine({ forceStatefulRecreation: true });
      await invokeProvision(engine, 'AWS::DynamoDB::Table', 'Retain');
      expect(callOrder).toEqual(['update', 'create']);
      expect(provider.delete).not.toHaveBeenCalled();
    });

    it('carries the replacement create\'s NoEcho declaration onto the update result', async () => {
      rejectWith('Resource type AWS::Glue::SecurityConfiguration does not support UPDATE action');
      vi.mocked(provider.create).mockImplementation(async () => {
        callOrder.push('create');
        return {
          physicalId: 'new-pid',
          attributes: { Secret: 'super-secret-value', Public: 'fine' },
          noEchoAttributeNames: ['Secret'],
        };
      });
      const engine = makeEngine({});
      await invokeProvision(engine, 'AWS::Glue::SecurityConfiguration');
      expect(callOrder).toEqual(['update', 'delete', 'create']);
      // Assert the registration: record `attributes` keep real values in memory until
      // `scrubResourceRecord` masks them.
      const registered = engine.noEchoRun.noEchoAttributeResources.get('MyResource');
      expect(registered).toEqual(new Set(['Secret']));
    });

    it("carries a WHOLE-BAG NoEcho declaration too, on the Retain arm the carry exists for", async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      vi.mocked(provider.create).mockImplementation(async () => {
        callOrder.push('create');
        return {
          physicalId: 'new-pid',
          attributes: { Secret: 'super-secret-value' },
          noEchoAttributes: true,
        };
      });
      const engine = makeEngine({});
      await invokeProvision(engine, 'AWS::DynamoDB::Table', 'Retain');
      expect(callOrder).toEqual(['update', 'create']);
      const registered = engine.noEchoRun.noEchoAttributeResources.get('MyResource');
      expect(registered).toBe(true);
    });

    it('the retained old resource is dropped from state in favour of the new physical id', async () => {
      rejectWith('Resource type AWS::DynamoDB::Table does not support UPDATE action');
      const state = await invokeProvision(
        makeEngine({}),
        'AWS::DynamoDB::Table',
        'Retain'
      );
      expect(state['MyResource']?.physicalId).toBe('new-pid');
      expect(state['MyResource']?.updateReplacePolicy).toBe('Retain');
    });

    describe('a provider that rejects with a non-Error value', () => {
      const STRING_REJECTION =
        'Resource type AWS::Glue::SecurityConfiguration does not support UPDATE action';

      it('does NOT auto-replace, even on a NON-stateful type', async () => {
        updateRejection = () => STRING_REJECTION;
        const err = await invokeProvision(
          makeEngine({}),
          'AWS::Glue::SecurityConfiguration'
        ).then(
          () => null,
          (e) => e as Error & { cause?: unknown }
        );
        expect(err).not.toBeNull();
        expect(provider.delete).not.toHaveBeenCalled();
        expect(callOrder).toEqual(['update']);
      });

      it('a NAMED non-Error object still reaches the guard, and chains no cause', async () => {
        updateRejection = () => ({ name: 'UnsupportedActionException' });
        const err = await invokeProvision(makeEngine({}), 'AWS::DynamoDB::Table').then(
          () => null,
          (e) => e as Error & { cause?: { code?: string; cause?: unknown } }
        );
        expect(err).not.toBeNull();
        expect(err!.cause?.code).toBe('STATEFUL_REPLACE_BLOCKED');
        expect(err!.cause?.cause).toBeUndefined();
        expect(provider.delete).not.toHaveBeenCalled();
      });
    });
  });
});
