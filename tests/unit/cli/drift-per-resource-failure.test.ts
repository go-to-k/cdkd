import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// No real deny-list entry reaches the deny-list arms, so they run on a test-only one.
vi.mock('../../../src/analyzer/drift-cc-api-deny-list.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/analyzer/drift-cc-api-deny-list.js')>();
  return {
    ...actual,
    CC_API_FALLBACK_DENY_LIST: {
      ...actual.CC_API_FALLBACK_DENY_LIST,
      'AWS::Test::DenyListed': 'a test-only entry',
    },
  };
});
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { DriftReadRefusedError } from '../../../src/types/resource.js';
import { renderLikeLogger } from '../../render-like-logger.js';

const errorSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());
const debugSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  // `--json` needs this export: if missing, the call throws and every `--json` case parses an
  // empty string.
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: debugSpy,
    info: infoSpy,
    warn: warnSpy,
    error: errorSpy,
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

const mockIamSend = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: mockIamSend };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: vi.fn(),
}));

const mockGetState =
  vi.fn<
    (
      stackName: string,
      region: string
    ) => Promise<{ state: StackState; etag: string; migrationPending?: boolean } | null>
  >();
const mockListStacks =
  vi.fn<() => Promise<Array<{ stackName: string; region?: string }>>>();
const mockVerifyBucketExists = vi.fn<() => Promise<void>>();
const mockSaveState =
  vi.fn<
    (
      stackName: string,
      region: string,
      state: StackState,
      options?: { expectedEtag?: string; migrateLegacy?: boolean }
    ) => Promise<string>
  >();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: mockListStacks,
    verifyBucketExists: mockVerifyBucketExists,
    saveState: mockSaveState,
  })),
}));

const mockAcquireLock = vi.fn<() => Promise<boolean>>();
// `getLockInfo` must be mocked: production swallows its throw, and the degraded wording would
// still match the assertion.
const mockGetLockInfo = vi.fn<() => Promise<unknown>>();
const mockReleaseLock = vi.fn<() => Promise<void>>();
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: mockAcquireLock,
    getLockInfo: mockGetLockInfo,
    releaseLock: mockReleaseLock,
  })),
}));

const mockRegistryGetProvider = vi.fn<(resourceType: string) => unknown>();
const mockRegistryShouldSkip = vi.fn<(resourceType: string) => boolean>(() => false);
const mockRegistrySetCustomBucket = vi.fn();
const mockRegistryGetProviderFor = vi.fn<(input: { resourceType: string }) => unknown>((input) => ({
    provider: mockRegistryGetProvider(input.resourceType),
    provisionedBy: 'sdk',
  }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: mockRegistryGetProvider,
    getProviderFor: mockRegistryGetProviderFor,
    shouldSkipResource: mockRegistryShouldSkip,
    setCustomResourceResponseBucket: mockRegistrySetCustomBucket,
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const mockCcReadCurrentState = vi
  .fn<(physicalId: string, logicalId: string, type: string) => Promise<Record<string, unknown> | undefined>>(async () => undefined);
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({
    readCurrentState: mockCcReadCurrentState,
  })),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { BudgetsBudgetProvider } from '../../../src/provisioning/providers/budgets-budget-provider.js';
import { guardReadRetryDelays } from '../../../src/deployment/guard-read-retry.js';

guardReadRetryDelays.sleep = async () => {};

function captureStdout(): { output: string[]; restore: () => void } {
  const output: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    output.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stdout.write;
  return {
    output,
    restore: () => {
      process.stdout.write = original;
    },
  };
}

async function runDrift(args: string[]): Promise<{ output: string; error: unknown }> {
  const cap = captureStdout();
  let error: unknown;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(args, { from: 'user' });
  } catch (e) {
    error = e;
  } finally {
    cap.restore();
  }
  return { output: cap.output.join(''), error };
}

function debugRendered(): string {
  return debugSpy.mock.calls.map((call: unknown[]) => renderLikeLogger(call)).join('\n');
}

function infoText(): string {
  return infoSpy.mock.calls.map((call: unknown[]) => call.map(String).join(' ')).join('\n');
}

const LAMBDA = 'AWS::Lambda::Function';
const QUEUE = 'AWS::SQS::Queue';

function makeState(
  resources: StackState['resources'],
  stackName = 'TestStack'
): {
  state: StackState;
  etag: string;
} {
  return {
    state: {
      version: 2,
      stackName,
      region: 'us-east-1',
      resources,
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

function resource(resourceType: string, properties: Record<string, unknown>): ResourceState {
  return { physicalId: `phys-${resourceType}`, resourceType, properties };
}

const SIBLING_PROVIDER = {
  readCurrentState: async () => ({ QueueName: 'ok' }),
};

const ARGS = ['TestStack', '--state-bucket', 'b', '--region', 'us-east-1'];

function awsError(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

describe('a per-resource failure does not sink the whole drift run (#2151 / #1945)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockVerifyBucketExists.mockReset().mockResolvedValue(undefined);
    mockSaveState.mockReset().mockResolvedValue('"etag-2"');
    mockAcquireLock.mockReset().mockResolvedValue(true);
    mockReleaseLock.mockReset().mockResolvedValue(undefined);
    mockRegistryGetProvider.mockReset();
    mockRegistryShouldSkip.mockReset().mockReturnValue(false);
    mockCcReadCurrentState.mockReset().mockResolvedValue(undefined);
    mockIamSend.mockReset();
    errorSpy.mockReset();
    warnSpy.mockReset();
    infoSpy.mockReset();
    debugSpy.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
    mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('a Cloud Control fallback that throws UnsupportedActionException reports unsupported, and the sibling is still compared', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Detector: resource('AWS::IAM::UserToGroupAddition', { MetricName: 'm' }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE ? SIBLING_PROVIDER : {}
    );
    mockCcReadCurrentState.mockRejectedValue(
      awsError(
        'UnsupportedActionException',
        'Resource type AWS::IAM::UserToGroupAddition does not support READ action'
      )
    );

    const { output, error } = await runDrift(ARGS);

    expect(output).toContain('? Detector (AWS::IAM::UserToGroupAddition)');
    expect(output).toContain('drift unknown');
    expect(output).toContain('no drift detected in 1 resource checked, but 1 resource could not be compared (1 unsupported, drift unknown)');
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(exitSpy).not.toHaveBeenCalledWith(1);
    expect((error as Error | undefined)?.message).toBe('__exit__');
    expect(output).not.toContain('NOT fully compared');
    expect(debugRendered()).toContain('read threw with a no-READ-handler signature');
  });

  describe.each(['provider', 'Cloud Control fallback'])('a read through the %s', (route) => {
    const reading = (read: (...args: unknown[]) => Promise<Record<string, unknown>>): void => {
      mockGetState.mockResolvedValue(
        makeState({ Policy: resource('AWS::IAM::RolePolicy', { PolicyName: 'p' }) })
      );
      mockRegistryGetProvider.mockReturnValue(
        route === 'provider' ? { readCurrentState: read } : {}
      );
      mockCcReadCurrentState.mockImplementation(read as never);
    };
    const throttle = (): Error => awsError('ThrottlingException', 'Rate exceeded');

    it('is retried after a throttle, and the resource is compared', async () => {
      let calls = 0;
      reading(async () => {
        if (++calls < 3) throw throttle();
        return { PolicyName: 'p' };
      });

      const { output, error } = await runDrift(ARGS);

      expect(calls).toBe(3);
      expect(output).toContain('no drift detected (1 resource checked, 0 unsupported)');
      expect(error).toBeUndefined();
    });

    it('is reported as not compared once the retries are used up', async () => {
      let calls = 0;
      reading(async () => {
        calls++;
        throw throttle();
      });

      await runDrift(ARGS);

      expect(calls).toBe(5);
      expect(exitSpy).toHaveBeenCalledWith(2);
      expect(warnSpy.mock.calls.flat().join('\n')).toContain('could not be compared');
    });

    it('is not retried after any other failure', async () => {
      let calls = 0;
      reading(async () => {
        calls++;
        throw awsError('AccessDeniedException', 'not authorized');
      });

      await runDrift(ARGS);

      expect(calls).toBe(1);
      expect(exitSpy).toHaveBeenCalledWith(2);
    });
  });

  it.each([
    // Policy reads never trip the breaker early, so only the retries stop: 5 x 5 reads, then one each.
    ['AWS::IAM::ManagedPolicy', 28],
    // Five resources of five reads each trip it; the other three are not read.
    [QUEUE, 25],
  ])('eight throttled %s resources are read %i times in all', async (type, reads) => {
    mockGetState.mockResolvedValue(
      makeState(
        Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`R${i}`, resource(type, { A: 1 })]))
      )
    );
    const readCurrentState = vi.fn(async () => {
      throw awsError('ThrottlingException', 'Rate exceeded');
    });
    mockRegistryGetProvider.mockReturnValue({ readCurrentState });

    const { output } = await runDrift(ARGS);

    expect(readCurrentState).toHaveBeenCalledTimes(reads);
    expect(output).toContain('8 resources');
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('five throttled provider reads do not spend the retries of a Cloud Control read', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        ...Object.fromEntries(
          Array.from({ length: 5 }, (_, i) => [`A${i}`, resource(QUEUE, { A: 1 })])
        ),
        Policy: resource('AWS::IAM::RolePolicy', { PolicyName: 'p' }),
      })
    );
    const throttle = (): never => {
      throw awsError('ThrottlingException', 'Rate exceeded');
    };
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE ? { readCurrentState: async () => throttle() } : {}
    );
    let calls = 0;
    mockCcReadCurrentState.mockImplementation(async () =>
      ++calls === 1 ? throttle() : { PolicyName: 'p' }
    );

    await runDrift(ARGS);

    expect(calls).toBe(2);
  });

  it('a retried read does not keep what the throttled attempt noted as unread', async () => {
    mockGetState.mockResolvedValue(
      makeState({ Queue: resource(QUEUE, { QueueName: 'declared' }) })
    );
    let calls = 0;
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async (
        _id: string,
        _logicalId: string,
        _type: string,
        _properties: unknown,
        context: { unreadKeys: Set<string> }
      ) => {
        if (++calls === 1) {
          context.unreadKeys.add('QueueName');
          throw awsError('ThrottlingException', 'Rate exceeded');
        }
        return { QueueName: 'changed-by-hand' };
      },
    });

    const { output } = await runDrift(ARGS);

    expect(output).toContain('changed-by-hand');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('an AnomalyDetector row is compared through its own read-back, never Cloud Control', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Detector: resource('AWS::CloudWatch::AnomalyDetector', { MetricName: 'm' }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE ? SIBLING_PROVIDER : { readCurrentState: async () => ({ MetricName: 'm' }) }
    );
    mockCcReadCurrentState.mockRejectedValue(
      awsError('ValidationException', "Value '[AWS/SQS:M:Sum]' at 'anomalyDetectorIds' failed to satisfy constraint")
    );

    const { output, error } = await runDrift(ARGS);

    expect(mockCcReadCurrentState).not.toHaveBeenCalled();
    expect(output).not.toContain('? Detector');
    expect(output).toContain('✓ TestStack (us-east-1): no drift detected (2 resources checked, 0 unsupported)');
    expect(error).toBeUndefined();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('a Budget row is compared through its own read-back, and an unchanged one is clean', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        CostBudget: resource('AWS::Budgets::Budget', {
          Budget: { BudgetType: 'COST', TimeUnit: 'MONTHLY', BudgetLimit: { Amount: 1, Unit: 'USD' } },
          NotificationsWithSubscribers: [
            {
              Notification: {
                NotificationType: 'ACTUAL',
                ComparisonOperator: 'GREATER_THAN',
                Threshold: 90,
              },
              Subscribers: [
                { SubscriptionType: 'EMAIL', Address: 'a@example.com' },
                { SubscriptionType: 'EMAIL', Address: 'b@example.com' },
              ],
            },
          ],
        }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    const budgets = new BudgetsBudgetProvider();
    const budgetProvider = {
      readCurrentState: async () => ({
        Budget: {
          BudgetName: 'b',
          BudgetType: 'COST',
          TimeUnit: 'MONTHLY',
          BudgetLimit: { Amount: '1.0', Unit: 'USD' },
        },
        NotificationsWithSubscribers: [
          {
            Notification: {
              NotificationType: 'ACTUAL',
              ComparisonOperator: 'GREATER_THAN',
              Threshold: 90,
              ThresholdType: 'PERCENTAGE',
            },
            Subscribers: [
              { SubscriptionType: 'EMAIL', Address: 'b@example.com' },
              { SubscriptionType: 'EMAIL', Address: 'a@example.com' },
            ],
          },
        ],
        ResourceTags: [],
      }),
      getDriftUnorderedPaths: budgets.getDriftUnorderedPaths.bind(budgets),
      getDriftUnknownPaths: budgets.getDriftUnknownPaths.bind(budgets),
      canonicalizeDriftProperties: budgets.canonicalizeDriftProperties.bind(budgets),
    };
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE ? SIBLING_PROVIDER : budgetProvider
    );
    mockCcReadCurrentState.mockRejectedValue(new Error('Cloud Control must not be asked'));

    const { output, error } = await runDrift(ARGS);

    expect(mockCcReadCurrentState).not.toHaveBeenCalled();
    expect(output).not.toContain('~ CostBudget');
    expect(output).not.toContain('? CostBudget');
    expect(output).toContain('✓ TestStack (us-east-1): no drift detected (2 resources checked, 0 unsupported)');
    expect(error).toBeUndefined();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('a Cloud Control fallback that throws AccessDenied reports readFailed and exits 2, and the sibling is still compared', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Detector: resource('AWS::IAM::UserToGroupAddition', { MetricName: 'm' }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE ? SIBLING_PROVIDER : {}
    );
    mockCcReadCurrentState.mockRejectedValue(
      awsError('AccessDeniedException', 'User is not authorized to perform: cloudformation:GetResource')
    );

    const { output, error } = await runDrift(ARGS);

    expect(output).toContain('NOT fully compared');
    expect(output).toContain('not compared AT ALL (the read or comparison failed)');
    expect(output).toContain('! Detector (AWS::IAM::UserToGroupAddition)');
    expect(output).toContain('(1 not fully compared), 0 unsupported');
    // Assert the `1 of 2` count: `no drift detected` is also printed when nothing was compared.
    expect(output).toContain('1 of 2 resources fully checked');
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(exitSpy).not.toHaveBeenCalledWith(1);
    void error;
    expect(output).not.toContain('? Detector');
  });

  it('a provider-authored canonicalizer that throws reports readFailed, and the sibling is still compared', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Fn: resource(LAMBDA, { MemorySize: 128 }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE
        ? SIBLING_PROVIDER
        : {
            readCurrentState: async () => ({ MemorySize: 128 }),
            canonicalizeDriftProperties: () => {
              throw new TypeError("Cannot read properties of undefined (reading 'Runtime')");
            },
          }
    );

    const { output, error } = await runDrift(ARGS);

    expect(output).toContain('! Fn (AWS::Lambda::Function)');
    expect(output).toContain('the read or comparison threw');
    expect(output).toContain('1 of 2 resources fully checked');
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(exitSpy).not.toHaveBeenCalledWith(1);
    void error;
  });

  it("a provider's own readCurrentState that throws reports readFailed, and the sibling is still compared", async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Fn: resource(LAMBDA, { MemorySize: 128 }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE
        ? SIBLING_PROVIDER
        : {
            readCurrentState: async () => {
              throw awsError('ThrottlingException', 'Rate exceeded');
            },
          }
    );

    const { output, error } = await runDrift(ARGS);

    expect(output).toContain('! Fn (AWS::Lambda::Function)');
    expect(output).toContain('1 of 2 resources fully checked');
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(exitSpy).not.toHaveBeenCalledWith(1);
    void error;
  });

  it('an UnsupportedActionException wrapped in another error is still recognized through the cause chain', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Detector: resource('AWS::IAM::UserToGroupAddition', { MetricName: 'm' }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE ? SIBLING_PROVIDER : {}
    );
    const wrapped = new Error('Resource type is not supported by Cloud Control API');
    wrapped.name = 'ProvisioningError';
    (wrapped as Error & { cause?: unknown }).cause = awsError(
      'UnsupportedActionException',
      'no READ handler'
    );
    mockCcReadCurrentState.mockRejectedValue(wrapped);

    const { output, error } = await runDrift(ARGS);

    expect(output).toContain('? Detector (AWS::IAM::UserToGroupAddition)');
    expect(output).not.toContain('NOT fully compared');
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(exitSpy).not.toHaveBeenCalledWith(1);
    expect((error as Error | undefined)?.message).toBe('__exit__');
  });

  it('a TypeNotFoundException is also treated as no-read-path, not as a read failure', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Detector: resource('AWS::Some::UnregisteredType', {}),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE ? SIBLING_PROVIDER : {}
    );
    mockCcReadCurrentState.mockRejectedValue(
      awsError('TypeNotFoundException', 'Type AWS::Some::UnregisteredType was not found')
    );

    const { output, error } = await runDrift(ARGS);

    expect(output).toContain('? Detector (AWS::Some::UnregisteredType)');
    // Keep anchored: a bare `1 resource checked` also matches `0 of 1 resource checked`.
    expect(output).toContain('no drift detected in 1 resource checked, but 1 resource could not be compared (1 unsupported, drift unknown)');
    expect(output).not.toContain('NOT fully compared');
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(exitSpy).not.toHaveBeenCalledWith(1);
    expect((error as Error | undefined)?.message).toBe('__exit__');
  });

  it('an error that lost its name and cause is still recognized by its message', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Detector: resource('AWS::IAM::UserToGroupAddition', { MetricName: 'm' }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE ? SIBLING_PROVIDER : {}
    );
    // Must stay a bare `Error` with no `cause`, so only the message match can recognize it.
    mockCcReadCurrentState.mockRejectedValue(
      new Error('Resource type AWS::IAM::UserToGroupAddition does not support READ action')
    );

    const { output, error } = await runDrift(ARGS);

    expect(output).toContain('? Detector (AWS::IAM::UserToGroupAddition)');
    expect(output).not.toContain('NOT fully compared');
    expect(exitSpy).toHaveBeenCalledWith(2);
    void error;
  });

  it('a read failure whose text says "does not support" something ELSE is still a read failure', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Fn: resource(LAMBDA, { MemorySize: 128 }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE
        ? SIBLING_PROVIDER
        : {
            readCurrentState: async () => {
              throw awsError(
                'ValidationException',
                'This account does not support the requested configuration'
              );
            },
          }
    );

    const { output } = await runDrift(ARGS);

    expect(output).toContain('! Fn (AWS::Lambda::Function)');
    expect(output).not.toContain('? Fn');
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('a self-referential cause chain terminates instead of hanging', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Fn: resource(LAMBDA, { MemorySize: 128 }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE ? SIBLING_PROVIDER : {}
    );
    const loop = new Error('wrapped');
    loop.name = 'SomeWrapper';
    (loop as Error & { cause?: unknown }).cause = loop;
    mockCcReadCurrentState.mockRejectedValue(loop);

    const { output, error } = await runDrift(ARGS);

    expect(output).toContain('! Fn (AWS::Lambda::Function)');
    expect(output).toContain('1 of 2 resources fully checked');
    expect(exitSpy).toHaveBeenCalledWith(2);
    void error;
  });

  /**
   * Assert the rendered form: the real logger JSON.stringifies extra args, so an Error object
   * prints `{}` while a spy records it happily.
   */
  it('--verbose emits the masked STACK, rendered as text rather than an empty object', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Fn: resource(LAMBDA, { MemorySize: 128 }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE
        ? SIBLING_PROVIDER
        : {
            readCurrentState: async () => ({ MemorySize: 128 }),
            canonicalizeDriftProperties: () => {
              throw new TypeError('normalizer exploded');
            },
          }
    );

    await runDrift([...ARGS, '--verbose']);

    const rendered = debugRendered();
    expect(rendered).toContain('comparison failure detail');
    expect(rendered).toContain('normalizer exploded');
    expect(rendered).not.toContain('detail {}');
  });

  /**
   * The cycle must be a plain (enumerable) `err.cause = err` and run with `--verbose`, or
   * JSON.stringify never throws on it.
   */
  it('--verbose with a CIRCULAR error still completes and still compares the sibling', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Fn: resource(LAMBDA, { MemorySize: 128 }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    const loop = new Error('circular boom');
    loop.name = 'SomeWrapper';
    (loop as Error & { cause?: unknown }).cause = loop;
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE
        ? SIBLING_PROVIDER
        : {
            readCurrentState: async () => {
              throw loop;
            },
          }
    );

    const { output } = await runDrift([...ARGS, '--verbose']);

    expect(output).toContain('! Fn (AWS::Lambda::Function)');
    expect(output).toContain('1 of 2 resources fully checked');
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(() => debugRendered()).not.toThrow();
  });

  it('an error whose name getter THROWS is classified as a read failure, not a crash', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Fn: resource(LAMBDA, { MemorySize: 128 }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    const hostile = {
      get name(): string {
        throw new Error('getter exploded');
      },
      get message(): string {
        throw new Error('getter exploded');
      },
    };
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE
        ? SIBLING_PROVIDER
        : {
            readCurrentState: async () => {
              throw hostile;
            },
          }
    );

    const { output } = await runDrift(ARGS);

    expect(output).toContain('! Fn (AWS::Lambda::Function)');
    expect(output).toContain('1 of 2 resources fully checked');
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('--json reports cause readFailed with referencesUnresolved false', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Fn: resource(LAMBDA, { MemorySize: 128 }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE
        ? SIBLING_PROVIDER
        : {
            readCurrentState: async () => {
              throw awsError('ThrottlingException', 'Rate exceeded');
            },
          }
    );

    const { output } = await runDrift([...ARGS, '--json']);
    const parsed = JSON.parse(output) as Array<{
      clean: Array<{ logicalId: string }>;
      notCompared: Array<{ logicalId: string; referencesUnresolved: boolean; cause: string }>;
    }>;

    expect(parsed[0]!.notCompared).toEqual([
      {
        logicalId: 'Fn',
        type: LAMBDA,
        referencesUnresolved: false,
        cause: 'readFailed',
      },
    ]);
    expect(parsed[0]!.clean.map((c) => c.logicalId)).toEqual(['Queue']);
  });

  it('an ordinary clean run is unaffected: no readFailed, ✓ glyph, exit 0', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Fn: resource(LAMBDA, { MemorySize: 128 }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE ? SIBLING_PROVIDER : { readCurrentState: async () => ({ MemorySize: 128 }) }
    );

    const { output, error } = await runDrift(ARGS);

    expect(output).toContain('✓ TestStack (us-east-1): no drift detected');
    expect(output).toContain('2 resources checked');
    expect(output).not.toContain('NOT fully compared');
    expect(error).toBeUndefined();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('real drift still exits 1 even when another resource in the same stack threw', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Fn: resource(LAMBDA, { MemorySize: 128 }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE
        ? { readCurrentState: async () => ({ QueueName: 'CHANGED-IN-CONSOLE' }) }
        : {
            readCurrentState: async () => {
              throw awsError('ThrottlingException', 'Rate exceeded');
            },
          }
    );

    const { output, error } = await runDrift(ARGS);

    expect(output).toContain('drift detected on 1 resource');
    expect(output).toContain('QueueName');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(exitSpy).not.toHaveBeenCalledWith(2);
    void error;
    expect(output).toContain('! Fn (AWS::Lambda::Function)');
  });

  it('--revert does not touch a resource whose read failed', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockGetState.mockResolvedValue(
      makeState({
        Fn: resource(LAMBDA, { MemorySize: 128 }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE
        ? { ...SIBLING_PROVIDER, update }
        : {
            readCurrentState: async () => {
              throw awsError('ThrottlingException', 'Rate exceeded');
            },
            update,
          }
    );

    const { output } = await runDrift([...ARGS, '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    expect(infoText()).toContain('Comparison INCOMPLETE — nothing to revert');
    expect(infoText()).not.toContain('No drift detected');
    void output;
  });

  /**
   * Assert whole lines pairing resource and reason: bare phrase checks still pass if two reasons'
   * wordings are swapped.
   */
  it('each not-compared entry names its own cause, and a mixed population is counted apart', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        // A service cdkd resolves for nobody (`ssm-secure` does resolve), giving
        // `unresolvedToken`.
        Tokened: resource(LAMBDA, {
          Environment: { Variables: { PW: '{{resolve:notaservice:/pw}}' } },
        }),
        Thrower: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === LAMBDA
        ? {
            readCurrentState: async () => ({
              Environment: { Variables: { PW: 'live-value' } },
            }),
          }
        : {
            readCurrentState: async () => {
              throw awsError('ThrottlingException', 'Rate exceeded');
            },
          }
    );

    const { output } = await runDrift(ARGS);

    expect(output).toContain(
      '! Tokened (AWS::Lambda::Function) — its state records a `{{resolve:...}}` spelling cdkd resolves for nobody'
    );
    expect(output).toContain(
      '! Thrower (AWS::SQS::Queue) — the read or comparison threw, so NONE of its properties were compared'
    );
    expect(output).toContain('not compared AT ALL (the read or comparison failed)');
    expect(output).toContain('only PARTIALLY compared');
  });

  /**
   * The FIRST stack must be the one that throws, or an escaping throw would not stop the second
   * from being read.
   */
  it('--all: a throw in the first stack does not stop the second stack being compared', async () => {
    mockListStacks.mockResolvedValue([
      { stackName: 'StackA', region: 'us-east-1' },
      { stackName: 'StackB', region: 'us-east-1' },
    ]);
    mockGetState.mockImplementation(async (stackName: string) =>
      stackName === 'StackA'
        ? makeState({ Fn: resource(LAMBDA, { MemorySize: 128 }) }, 'StackA')
        : makeState({ Queue: resource(QUEUE, { QueueName: 'ok' }) }, 'StackB')
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE
        ? SIBLING_PROVIDER
        : {
            readCurrentState: async () => {
              throw awsError('ThrottlingException', 'Rate exceeded');
            },
          }
    );

    const { output } = await runDrift(['--all', '--state-bucket', 'b', '--region', 'us-east-1']);

    expect(output).toContain('! Fn (AWS::Lambda::Function)');
    expect(output).toContain('✓ StackB (us-east-1): no drift detected (1 resource checked, 0 unsupported)');
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('--accept does not persist anything for a resource whose read failed', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Fn: resource(LAMBDA, { MemorySize: 128 }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE
        ? SIBLING_PROVIDER
        : {
            readCurrentState: async () => {
              throw awsError('ThrottlingException', 'Rate exceeded');
            },
          }
    );

    const { output } = await runDrift([...ARGS, '--accept', '--yes']);

    expect(mockSaveState).not.toHaveBeenCalled();
    expect(infoText()).toContain('Comparison INCOMPLETE — nothing to accept');
    expect(infoText()).not.toContain('No drift detected');
    void output;
  });
});

describe('a stack in which NOTHING was compared does not get the ✓ glyph (#2154)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockVerifyBucketExists.mockReset().mockResolvedValue(undefined);
    mockAcquireLock.mockReset().mockResolvedValue(true);
    mockReleaseLock.mockReset().mockResolvedValue(undefined);
    mockRegistryGetProvider.mockReset();
    mockRegistryShouldSkip.mockReset().mockReturnValue(false);
    mockCcReadCurrentState.mockReset().mockResolvedValue(undefined);
    warnSpy.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
    mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('a Custom-Resource-only stack warns instead of printing ✓, and still exits 0', async () => {
    mockGetState.mockResolvedValue(
      makeState({ Cr: resource('Custom::MyThing', { ServiceToken: 'arn:aws:lambda:::function:f' }) })
    );

    const { output, error } = await runDrift(ARGS);

    expect(output).toContain('NOTHING was compared');
    expect(output).toContain('0 of 1 resource checked (0 unsupported, 1 skipped)');
    expect(output).not.toContain('✓ TestStack');
    expect(error).toBeUndefined();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('a stack with NO resources keeps the ✓ glyph', async () => {
    mockGetState.mockResolvedValue(makeState({}));

    const { output, error } = await runDrift(ARGS);

    expect(output).toContain('✓ TestStack (us-east-1): no drift detected');
    expect(output).not.toContain('NOTHING was compared');
    expect(error).toBeUndefined();
  });

  it('a stack with one compared resource and one unsupported is not NOTHING-compared, and gets no ✓', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Queue: resource(QUEUE, { QueueName: 'ok' }),
        Other: resource('AWS::Some::Type', {}),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE ? { readCurrentState: async () => ({ QueueName: 'ok' }) } : {}
    );

    const { output, error } = await runDrift(ARGS);

    expect(output).toContain('⚠ TestStack (us-east-1): no drift detected in 1 resource checked, but 1 resource could not be compared (1 unsupported, drift unknown)\n');
    expect(output).not.toContain('✓ TestStack');
    expect(output).not.toContain('NOTHING was compared');
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect((error as Error | undefined)?.message).toBe('__exit__');
  });

  it('a drifted resource beside an unsupported one exits 1, not 2', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Queue: resource(QUEUE, { QueueName: 'ok' }),
        Other: resource('AWS::Some::Type', {}),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE ? { readCurrentState: async () => ({ QueueName: 'changed' }) } : {}
    );

    const { output, error } = await runDrift(ARGS);

    expect(output).toContain('drift detected on 1 resource');
    expect(output).toContain('? Other (AWS::Some::Type)');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(exitSpy).not.toHaveBeenCalledWith(2);
    expect((error as Error | undefined)?.message).toBe('__exit__');
  });

  it('--accept over a drift-unknown-only gap exits 0 and reports the comparison incomplete', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Queue: resource(QUEUE, { QueueName: 'ok' }),
        Other: resource('AWS::Some::Type', {}),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE ? { readCurrentState: async () => ({ QueueName: 'ok' }) } : {}
    );

    const { error } = await runDrift([...ARGS, '--accept', '--yes']);

    expect(infoText()).toContain(
      'Comparison INCOMPLETE — nothing to accept, and that is NOT a clean bill of health: ' +
        '1 of 2 resource(s) could not be compared.'
    );
    expect(infoText()).toContain(
      'cdkd does not know whether these drifted — ' +
        '1 not compared AT ALL: their provider does not support drift detection yet.'
    );
    expect(infoText()).not.toContain('No drift detected — nothing to accept.');
    expect(exitSpy).not.toHaveBeenCalled();
    expect(error).toBeUndefined();
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it('--revert over a drift-unknown-only gap exits 0 and reports the comparison incomplete', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Queue: resource(QUEUE, { QueueName: 'ok' }),
        Other: resource('AWS::Some::Type', {}),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE ? { readCurrentState: async () => ({ QueueName: 'ok' }) } : {}
    );

    const { error } = await runDrift([...ARGS, '--revert', '--yes']);

    expect(infoText()).toContain(
      'Comparison INCOMPLETE — nothing to revert, and that is NOT a clean bill of health: ' +
        '1 of 2 resource(s) could not be compared.'
    );
    expect(infoText()).toContain(
      'cdkd does not know whether these drifted — ' +
        '1 not compared AT ALL: their provider does not support drift detection yet.'
    );
    expect(infoText()).not.toContain('No drift detected — nothing to revert.');
    expect(exitSpy).not.toHaveBeenCalled();
    expect(error).toBeUndefined();
    expect(mockSaveState).not.toHaveBeenCalled();
  });
});

/**
 * Assert the printed line: `saveState` / `update` not being called also holds if the run crashed
 * before remediation.
 */
describe('a remediation run that compared nothing does not report no drift (#2208)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockVerifyBucketExists.mockReset().mockResolvedValue(undefined);
    mockSaveState.mockReset().mockResolvedValue('"etag-2"');
    mockAcquireLock.mockReset().mockResolvedValue(true);
    mockReleaseLock.mockReset().mockResolvedValue(undefined);
    mockRegistryGetProvider.mockReset();
    mockRegistryShouldSkip.mockReset().mockReturnValue(false);
    mockCcReadCurrentState.mockReset().mockResolvedValue(undefined);
    mockIamSend.mockReset();
    errorSpy.mockReset();
    warnSpy.mockReset();
    infoSpy.mockReset();
    debugSpy.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
    mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  const mockUpdate = vi.fn(async () => ({ physicalId: 'phys' }));

  function everyReadThrows(): void {
    mockGetState.mockResolvedValue(
      makeState({
        Fn: resource(LAMBDA, { MemorySize: 128 }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation(() => ({
      readCurrentState: async () => {
        throw awsError('ThrottlingException', 'Rate exceeded');
      },
      update: mockUpdate,
    }));
  }

  it('--accept over a stack whose every read failed says the comparison was INCOMPLETE, not that no drift was detected', async () => {
    mockUpdate.mockClear();
    everyReadThrows();

    const { error } = await runDrift([...ARGS, '--accept', '--yes']);

    const text = infoText();
    expect(text).toContain(
      'Comparison INCOMPLETE — nothing to accept, and that is NOT a clean bill of health: ' +
        '2 of 2 resource(s) could not be compared.'
    );
    expect(text).toContain(
      'cdkd does not know whether these drifted — ' +
        '2 not compared AT ALL: the read or comparison failed.'
    );
    expect(text).not.toContain('Not drift-checked by cdkd at all');
    expect(text).toContain(
      "Re-run 'cdkd drift' without --accept to see which resources and why — " +
        'a detection-only run exits 2 while a comparison is incomplete.'
    );
    expect(text).not.toContain('No drift detected');
    expect(exitSpy).not.toHaveBeenCalled();
    expect(error).toBeUndefined();
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it('--revert over the same stack says the same thing in its own words, and writes nothing', async () => {
    mockUpdate.mockClear();
    everyReadThrows();

    const { error } = await runDrift([...ARGS, '--revert', '--yes']);

    const text = infoText();
    expect(text).toContain(
      'Comparison INCOMPLETE — nothing to revert, and that is NOT a clean bill of health: ' +
        '2 of 2 resource(s) could not be compared.'
    );
    expect(text).toContain(
      'cdkd does not know whether these drifted — ' +
        '2 not compared AT ALL: the read or comparison failed.'
    );
    expect(text).toContain("Re-run 'cdkd drift' without --revert");
    expect(text).not.toContain('No drift detected');
    expect(exitSpy).not.toHaveBeenCalled();
    expect(error).toBeUndefined();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('counts the resources it could not compare against the stack total', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Fn: resource(LAMBDA, { MemorySize: 128 }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE
        ? SIBLING_PROVIDER
        : {
            readCurrentState: async () => {
              throw awsError('ThrottlingException', 'Rate exceeded');
            },
          }
    );

    const { error } = await runDrift([...ARGS, '--accept', '--yes']);

    expect(infoText()).toContain(
      'Comparison INCOMPLETE — nothing to accept, and that is NOT a clean bill of health: ' +
        '1 of 2 resource(s) could not be compared.'
    );
    expect(infoText()).toContain(
      'cdkd does not know whether these drifted — ' +
        '1 not compared AT ALL: the read or comparison failed.'
    );
    expect(exitSpy).not.toHaveBeenCalled();
    expect(error).toBeUndefined();
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it('a stack that was fully compared and has no drift keeps the original message', async () => {
    mockGetState.mockResolvedValue(makeState({ Queue: resource(QUEUE, { QueueName: 'ok' }) }));
    mockRegistryGetProvider.mockImplementation(() => SIBLING_PROVIDER);

    const { error } = await runDrift([...ARGS, '--accept', '--yes']);

    expect(infoText()).toContain('No drift detected — nothing to accept.');
    expect(infoText()).not.toContain('Comparison INCOMPLETE');
    expect(exitSpy).not.toHaveBeenCalled();
    expect(error).toBeUndefined();
  });

  it('a permanently-unresolvable reference does NOT trigger the incomplete message', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Tokened: resource(LAMBDA, {
          Environment: { Variables: { PW: '{{resolve:notaservice:/pw}}' } },
        }),
      })
    );
    mockRegistryGetProvider.mockImplementation(() => ({
      readCurrentState: async () => ({ Environment: { Variables: { PW: 'live-value' } } }),
    }));

    const { output, error } = await runDrift([...ARGS, '--accept', '--yes']);

    expect(output).toContain('! Tokened (AWS::Lambda::Function)');
    expect(infoText()).toContain('No drift detected — nothing to accept.');
    expect(infoText()).not.toContain('Comparison INCOMPLETE');
    expect(exitSpy).not.toHaveBeenCalled();
    expect(error).toBeUndefined();
  });

  it('a genuine drift with no incomplete reads still gets accepted, with no incomplete line', async () => {
    mockGetState.mockResolvedValue(makeState({ Queue: resource(QUEUE, { QueueName: 'ok' }) }));
    mockRegistryGetProvider.mockImplementation(() => ({
      readCurrentState: async () => ({ QueueName: 'CHANGED-IN-CONSOLE' }),
    }));

    const { output, error } = await runDrift([...ARGS, '--accept', '--yes']);

    expect(output).toContain('drift detected on 1 resource');
    expect(mockSaveState).toHaveBeenCalled();
    expect(infoText()).not.toContain('Comparison INCOMPLETE');
    expect(exitSpy).not.toHaveBeenCalled();
    expect(error).toBeUndefined();
  });

  it('drift beside a failed read is still accepted: the incomplete branch does not outrank it', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Fn: resource(LAMBDA, { MemorySize: 128 }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE
        ? { readCurrentState: async () => ({ QueueName: 'CHANGED-IN-CONSOLE' }) }
        : {
            readCurrentState: async () => {
              throw awsError('ThrottlingException', 'Rate exceeded');
            },
          }
    );

    const { output, error } = await runDrift([...ARGS, '--accept', '--yes']);

    expect(output).toContain('drift detected on 1 resource');
    expect(mockSaveState).toHaveBeenCalled();
    expect(infoText()).not.toContain('Comparison INCOMPLETE');
    expect(infoText()).not.toContain('No drift detected');
    expect(output).toContain('! Fn (AWS::Lambda::Function)');
    expect(exitSpy).not.toHaveBeenCalled();
    expect(error).toBeUndefined();
  });

  /**
   * Assert whole lines: count, grouping, order and reason phrases only constrain each other
   * together.
   */
  it('counts and labels EVERY uncompared resource, each by its own reason and claim', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Tokened: resource(LAMBDA, {
          Environment: { Variables: { PW: '{{resolve:notaservice:/pw}}' } },
        }),
        Thrower: resource(QUEUE, { QueueName: 'ok' }),
        NoReadPath: resource('AWS::Some::Type', {}),
        Helper: resource('Custom::S3AutoDeleteObjects', { ServiceToken: 'arn:aws:lambda:::f' }),
        Fine: resource('AWS::SNS::Topic', { TopicName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) => {
      if (type === LAMBDA) {
        return { readCurrentState: async () => ({ Environment: { Variables: { PW: 'live' } } }) };
      }
      if (type === QUEUE) {
        return {
          readCurrentState: async () => {
            throw awsError('ThrottlingException', 'Rate exceeded');
          },
        };
      }
      // No `readCurrentState`: the Cloud Control fallback returns undefined by default, giving
      // `unsupported`.
      if (type === 'AWS::Some::Type') {
        return {};
      }
      return { readCurrentState: async () => ({ TopicName: 'ok' }) };
    });

    const { error } = await runDrift([...ARGS, '--accept', '--yes']);

    expect(infoText()).toContain(
      'Comparison INCOMPLETE — nothing to accept, and that is NOT a clean bill of health: ' +
        '4 of 5 resource(s) could not be compared.'
    );
    expect(infoText()).toContain(
      'cdkd does not know whether these drifted — ' +
        '1 not compared AT ALL: the read or comparison failed; ' +
        '1 not compared AT ALL: their provider does not support drift detection yet; ' +
        '1 only PARTIALLY compared: their state records a `{{resolve:...}}` spelling cdkd ' +
        'resolves for nobody, which no re-run can clear.'
    );
    expect(infoText()).toContain(
      'Not drift-checked by cdkd at all, which is a coverage limit rather than uncertainty — ' +
        '1 not compared AT ALL: cdkd does not drift-check the type.'
    );
    expect(infoText()).not.toContain(
      'cdkd does not drift-check the type, so cdkd does not know whether they drifted'
    );
    expect(infoText()).not.toContain('cdkd refused to resolve');
    expect(exitSpy).not.toHaveBeenCalled();
    expect(error).toBeUndefined();
    expect(mockSaveState).not.toHaveBeenCalled();
  });
});

/**
 * Keep the threshold a literal 5: reading the exported constant would follow it to any value, 0
 * included.
 */
describe('consecutive read failures stop reading the stack (#2207)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  const reads: string[] = [];

  beforeEach(() => {
    reads.length = 0;
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockVerifyBucketExists.mockReset().mockResolvedValue(undefined);
    mockSaveState.mockReset().mockResolvedValue('"etag-2"');
    mockAcquireLock.mockReset().mockResolvedValue(true);
    mockReleaseLock.mockReset().mockResolvedValue(undefined);
    mockRegistryGetProvider.mockReset();
    mockRegistryShouldSkip.mockReset().mockReturnValue(false);
    mockCcReadCurrentState.mockReset().mockResolvedValue(undefined);
    mockIamSend.mockReset();
    errorSpy.mockReset();
    warnSpy.mockReset();
    infoSpy.mockReset();
    debugSpy.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
    mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    ccRoutedTypes.clear();
    ccRoutedTypes.add(CC_ROUTED_TYPE);
    // `mockReset` restores the `vi.fn(impl)` default routing after cases that re-route a type.
    mockRegistryGetProviderFor.mockReset();
  });

  /**
   * `B` read throws, `G` matches, `C` compare throws; CC fallback: `U` no READ handler, `Q`
   * matches, `X` throws; cc-api routed: `K` throws, `R` matches.
   */
  function stackOf(spec: string, stackName = 'TestStack'): ReturnType<typeof makeState> {
    const resources: StackState['resources'] = {};
    [...spec].forEach((role, i) => {
      const id = `R${String(i).padStart(2, '0')}`;
      resources[id] = {
        physicalId: `phys-${id}`,
        resourceType:
          role === 'U'
            ? 'AWS::IAM::UserToGroupAddition'
            : role === 'Q' || role === 'X'
              ? CC_READ_TYPE
              : role === 'K' || role === 'R'
                ? CC_ROUTED_TYPE
                : LAMBDA,
        properties: { MemorySize: 128, Role: role },
      };
    });
    return makeState(resources, stackName);
  }

  const CC_READ_TYPE = 'AWS::Logs::LogGroup';

  const CC_ROUTED_TYPE = 'AWS::Events::Archive';
  const ccRoutedProvider = {
    readCurrentState: async (
      _physicalId: string,
      logicalId: string,
      _type: string,
      properties: Record<string, unknown>
    ) => {
      reads.push(logicalId);
      if (properties['Role'] === 'K') {
        throw awsError('AccessDeniedException', 'not authorized to perform: cloudcontrol:GetResource');
      }
      return { MemorySize: 128, Role: properties['Role'] };
    },
  };
  const ccRoutedTypes = new Set([CC_ROUTED_TYPE]);

  function installProviders(): void {
    mockRegistryGetProviderFor.mockImplementation((input) =>
      ccRoutedTypes.has(input.resourceType)
        ? { provider: ccRoutedProvider, provisionedBy: 'cc-api' }
        : { provider: mockRegistryGetProvider(input.resourceType), provisionedBy: 'sdk' }
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === LAMBDA
        ? {
            readCurrentState: async (
              _physicalId: string,
              logicalId: string,
              _type: string,
              properties: Record<string, unknown>
            ) => {
              reads.push(logicalId);
              if (properties['Role'] === 'B') {
                throw awsError('ExpiredTokenException', 'The security token included in the request is expired');
              }
              if (properties['Role'] === 'F') {
                throw new DriftReadRefusedError('cdkd cannot tell which copy was edited');
              }
              return { MemorySize: 128, Role: properties['Role'] };
            },
            canonicalizeDriftProperties: (_type: string, bag: Record<string, unknown>) => {
              if (bag['Role'] === 'C') throw new TypeError('normalizer bug');
              return bag;
            },
          }
        : {}
    );
    mockCcReadCurrentState.mockImplementation(async (...args: unknown[]) => {
      const [, logicalId, type] = args as [string, string, string];
      const properties = args[3] as Record<string, unknown>;
      reads.push(logicalId);
      if (type === CC_READ_TYPE) {
        if (properties['Role'] === 'X') {
          throw awsError('AccessDeniedException', 'not authorized to perform: cloudcontrol:GetResource');
        }
        return { MemorySize: 128, Role: properties['Role'] };
      }
      throw awsError(
        'UnsupportedActionException',
        'Resource type AWS::IAM::UserToGroupAddition does not support READ action'
      );
    });
  }

  type Json = Array<{
    stack: string;
    clean: Array<{ logicalId: string }>;
    notSupported: Array<{ logicalId: string }>;
    notCompared: Array<{ logicalId: string; cause: string; referencesUnresolved: boolean }>;
  }>;

  async function runJson(args = ARGS): Promise<Json> {
    const { output } = await runDrift([...args, '--json']);
    return JSON.parse(output) as Json;
  }

  function causes(report: Json[number]): Record<string, string> {
    return Object.fromEntries(report.notCompared.map((n) => [n.logicalId, n.cause]));
  }

  it('a stack whose every read throws the same account-wide error is read 5 times, not once per resource, and still exits 2', async () => {
    mockGetState.mockResolvedValue(stackOf('BBBBBBBBBB'));
    installProviders();

    const [report] = await runJson();

    expect(reads).toEqual(['R00', 'R01', 'R02', 'R03', 'R04']);
    expect(causes(report!)).toEqual({
      R00: 'readFailed',
      R01: 'readFailed',
      R02: 'readFailed',
      R03: 'readFailed',
      R04: 'readFailed',
      R05: 'readAborted',
      R06: 'readAborted',
      R07: 'readAborted',
      R08: 'readAborted',
      R09: 'readAborted',
    });
    expect(report!.notCompared.every((n) => n.referencesUnresolved === false)).toBe(true);
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(exitSpy).not.toHaveBeenCalledWith(1);
    expect(exitSpy).not.toHaveBeenCalledWith(0);
  });

  it("a provider's own read refusal (#6616) is readFailed but never trips the breaker", async () => {
    mockGetState.mockResolvedValue(stackOf('FFFFFFFG'));
    installProviders();

    const [report] = await runJson();

    expect(reads).toEqual(['R00', 'R01', 'R02', 'R03', 'R04', 'R05', 'R06', 'R07']);
    expect(Object.values(causes(report!))).toEqual(Array(7).fill('readFailed'));
    expect(report!.clean.map((c) => c.logicalId)).toEqual(['R07']);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('a refusal between failures resets the run: 4 failures, a refusal, 1 failure does not trip', async () => {
    mockGetState.mockResolvedValue(stackOf('BBBBFBG'));
    installProviders();

    const [report] = await runJson();

    expect(reads).toEqual(['R00', 'R01', 'R02', 'R03', 'R04', 'R05', 'R06']);
    expect(Object.values(causes(report!))).toEqual(Array(6).fill('readFailed'));
    expect(report!.clean.map((c) => c.logicalId)).toEqual(['R06']);
  });

  it('says once why it stopped, and names the unread resources in the human report', async () => {
    mockGetState.mockResolvedValue(stackOf('BBBBBBB'));
    installProviders();

    const { output } = await runDrift(ARGS);

    const warns = warnSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(warns.filter((w) => w.includes('cdkd stops reading'))).toEqual([
      "5 reads in a row in this stack failed through cdkd's own (SDK) resource providers — " +
        'expired credentials, a revoked role, a permission all of them need, or a burst of ' +
        "throttling — so cdkd stops reading this stack's resources that way, and reports each " +
        'one left as not compared. Fix the cause, or re-run if it was throttling.',
    ]);
    expect(warns.filter((w) => w.includes('cdkd goes on with the rest of this stack'))).toHaveLength(4);
    expect(output).toContain(
      '7 resource(s) NOT fully compared — 7 not compared AT ALL (the read or comparison failed; ' +
        'never read, because the reads before them in the same stack kept failing):'
    );
    expect(output).toContain(
      '! R05 (AWS::Lambda::Function) — cdkd never read it: 5 reads in a row earlier in this ' +
        'stack, the same way it would have been read, failed — expired credentials, a revoked ' +
        'role, a permission all of them need, or a burst of throttling — so cdkd stopped ' +
        'reading that way (fix the cause, or re-run if it was throttling)'
    );
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('INTERLEAVED failures never trip it: a readable resource between unreadable ones is read and compared (#2151)', async () => {
    mockGetState.mockResolvedValue(stackOf('BBBBGBBBBGB'));
    installProviders();

    const [report] = await runJson();

    expect(reads).toHaveLength(11);
    expect(report!.clean.map((c) => c.logicalId)).toEqual(['R04', 'R09']);
    expect(Object.values(causes(report!))).not.toContain('readAborted');
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('trips AT the threshold: the resource right after the fifth failure is not read', async () => {
    mockGetState.mockResolvedValue(stackOf('BBBBBG'));
    installProviders();

    const [report] = await runJson();

    expect(reads).toEqual(['R00', 'R01', 'R02', 'R03', 'R04']);
    expect(causes(report!)['R05']).toBe('readAborted');
    expect(report!.clean).toEqual([]);
  });

  it('a COMPARISON that throws after a good read resets the count: the credentials work', async () => {
    mockGetState.mockResolvedValue(stackOf('CCCCCCG'));
    installProviders();

    const [report] = await runJson();

    expect(reads).toHaveLength(7);
    expect(report!.clean.map((c) => c.logicalId)).toEqual(['R06']);
    expect(Object.values(causes(report!)).filter((c) => c === 'readFailed')).toHaveLength(6);
    expect(Object.values(causes(report!))).not.toContain('readAborted');
  });

  it('a comparison failure inside a run of read failures breaks the run', async () => {
    mockGetState.mockResolvedValue(stackOf('BBBBCBBBBG'));
    installProviders();

    const [report] = await runJson();

    expect(reads).toHaveLength(10);
    expect(report!.clean.map((c) => c.logicalId)).toEqual(['R09']);
  });

  it('a type with no READ handler resets the count: that throw is about the type, not the account', async () => {
    mockGetState.mockResolvedValue(stackOf('BBBBUBBBBG'));
    installProviders();

    const [report] = await runJson();

    expect(reads).toHaveLength(10);
    expect(report!.notSupported.map((n) => n.logicalId)).toEqual(['R04']);
    expect(report!.clean.map((c) => c.logicalId)).toEqual(['R09']);
  });

  it('a resource that would never reach AWS keeps its own outcome after the breaker trips', async () => {
    const base = stackOf('BBBBBXXXXX');
    base.state.resources['Z1Custom'] = resource('Custom::Thing', { ServiceToken: 'arn' });
    base.state.resources['Z2Api'] = resource('AWS::Test::DenyListed', { Name: 'api' });
    mockGetState.mockResolvedValue(base);
    installProviders();

    const [report] = await runJson();

    expect(reads).toHaveLength(10);
    expect(Object.values(causes(report!)).filter((c) => c === 'readFailed')).toHaveLength(10);
    expect(report!.notSupported.map((n) => n.logicalId)).toEqual(['Z2Api']);
    expect(causes(report!)).not.toHaveProperty('Z1Custom');
    expect(causes(report!)).not.toHaveProperty('Z2Api');
  });

  it('a Cloud Control fallback read that returns resets the count too', async () => {
    mockGetState.mockResolvedValue(stackOf('BBBBQBBBBG'));
    installProviders();

    const [report] = await runJson();

    expect(reads).toHaveLength(10);
    expect(report!.clean.map((c) => c.logicalId)).toEqual(['R04', 'R09']);
    expect(Object.values(causes(report!))).not.toContain('readAborted');
  });

  it('a provider read that returns resets the Cloud Control count as well (#2151 across paths)', async () => {
    mockGetState.mockResolvedValue(stackOf('XXXXGXQ'));
    installProviders();

    const [report] = await runJson();

    expect(reads).toHaveLength(7);
    expect(report!.clean.map((c) => c.logicalId)).toEqual(['R04', 'R06']);
    expect(Object.values(causes(report!))).not.toContain('readAborted');
  });

  it('is per READ PATH: a role missing only the Cloud Control permission still reads through the providers', async () => {
    mockGetState.mockResolvedValue(stackOf('XXXXXGXXG'));
    installProviders();

    const [report] = await runJson();

    expect(reads).toEqual(['R00', 'R01', 'R02', 'R03', 'R04', 'R05', 'R08']);
    expect(report!.clean.map((c) => c.logicalId)).toEqual(['R05', 'R08']);
    expect(causes(report!)).toEqual({
      R00: 'readFailed',
      R01: 'readFailed',
      R02: 'readFailed',
      R03: 'readFailed',
      R04: 'readFailed',
      R06: 'readAborted',
      R07: 'readAborted',
    });
    const warns = warnSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(warns.filter((w) => w.includes('failed through the Cloud Control API'))).toHaveLength(1);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('a deny-listed type whose provider DOES read is aborted like any provider read', async () => {
    const base = stackOf('BBBBB');
    base.state.resources['Z2Api'] = resource('AWS::Test::DenyListed', { Name: 'api' });
    mockGetState.mockResolvedValue(base);
    installProviders();
    const lambdaProvider = mockRegistryGetProvider.getMockImplementation()!;
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === 'AWS::Test::DenyListed'
        ? {
            readCurrentState: async (_p: string, logicalId: string) => {
              reads.push(logicalId);
              return { Name: 'api' };
            },
          }
        : lambdaProvider(type)
    );

    const [report] = await runJson();

    expect(reads).toHaveLength(5);
    expect(causes(report!)['Z2Api']).toBe('readAborted');
  });

  it('once a path has tripped, a failure on the other path no longer promises the rest of the stack', async () => {
    mockGetState.mockResolvedValue(stackOf('BBBBBX'));
    installProviders();

    await runJson();

    const warns = warnSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    const fallbackFailure = warns.filter((w) => w.startsWith('R05 '));
    expect(fallbackFailure).toHaveLength(1);
    expect(fallbackFailure[0]).not.toContain('cdkd goes on with the rest of this stack');
    expect(warns.filter((w) => w.includes('cdkd goes on with the rest of this stack'))).toHaveLength(4);
  });

  it('a resource ROUTED to Cloud Control counts on the Cloud Control path: its denial does not stop SDK reads', async () => {
    mockGetState.mockResolvedValue(stackOf('KKKKKKGRG'));
    installProviders();

    const [report] = await runJson();

    expect(reads).toEqual(['R00', 'R01', 'R02', 'R03', 'R04', 'R06', 'R08']);
    expect(report!.clean.map((c) => c.logicalId)).toEqual(['R06', 'R08']);
    expect(causes(report!)).toEqual({
      R00: 'readFailed',
      R01: 'readFailed',
      R02: 'readFailed',
      R03: 'readFailed',
      R04: 'readFailed',
      R05: 'readAborted',
      R07: 'readAborted',
    });
    const warns = warnSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(warns.filter((w) => w.includes('cdkd stops reading'))).toEqual([
      '5 reads in a row in this stack failed through the Cloud Control API — expired ' +
        'credentials, a revoked role, a permission all of them need, or a burst of throttling ' +
        "— so cdkd stops reading this stack's resources that way, and reports each one left " +
        'as not compared. Fix the cause, or re-run if it was throttling.',
    ]);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('routed and fallback Cloud Control reads share one path', async () => {
    mockGetState.mockResolvedValue(stackOf('KKKXXQ'));
    installProviders();

    const [report] = await runJson();

    expect(reads).toHaveLength(5);
    expect(causes(report!)['R05']).toBe('readAborted');
  });

  it('a DENY-LISTED type routed to Cloud Control still reads, so it is aborted once that path trips', async () => {
    const base = stackOf('KKKKK');
    ccRoutedTypes.add('AWS::ApiGateway::RestApi');
    base.state.resources['Z2Api'] = resource('AWS::ApiGateway::RestApi', { Role: 'R' });
    mockGetState.mockResolvedValue(base);
    installProviders();

    const [report] = await runJson();

    expect(reads).toHaveLength(5);
    expect(causes(report!)['Z2Api']).toBe('readAborted');
  });

  it('is per STACK: a later stack in an --all run is still read and compared', async () => {
    mockListStacks.mockResolvedValue([
      { stackName: 'StackA', region: 'us-east-1' },
      { stackName: 'StackB', region: 'us-east-1' },
    ]);
    mockGetState.mockImplementation(async (stackName: string) =>
      stackName === 'StackA' ? stackOf('BBBBBBB', 'StackA') : stackOf('G', 'StackB')
    );
    installProviders();

    const parsed = await runJson(['--all', '--state-bucket', 'b', '--region', 'us-east-1']);

    const b = parsed.find((r) => r.stack === 'StackB');
    expect(b!.clean.map((c) => c.logicalId)).toEqual(['R00']);
    expect(reads).toHaveLength(6);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });
});
