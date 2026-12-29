import { keysMissingFromIncompleteRead } from '../../../src/provisioning/incomplete-cc-read.js';
import { IncompleteReadError, type ReadCurrentStateContext } from '../../../src/types/resource.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { STACK_REF_MAX_CODE_POINTS } from '../../../src/utils/display-safe.js';

const errorSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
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

const awsScope = vi.hoisted(() => ({
  region: undefined as string | undefined,
  providerRegion: undefined as string | undefined,
}));
vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn((config?: { region?: string }) => ({
    configuredRegion: config?.region,
    get s3() {
      return {};
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (clients: { configuredRegion?: string }, fn: () => unknown) => {
    const previous = awsScope.region;
    awsScope.region = clients.configuredRegion;
    const result = fn();
    if (result instanceof Promise) {
      return result.finally(() => {
        awsScope.region = previous;
      });
    }
    awsScope.region = previous;
    return result;
  },
  getAwsClients: vi.fn(),
}));

const mockLoadJournal = vi.fn<() => Promise<unknown>>(async () => null);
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
    loadRollbackJournal: mockLoadJournal,
    listStacks: mockListStacks,
    verifyBucketExists: mockVerifyBucketExists,
    saveState: mockSaveState,
  })),
}));

const mockAcquireLock = vi.fn<() => Promise<boolean>>();
// Keep getLockInfo mocked: without it the call throws, a best-effort catch swallows it and the
// degraded wording still matches.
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
const mockRegistryGetProviderFor = vi.fn<(input: { resourceType: string }) => unknown>((input) => ({
    provider: mockRegistryGetProvider(input.resourceType),
    provisionedBy: 'sdk',
  }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  // Each registry records its construction-time region, as a provider takes its clients at
  // construction.
  ProviderRegistry: vi.fn(() => {
    const constructedIn = awsScope.region;
    return {
      getProvider: mockRegistryGetProvider,
      getProviderFor: (input: { resourceType: string }) => {
        awsScope.providerRegion = constructedIn;
        return mockRegistryGetProviderFor(input);
      },
      shouldSkipResource: mockRegistryShouldSkip,
      setCustomResourceResponseBucket: vi.fn(),
    };
  }),
}));

const publicSsmProof = vi.hoisted(() => ({
  proven: new Map<string, string>(),
  built: [] as Array<{
    region: string;
    loadEvidence: () => Promise<{ regions: readonly string[]; complete: boolean }>;
  }>,
  askedAbout: [] as unknown[],
}));
vi.mock('../../../src/deployment/public-ssm-proof.js', async () => {
  const { recordProvenPublicExpression } = await import(
    '../../../src/deployment/secret-redaction/mask-only.js'
  );
  return {
    PublicSsmProver: class {
      constructor(
        region: string,
        loadEvidence: () => Promise<{ regions: readonly string[]; complete: boolean }>
      ) {
        publicSsmProof.built.push({ region, loadEvidence });
      }
      async proofBagFor(source: unknown): Promise<Map<string, string>> {
        publicSsmProof.askedAbout.push(source);
        const bag = new Map<string, string>();
        for (const [token, value] of publicSsmProof.proven) {
          recordProvenPublicExpression(bag, token, value);
        }
        return bag;
      }
    },
  };
});

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

import { createStateCommand } from '../../../src/cli/commands/state.js';
import { getCurrentStackInstanceId } from '../../../src/provisioning/resource-name.js';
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

async function runRefresh(
  args: string[]
): Promise<{ output: string; error: unknown }> {
  const cap = captureStdout();
  let error: unknown;
  try {
    const cmd = createStateCommand();
    cmd.exitOverride();
    cmd.commands.forEach((sub) => sub.exitOverride());
    await cmd.parseAsync(['refresh-observed', '--yes', ...args], { from: 'user' });
  } catch (e) {
    error = e;
  } finally {
    cap.restore();
  }
  return { output: cap.output.join(''), error };
}

async function runRefreshUnconfirmed(
  args: string[]
): Promise<{ output: string; error: unknown }> {
  const cap = captureStdout();
  let error: unknown;
  try {
    const cmd = createStateCommand();
    cmd.exitOverride();
    cmd.commands.forEach((sub) => sub.exitOverride());
    await cmd.parseAsync(['refresh-observed', ...args], { from: 'user' });
  } catch (e) {
    error = e;
  } finally {
    cap.restore();
  }
  return { output: cap.output.join(''), error };
}

function makeResource(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: overrides.physicalId ?? 'phys-id',
    resourceType: overrides.resourceType ?? 'AWS::S3::Bucket',
    properties: overrides.properties ?? {},
    ...(overrides.observedProperties && { observedProperties: overrides.observedProperties }),
    ...(overrides.attributes && { attributes: overrides.attributes }),
    ...(overrides.dependencies && { dependencies: overrides.dependencies }),
    ...(overrides.unreadKeysAtCapture && { unreadKeysAtCapture: overrides.unreadKeysAtCapture }),
    // The key must be absent, not present-and-undefined: a real state file's JSON has no key.
    ...(overrides.observedBaselineRefused && {
      observedBaselineRefused: overrides.observedBaselineRefused,
    }),
    ...(overrides.observedBaselineRefusalReason && {
      observedBaselineRefusalReason: overrides.observedBaselineRefusalReason,
    }),
  };
}

function makeState(
  resources: Record<string, ResourceState>,
  stackInstanceId?: string
): { state: StackState; etag: string; migrationPending?: boolean } {
  return {
    state: {
      version: 2,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources,
      outputs: {},
      lastModified: 0,
      ...(stackInstanceId !== undefined && { stackInstanceId }),
    },
    etag: '"etag-1"',
  };
}

describe('cdkd state refresh-observed', () => {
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
    errorSpy.mockReset();
    infoSpy.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.clearAllMocks();
  });

  it('replaces a baseline taken while AWS was modifying the resource (go-to-k/cdkd#9606)', async () => {
    const live = { ReplicationGroupId: 'rg', ReplicationGroupDescription: 'd', Engine: 'redis' };
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Cache: {
          ...makeResource({
            physicalId: 'rg',
            resourceType: 'AWS::ElastiCache::ReplicationGroup',
            properties: { ReplicationGroupDescription: 'd' },
            observedProperties: { ReplicationGroupId: 'rg' },
          }),
          provisionedBy: 'cc-api',
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: vi.fn(async () => live) });
    await runRefresh(['TestStack']);
    expect(mockSaveState.mock.calls[0]?.[2].resources['Cache']?.observedProperties).toEqual(live);
  });

  it.each([
    ['a partial answer', { ReplicationGroupId: 'rg', Port: 6379 }],
    ['a whole answer', { ReplicationGroupId: 'rg', ReplicationGroupDescription: 'd', Port: 6379 }],
  ])('holds %s to the baseline only the journal of an unfinished deploy has (go-to-k/cdkd#9606)', async (name, answer) => {
    const whole = { ReplicationGroupId: 'rg', ReplicationGroupDescription: 'd', Port: 6379 };
    const bare: ResourceState = {
      ...makeResource({
        physicalId: 'rg',
        resourceType: 'AWS::ElastiCache::ReplicationGroup',
        properties: { ReplicationGroupDescription: 'd', Port: 6379 },
      }),
      provisionedBy: 'cc-api',
    };
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Cache: bare }));
    mockLoadJournal.mockReset().mockResolvedValue({
      segments: [
        {
          timestamp: 0,
          operations: [
            { logicalId: 'Cache', changeType: 'UPDATE', resourceType: bare.resourceType, physicalId: 'rg', previousState: { ...bare, observedProperties: whole }, properties: bare.properties },
          ],
        },
      ],
    });
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async (physicalId: string, logicalId: string, resourceType: string, properties: Record<string, unknown>, context: ReadCurrentStateContext) => {
        const missing = await keysMissingFromIncompleteRead({ logicalId, physicalId, resourceType }, answer, {
          baseline: context.driftBaseline,
          baselineFromCloudControl: context.ccApiRead,
          properties,
        });
        if (missing.length > 0) throw new IncompleteReadError(resourceType, missing);
        return answer;
      },
    });
    const partial = name === 'a partial answer';
    await runRefresh(['TestStack']).catch(() => undefined);
    expect(mockLoadJournal).toHaveBeenCalledTimes(partial ? 1 : 0);
    const saved = mockSaveState.mock.calls[0]?.[2].resources['Cache']?.observedProperties;
    expect(saved).toEqual(partial ? undefined : answer);
  });

  it('refuses when the lock is held (acquireLock resolves false)', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b' },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ BucketName: 'b', Tags: [] }),
    });
    mockAcquireLock.mockResolvedValue(false);

    const { error } = await runRefresh(['TestStack']);

    expect(error).toBeDefined();
    expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toMatch(/Could not acquire lock/);
    expect(mockSaveState).not.toHaveBeenCalled();
    expect(mockReleaseLock).not.toHaveBeenCalled();
  });

  it('REFUSES a non-interactive run without --yes, naming -y / --yes', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b' },
        }),
      })
    );

    const { error } = await runRefreshUnconfirmed(['TestStack']);

    expect(error).toBeDefined();
    expect(exitSpy).toHaveBeenCalledWith(1);
    const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
    expect(message).toContain('CdkdError');
    expect(message).toContain('The cdkd state refresh-observed confirmation prompt cannot run');
    expect(message).toContain('-y / --yes');
    expect(mockAcquireLock).not.toHaveBeenCalled();
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it('DROPS the skipped-outputs record it was handed (issue #2740)', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    const handed = makeState({
      Bucket1: makeResource({
        physicalId: 'b',
        resourceType: 'AWS::S3::Bucket',
        properties: { BucketName: 'b' },
      }),
    });
    handed.state.skippedOutputs = { Broken: 'digest-recorded-by-the-last-deploy' };
    mockGetState.mockResolvedValueOnce(handed);
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ BucketName: 'b', Tags: [] }),
    });

    const { error } = await runRefresh(['TestStack']);
    expect(error).toBeUndefined();

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const [, , savedState] = mockSaveState.mock.calls[0] as unknown as [string, string, StackState];
    expect(savedState.resources['Bucket1']!.observedProperties).toBeDefined();
    expect('skippedOutputs' in savedState).toBe(false);
  });

  it('KEEPS the skipped-outputs record when it refreshed nothing (issue #2740, round 6 n15)', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    const handed = makeState({
      Bucket1: makeResource({
        physicalId: 'b',
        resourceType: 'AWS::S3::Bucket',
        properties: { BucketName: 'b' },
      }),
    });
    handed.state.skippedOutputs = { Broken: 'digest-recorded-by-the-last-deploy' };
    mockGetState.mockResolvedValueOnce(handed);
    mockRegistryGetProvider.mockReturnValue({});

    const { error } = await runRefresh(['TestStack']);
    expect(error).toBeUndefined();
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const [, , savedState] = mockSaveState.mock.calls[0] as unknown as [string, string, StackState];
    expect(savedState.skippedOutputs).toEqual({ Broken: 'digest-recorded-by-the-last-deploy' });
  });

  it('refreshes observedProperties on every resource and saves the updated state', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b' },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ BucketName: 'b', Tags: [] }),
    });

    const { error } = await runRefresh(['TestStack']);

    expect(error).toBeUndefined();
    expect(mockAcquireLock).toHaveBeenCalledWith(
      'TestStack',
      'us-east-1',
      expect.any(String),
      'state-refresh-observed'
    );
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const [, , savedState, saveOptions] = mockSaveState.mock.calls[0] as unknown as [
      string,
      string,
      StackState,
      { expectedEtag?: string },
    ];
    expect(saveOptions.expectedEtag).toBe('"etag-1"');
    expect(savedState.resources['Bucket1']?.observedProperties).toEqual({
      BucketName: 'b',
      Tags: [],
    });
    expect(mockReleaseLock).toHaveBeenCalled();
  });

  it('counts providers without readCurrentState as unsupported, leaving observedProperties untouched', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        WithReader: makeResource({
          physicalId: 'a',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'a' },
        }),
        NoReader: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::Foo::Bar',
          properties: {},
        }),
      })
    );
    mockRegistryGetProvider.mockImplementation((t: string) => {
      if (t === 'AWS::S3::Bucket') {
        return { readCurrentState: async () => ({ BucketName: 'a' }) };
      }
      return {};
    });

    const { error } = await runRefresh(['TestStack']);

    expect(error).toBeUndefined();
    const savedState = mockSaveState.mock.calls[0]?.[2] as StackState;
    expect(savedState.resources['WithReader']?.observedProperties).toEqual({ BucketName: 'a' });
    expect(savedState.resources['NoReader']?.observedProperties).toBeUndefined();
  });

  it('retries a throttled read, and saves nothing the throttled attempt noted', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Good: makeResource({ physicalId: 'g', properties: { BucketName: 'g' } }),
      })
    );
    let calls = 0;
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async (
        _id: string,
        _logicalId: string,
        _type: string,
        _properties: unknown,
        context: ReadCurrentStateContext
      ) => {
        if (++calls === 1) {
          context.unreadKeys?.add('BucketName');
          throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
        }
        return { BucketName: 'g' };
      },
    });

    const { error } = await runRefresh(['TestStack']);

    expect(error).toBeUndefined();
    expect(calls).toBe(2);
    const saved = (mockSaveState.mock.calls[0]?.[2] as StackState).resources['Good'];
    expect(saved?.observedProperties).toEqual({ BucketName: 'g' });
    expect(saved?.unreadKeysAtCapture).toBeUndefined();
  });

  it('does not abort when one resource\'s readCurrentState throws (per-resource error swallowed)', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Good: makeResource({
          physicalId: 'g',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'g' },
        }),
        Bad: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::Foo::Bar',
          properties: {},
        }),
      })
    );
    mockRegistryGetProvider.mockImplementation((t: string) => {
      if (t === 'AWS::S3::Bucket') {
        return { readCurrentState: async () => ({ BucketName: 'g' }) };
      }
      return {
        readCurrentState: async () => {
          throw new Error('AccessDenied');
        },
      };
    });

    const { error } = await runRefresh(['TestStack']);

    expect((error as Error).message).toBe('__exit__');
    expect(exitSpy).toHaveBeenCalledWith(2);
    const savedState = mockSaveState.mock.calls[0]?.[2] as StackState;
    expect(savedState.resources['Good']?.observedProperties).toEqual({ BucketName: 'g' });
    expect(savedState.resources['Bad']?.observedProperties).toBeUndefined();
  });

  it('reports a resource AWS says is gone as a named failure, keeping its baseline (go-to-k/cdkd#4283)', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Gone: makeResource({
          physicalId: 'q',
          resourceType: 'AWS::SQS::Queue',
          properties: { QueueName: 'q' },
          observedProperties: { QueueName: 'q' },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => RESOURCE_NOT_FOUND });

    const { error } = await runRefresh(['TestStack']);

    expect((error as Error).message).toBe('__exit__');
    expect(exitSpy).toHaveBeenCalledWith(2);
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('Gone (AWS::SQS::Queue): not found in AWS — it was deleted outside cdkd');
    const failure = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(failure).toContain('1 resource(s) not found in AWS (deleted outside cdkd)');
    expect(failure).not.toContain('to retry');
    const savedState = mockSaveState.mock.calls[0]?.[2] as StackState;
    expect(savedState.resources['Gone']?.observedProperties).toEqual({ QueueName: 'q' });
  });

  it('reads a stack in another region through that region (go-to-k/cdkd#4283)', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'eu-west-1' }]);
    mockGetState.mockResolvedValueOnce({
      ...makeState({
        Q: makeResource({ physicalId: 'q', resourceType: 'AWS::SQS::Queue', properties: { QueueName: 'q' } }),
      }),
    });
    const readRegions: Array<string | undefined> = [];
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => {
        readRegions.push(`${awsScope.providerRegion}/${awsScope.region}`);
        return awsScope.region === 'eu-west-1' && awsScope.providerRegion === 'eu-west-1'
          ? { QueueName: 'q' }
          : RESOURCE_NOT_FOUND;
      },
    });

    const { error } = await runRefresh(['TestStack']);

    expect(error).toBeUndefined();
    expect(readRegions).toEqual(['eu-west-1/eu-west-1']);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('--all across two regions reads each stack through its own region (go-to-k/cdkd#4283)', async () => {
    mockListStacks.mockResolvedValueOnce([
      { stackName: 'StackA', region: 'us-east-1' },
      { stackName: 'StackB', region: 'eu-west-1' },
    ]);
    mockGetState.mockImplementation(async (name: string, region: string) => {
      const st = makeState({
        [`Q${name}`]: makeResource({ physicalId: name, resourceType: 'AWS::SQS::Queue', properties: {} }),
      });
      return { ...st, state: { ...st.state, stackName: name, region } };
    });
    const readRegions: string[] = [];
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => {
        readRegions.push(`${awsScope.providerRegion}/${awsScope.region}`);
        return { QueueName: 'q' };
      },
    });

    await runRefresh(['--all']);

    expect(readRegions).toEqual(['us-east-1/us-east-1', 'eu-west-1/eu-west-1']);
  });

  it('--dry-run prints the planned counts without acquiring a lock or saving state', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Bucket1: makeResource({ resourceType: 'AWS::S3::Bucket' }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ BucketName: 'b' }),
    });

    const { error } = await runRefresh(['TestStack', '--dry-run']);

    expect(error).toBeUndefined();
    const messages = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(messages).toContain('1 resource(s) would be refreshed');
    expect(mockAcquireLock).not.toHaveBeenCalled();
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it('rejects when no stack name is given and --all is absent', async () => {
    mockListStacks.mockResolvedValueOnce([]);

    await runRefresh([]);
    const messages = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(messages).toMatch(/Stack name is required/);
  });

  it('--all refreshes every stack in the bucket', async () => {
    mockListStacks.mockResolvedValueOnce([
      { stackName: 'StackA', region: 'us-east-1' },
      { stackName: 'StackB', region: 'us-east-1' },
    ]);
    // Keyed by stack, not call order: a multi-target run reads each record twice.
    const records: Record<string, ReturnType<typeof makeState>> = {
      StackA: makeState({ A: makeResource({ resourceType: 'AWS::S3::Bucket' }) }),
      StackB: makeState({ B: makeResource({ resourceType: 'AWS::S3::Bucket' }) }),
    };
    mockGetState.mockImplementation(async (stackName: string) => records[stackName] ?? null);
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ BucketName: 'x' }),
    });

    const { error } = await runRefresh(['--all']);

    expect(error).toBeUndefined();
    expect(
      mockSaveState.mock.calls.map((c) => [c[0], Object.keys((c[2] as StackState).resources)])
    ).toEqual([
      ['StackA', ['A']],
      ['StackB', ['B']],
    ]);
  });
});

describe('cdkd state refresh-observed — secret redaction (issue #1926)', () => {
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
    errorSpy.mockReset();
    infoSpy.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.clearAllMocks();
  });

  const SECRET_EXPR = '{{resolve:secretsmanager:prod/db:SecretString:password}}';
  const SECRET_PLAINTEXT = 'hunter2-decrypted';
  /**
   * A literal, not an import: the mask is persisted and user-visible, so a change to it must fail
   * here.
   */
  const SECRET_MASK = '***';

  it('persists the EXPRESSION, not the decrypted value AWS reads back (scalar leaf)', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Fn: makeResource({
          physicalId: 'fn',
          resourceType: 'AWS::Lambda::Function',
          properties: { Environment: { Variables: { DB_PASSWORD: SECRET_EXPR } } },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { DB_PASSWORD: SECRET_PLAINTEXT } },
      }),
    });

    const { error } = await runRefresh(['TestStack']);

    expect(error).toBeUndefined();
    const savedState = mockSaveState.mock.calls[0]?.[2] as StackState;
    expect(savedState.resources['Fn']?.observedProperties).toEqual({
      Environment: { Variables: { DB_PASSWORD: SECRET_EXPR } },
    });
    expect(JSON.stringify(savedState)).not.toContain(SECRET_PLAINTEXT);
  });

  it('reaches a secret nested in an array AWS REORDERED (inherits #1915 keyed descent)', async () => {
    // The readback is deliberately reordered: positional pairing would leave the real secret in
    // plaintext.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: makeResource({
          physicalId: 'task',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: {
            ContainerDefinitions: [
              {
                Name: 'app',
                Environment: [
                  { Name: 'DB_PASSWORD', Value: SECRET_EXPR },
                  { Name: 'LOG_LEVEL', Value: 'debug' },
                ],
              },
            ],
          },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        ContainerDefinitions: [
          {
            Name: 'app',
            Environment: [
              { Name: 'LOG_LEVEL', Value: 'debug' },
              { Name: 'DB_PASSWORD', Value: SECRET_PLAINTEXT },
            ],
          },
        ],
      }),
    });

    const { error } = await runRefresh(['TestStack']);

    expect(error).toBeUndefined();
    const savedState = mockSaveState.mock.calls[0]?.[2] as StackState;
    const observed = savedState.resources['Task']?.observedProperties as {
      ContainerDefinitions: Array<{ Environment: Array<{ Name: string; Value: string }> }>;
    };
    const env = observed.ContainerDefinitions[0]!.Environment;
    expect(env.map((e) => e.Name)).toEqual(['LOG_LEVEL', 'DB_PASSWORD']);
    expect(env.find((e) => e.Name === 'DB_PASSWORD')?.Value).toBe(SECRET_EXPR);
    expect(env.find((e) => e.Name === 'LOG_LEVEL')?.Value).toBe('debug');
    expect(JSON.stringify(savedState)).not.toContain(SECRET_PLAINTEXT);
  });

  async function refreshWith(
    properties: Record<string, unknown>,
    observed: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        R: makeResource({ physicalId: 'r', resourceType: 'AWS::Lambda::Function', properties }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => observed });
    const { error } = await runRefresh(['TestStack']);
    expect(error).toBeUndefined();
    const saved = mockSaveState.mock.calls[0]?.[2] as StackState;
    return saved.resources['R']?.observedProperties as Record<string, unknown>;
  }

  it('LEAK ROW 1: a MIXED source leaf takes the source, not the resolved value', async () => {
    const mixed = `postgres://u:${SECRET_EXPR}@h:5432/db`;
    const observed = await refreshWith(
      { Environment: { Variables: { DB_URL: mixed } } },
      { Environment: { Variables: { DB_URL: `postgres://u:${SECRET_PLAINTEXT}@h:5432/db` } } }
    );
    expect(observed).toEqual({ Environment: { Variables: { DB_URL: mixed } } });
  });

  it('RAW intrinsic properties vs a STRING readback are MASKED, not persisted (issue #2846)', async () => {
    const raw = { 'Fn::Join': ['', ['postgres://u:', SECRET_EXPR, '@h']] };
    const observed = await refreshWith(
      { Url: raw },
      { Url: `postgres://u:${SECRET_PLAINTEXT}@h` }
    );
    expect(observed).toEqual({ Url: SECRET_MASK });
    expect(JSON.stringify(observed)).not.toContain(SECRET_PLAINTEXT);
    expect(observed['Url']).not.toEqual(raw);
  });

  it('an identity key AWS NORMALISED is MASKED rather than persisted (issue #2852)', async () => {
    const observed = await refreshWith(
      { Environment: [{ Name: 'db', Value: SECRET_EXPR }] },
      { Environment: [{ Name: 'DB', Value: SECRET_PLAINTEXT }] }
    );
    expect(observed).toEqual({ Environment: [{ Name: SECRET_MASK, Value: SECRET_MASK }] });
    expect(JSON.stringify(observed)).not.toContain(SECRET_PLAINTEXT);
    expect(JSON.stringify(observed)).not.toContain(SECRET_EXPR);
  });

  it('an array with no identity key is redacted once its literal elements anchor it', async () => {
    const observed = await refreshWith(
      { Command: ['--pw', SECRET_EXPR, '--verbose'] },
      { Command: ['--pw', SECRET_PLAINTEXT, '--verbose'] }
    );
    expect(observed).toEqual({ Command: ['--pw', SECRET_EXPR, '--verbose'] });
    expect(JSON.stringify(observed)).not.toContain(SECRET_PLAINTEXT);
  });

  it('an element with no Name/Key identity is redacted once its own literal field anchors it', async () => {
    const observed = await refreshWith(
      { Fields: [{ Field: 'pw', Val: SECRET_EXPR }] },
      { Fields: [{ Field: 'pw', Val: SECRET_PLAINTEXT }] }
    );
    expect(observed).toEqual({ Fields: [{ Field: 'pw', Val: SECRET_EXPR }] });
    expect(JSON.stringify(observed)).not.toContain(SECRET_PLAINTEXT);
  });

  it('CLOSED (issue #2012): an UNPAIRED element beside a paired one is redacted BY VALUE', async () => {
    const observed = await refreshWith(
      { Environment: [{ Name: 'DB', Value: SECRET_EXPR }] },
      {
        Environment: [
          { Name: 'DB', Value: SECRET_PLAINTEXT },
          { Name: 'DB_COPY', Value: SECRET_PLAINTEXT },
        ],
      }
    );
    expect(observed).toEqual({
      Environment: [
        { Name: 'DB', Value: SECRET_EXPR },
        { Name: 'DB_COPY', Value: SECRET_EXPR },
      ],
    });
    expect(JSON.stringify(observed)).not.toContain(SECRET_PLAINTEXT);
  });

  it('leaves a list as recorded where an item changed beside a secret, as no name proves which one holds it (go-to-k/cdkd#9228)', async () => {
    // Keep the array lengths matched: this separates the identity-key arm from the anchor arm.
    const observed = await refreshWith(
      {
        Environment: [
          { Name: 'DB', Value: SECRET_EXPR },
          { Name: 'GONE', Value: 'removed-from-the-template' },
        ],
      },
      {
        Environment: [
          { Name: 'DB', Value: SECRET_PLAINTEXT },
          { Name: 'EXTRA', Value: 'added-by-aws' },
        ],
      }
    );

    expect(observed).toEqual({
      Environment: [
        { Name: 'DB', Value: SECRET_EXPR },
        { Name: 'GONE', Value: 'removed-from-the-template' },
      ],
    });
  });

  it('CLOSED (issue #2012): an observed KEY the source does not carry, INSIDE the anchor arm', async () => {
    const observed = await refreshWith(
      { Fields: [{ Field: 'pw', Val: SECRET_EXPR }] },
      { Fields: [{ Field: 'pw', Val: SECRET_PLAINTEXT, Extra: SECRET_PLAINTEXT }] }
    );

    expect(observed).toEqual({
      Fields: [{ Field: 'pw', Val: SECRET_EXPR, Extra: SECRET_EXPR }],
    });
    expect(JSON.stringify(observed)).not.toContain(SECRET_PLAINTEXT);
  });

  it('descends per identity-keyed element, reaching BOTH a MIXED leaf and an anchored array', async () => {
    const mixed = `postgres://u:${SECRET_EXPR}@h`;
    const observed = await refreshWith(
      {
        ContainerDefinitions: [
          { Name: 'app', Env: { DB_URL: mixed }, Command: ['--pw', SECRET_EXPR] },
        ],
      },
      {
        ContainerDefinitions: [
          {
            Name: 'app',
            Env: { DB_URL: `postgres://u:${SECRET_PLAINTEXT}@h` },
            Command: ['--pw', SECRET_PLAINTEXT],
          },
        ],
      }
    );
    const cd = (observed['ContainerDefinitions'] as Array<Record<string, unknown>>)[0]!;
    expect((cd['Env'] as Record<string, unknown>)['DB_URL']).toBe(mixed);
    expect(cd['Command']).toEqual(['--pw', SECRET_EXPR]);
    expect(JSON.stringify(observed)).not.toContain(SECRET_PLAINTEXT);
  });

  it('keeps an own __proto__ key in the readback as DATA (issue #1943 class)', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        R: makeResource({
          physicalId: 'r',
          resourceType: 'AWS::Lambda::Function',
          properties: { Pw: SECRET_EXPR },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () =>
        // JSON.parse, not an object literal: it yields an own enumerable `__proto__` key.
        JSON.parse('{"Pw":"' + SECRET_PLAINTEXT + '","__proto__":{"polluted":true}}') as Record<
          string,
          unknown
        >,
    });

    const { error } = await runRefresh(['TestStack']);

    expect(error).toBeUndefined();
    const saved = mockSaveState.mock.calls[0]?.[2] as StackState;
    const observed = saved.resources['R']?.observedProperties as Record<string, unknown>;
    expect(Object.hasOwn(observed, '__proto__')).toBe(true);
    expect(observed['Pw']).toBe(SECRET_EXPR);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(JSON.stringify(saved)).toContain('__proto__');
  });

  it('leaves an ordinary readback untouched, including keys the record does not carry', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b', Tags: [{ Key: 'env', Value: 'prod' }] },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        BucketName: 'b',
        VersioningConfiguration: { Status: 'Enabled' },
        Tags: [
          { Key: 'env', Value: 'prod' },
          { Key: 'aws:cloudformation:stack-name', Value: 'added-by-aws' },
        ],
      }),
    });

    const { error } = await runRefresh(['TestStack']);

    expect(error).toBeUndefined();
    const savedState = mockSaveState.mock.calls[0]?.[2] as StackState;
    expect(savedState.resources['Bucket1']?.observedProperties).toEqual({
      BucketName: 'b',
      VersioningConfiguration: { Status: 'Enabled' },
      Tags: [
        { Key: 'env', Value: 'prod' },
        { Key: 'aws:cloudformation:stack-name', Value: 'added-by-aws' },
      ],
    });
  });

  describe('a PUBLIC ssm mixed leaf (issue #2036)', () => {
    const PUBLIC = '{{resolve:ssm:/app/public-host}}';
    const MIXED = `https://${PUBLIC}/health`;
    const RESOLVED = 'https://db.public.internal/health';

    beforeEach(() => {
      publicSsmProof.proven.clear();
      publicSsmProof.built.length = 0;
      publicSsmProof.askedAbout.length = 0;
    });

    it('keeps the value AWS holds when the stack prover proves the parameter public', async () => {
      publicSsmProof.proven.set(PUBLIC, 'db.public.internal');
      const properties = { Environment: { Variables: { URL: MIXED } } };
      const observed = await refreshWith(properties, {
        Environment: { Variables: { URL: RESOLVED } },
      });
      expect(observed).toEqual({ Environment: { Variables: { URL: RESOLVED } } });
      expect(publicSsmProof.built.map((b) => b.region)).toEqual(['us-east-1']);
      expect(await publicSsmProof.built[0]!.loadEvidence()).toEqual({ regions: [], complete: true });
      expect(publicSsmProof.askedAbout).toEqual([properties]);
    });

    it('an unproven plain ssm token inside a list teaches its embedded off-template echo (go-to-k/cdkd#7160)', async () => {
      const properties = { Users: [{ Password: '{{resolve:ssm:/db/pw}}' }] };
      const observed = await refreshWith(properties, {
        Users: [{ Password: 'pw-refresh-7160' }],
        ConnEcho7160: 'u:pw-refresh-7160@h',
      });
      expect(JSON.stringify(observed)).not.toContain('pw-refresh-7160');
      expect(observed['ConnEcho7160']).toBe('***');
    });

    it('a proven-public value echoed under a key the template lacks stays (go-to-k/cdkd#7160)', async () => {
      const properties = { Environment: { Variables: { URL: MIXED } } };
      const live = { Environment: { Variables: { URL: RESOLVED } }, HostEcho7160: 'db.public.internal' };
      publicSsmProof.proven.set(PUBLIC, 'db.public.internal');
      expect((await refreshWith(properties, live))?.['HostEcho7160']).toBe('db.public.internal');
      publicSsmProof.proven.clear();
      mockSaveState.mockClear();
      expect((await refreshWith(properties, live))?.['HostEcho7160']).toBe(PUBLIC);
    });

    it('CONTROL: with no proof the same leaf still takes the expression', async () => {
      const observed = await refreshWith(
        { Environment: { Variables: { URL: MIXED } } },
        { Environment: { Variables: { URL: RESOLVED } } }
      );
      expect(observed).toEqual({ Environment: { Variables: { URL: MIXED } } });
    });

    it("builds the prover with the stack's producer-region evidence", async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      const loaded = makeState({
        R: makeResource({ physicalId: 'r', resourceType: 'AWS::Lambda::Function' }),
      });
      loaded.state.imports = [
        { exportName: 'X', sourceStack: 'P', sourceRegion: 'eu-west-1' },
      ] as unknown as NonNullable<StackState['imports']>;
      mockGetState.mockResolvedValueOnce(loaded);
      mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => ({}) });
      const { error } = await runRefresh(['TestStack']);
      expect(error).toBeUndefined();
      expect(await publicSsmProof.built[0]!.loadEvidence()).toEqual({
        regions: ['eu-west-1'],
        complete: true,
      });
    });

    it('builds the prover, AND its evidence read, in the STACK region (another region)', async () => {
      const child = makeState({
        R: makeResource({ physicalId: 'r', resourceType: 'AWS::Lambda::Function' }),
      });
      child.state.stackName = 'TestStack~Child';
      child.state.region = 'us-west-2';
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack~Child', region: 'us-west-2' }]);
      mockGetState.mockImplementation(async (name: string) =>
        name === 'TestStack~Child' ? child : null
      );
      mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => ({}) });
      const { error } = await runRefresh(['TestStack~Child']);
      expect(error).toBeUndefined();
      expect(publicSsmProof.built.map((b) => b.region)).toEqual(['us-west-2']);
      mockGetState.mockClear();
      await publicSsmProof.built[0]!.loadEvidence();
      expect(mockGetState.mock.calls).toEqual([['TestStack', 'us-west-2', { readOnly: true }]]);
      mockGetState.mockReset();
    });

    it('evidence that THROWS (a malformed read record) is INCOMPLETE, and the refresh still runs', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      const loaded = makeState({
        R: makeResource({ physicalId: 'r', resourceType: 'AWS::Lambda::Function' }),
      });
      loaded.state.imports = [null] as unknown as NonNullable<StackState['imports']>;
      mockGetState.mockResolvedValueOnce(loaded);
      mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => ({}) });
      const { error } = await runRefresh(['TestStack']);
      expect(error).toBeUndefined();
      await expect(publicSsmProof.built[0]!.loadEvidence()).rejects.toThrow();
    });

    it('a NESTED child whose parent record cannot be read gets INCOMPLETE evidence (go-to-k/cdkd#4213)', async () => {
      const child = makeState({
        R: makeResource({ physicalId: 'r', resourceType: 'AWS::Lambda::Function' }),
      });
      child.state.stackName = 'TestStack~Child';
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack~Child', region: 'us-east-1' }]);
      mockGetState.mockImplementation(async (name: string) =>
        name === 'TestStack~Child' ? child : null
      );
      mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => ({}) });
      const { error } = await runRefresh(['TestStack~Child']);
      expect(error).toBeUndefined();
      expect(mockGetState.mock.calls.map((c) => c[0])).toEqual(['TestStack~Child']);
      expect(await publicSsmProof.built[0]!.loadEvidence()).toEqual({
        regions: [],
        complete: false,
      });
      mockGetState.mockReset();
    });
  });
});

/**
 * Every case needs an unmarked sibling that does refresh, or the assertions can pass with the
 * guard deleted.
 */
describe('cdkd state refresh-observed — import-refused baselines (issue #2944)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  const REFUSED_PLAINTEXT = 'THE-REAL-DECRYPTED-SECRET';
  const WRONG_BRANCH_LITERAL = 'dev-placeholder';

  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockVerifyBucketExists.mockReset().mockResolvedValue(undefined);
    mockSaveState.mockReset().mockResolvedValue('"etag-2"');
    mockAcquireLock.mockReset().mockResolvedValue(true);
    mockReleaseLock.mockReset().mockResolvedValue(undefined);
    mockRegistryGetProvider.mockReset();
    mockRegistryShouldSkip.mockReset().mockReturnValue(false);
    errorSpy.mockReset();
    infoSpy.mockReset();
    warnSpy.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.clearAllMocks();
  });

  it('does NOT refresh a marked resource while an unmarked sibling IS refreshed', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Refused: makeResource({
          physicalId: 'refused',
          resourceType: 'AWS::SQS::Queue',
          properties: { QueueName: 'q', Password: WRONG_BRANCH_LITERAL },
          observedBaselineRefused: true,
        }),
        Sibling: makeResource({
          physicalId: 'sibling',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b' },
        }),
      })
    );
    const readFor: string[] = [];
    mockRegistryGetProvider.mockImplementation((resourceType: string) => ({
      readCurrentState: async (physicalId: string) => {
        readFor.push(physicalId);
        return resourceType === 'AWS::SQS::Queue'
          ? { QueueName: 'q', Password: REFUSED_PLAINTEXT }
          : { BucketName: 'b', Tags: [] };
      },
    }));

    const { error } = await runRefresh(['TestStack']);
    expect(error).toBeUndefined();

    expect(readFor).toEqual(['sibling']);
    const saved = mockSaveState.mock.calls[0]?.[2] as StackState;
    expect(saved.resources['Refused']?.observedProperties).toBeUndefined();
    expect(saved.resources['Refused']?.observedBaselineRefused).toBe(true);
    expect(saved.resources['Sibling']?.observedProperties).toEqual({
      BucketName: 'b',
      Tags: [],
    });
    expect(JSON.stringify(saved)).not.toContain(REFUSED_PLAINTEXT);
  });

  it('counts a refused resource in its OWN tally, not folded into `unsupported`', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Refused: makeResource({
          physicalId: 'refused',
          resourceType: 'AWS::SQS::Queue',
          properties: { QueueName: 'q', Password: WRONG_BRANCH_LITERAL },
          observedBaselineRefused: true,
        }),
        Sibling: makeResource({
          physicalId: 'sibling',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b' },
        }),
        NoReader: makeResource({
          physicalId: 'no-reader',
          resourceType: 'AWS::Foo::Bar',
          properties: {},
        }),
      })
    );
    mockRegistryGetProvider.mockImplementation((resourceType: string) => {
      if (resourceType === 'AWS::SQS::Queue') {
        return { readCurrentState: async () => ({ Password: REFUSED_PLAINTEXT }) };
      }
      if (resourceType === 'AWS::S3::Bucket') {
        return { readCurrentState: async () => ({ BucketName: 'b' }) };
      }
      return {};
    });

    const { error } = await runRefresh(['TestStack']);
    expect(error).toBeUndefined();

    const messages = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(messages).toContain(
      '✓ TestStack (us-east-1): 1 refreshed, 1 unsupported, 0 failed, 1 refused (import baseline refusal)'
    );
    const warnings = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnings).toContain('1 resource(s) were NOT refreshed');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  describe('the refusal warning names the remedy each refusal class has (issue #3465)', () => {
    const refused = (reason?: 'unverifiable-parameter' | 'incomplete-resolution'): ResourceState =>
      makeResource({
        physicalId: `refused-${reason ?? 'reasonless'}`,
        resourceType: 'AWS::SQS::Queue',
        properties: { QueueName: 'q' },
        observedBaselineRefused: true,
        ...(reason && { observedBaselineRefusalReason: reason }),
      });
    const DEPLOY_CLEARS = 'A deploy that actually CHANGES one of them restores its baseline';
    const DEPLOY_CLEARS_FULL =
      `${DEPLOY_CLEARS} — a NO_CHANGE deploy does not, and re-running this command will refuse them again. `;
    const warningsOf = (): string => warnSpy.mock.calls.map((c) => String(c[0])).join('\n');

    beforeEach(() => {
      mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => ({}) });
    });

    it('keeps the deploy remedy when every refusal is one a deploy clears', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ A: refused('incomplete-resolution') }));

      const { error } = await runRefresh(['TestStack']);
      expect(error).toBeUndefined();
      expect(warningsOf()).toContain(DEPLOY_CLEARS_FULL);
      expect(warningsOf()).not.toContain('template parameter');
    });

    it('counts the refusals a deploy may not clear and names the rest apart', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          P: refused('unverifiable-parameter'),
          R: refused(),
          I: refused('incomplete-resolution'),
        })
      );

      const { error } = await runRefresh(['TestStack']);
      expect(error).toBeUndefined();
      const w = warningsOf();
      expect(w).toContain('3 resource(s) were NOT refreshed');
      expect(w).toContain('2 of them may keep the refusal even through a deploy that changes them');
      expect(w).toContain("'cdkd state show' names each one's remedy");
      expect(w).toContain('For the rest, a deploy that actually CHANGES one restores its baseline.');
      expect(w).not.toContain(DEPLOY_CLEARS);
    });

    it('sums the refusals a deploy may not clear across stacks', async () => {
      mockListStacks.mockResolvedValueOnce([
        { stackName: 'StackA', region: 'us-east-1' },
        { stackName: 'StackB', region: 'us-east-1' },
      ]);
      // Keyed by stack: a multi-target run reads each record twice.
      const records: Record<string, ReturnType<typeof makeState>> = {
        StackA: makeState({ P: refused('unverifiable-parameter') }),
        StackB: makeState({ R: refused(), I: refused('incomplete-resolution') }),
      };
      mockGetState.mockImplementation(async (stackName: string) => records[stackName] ?? null);

      const { error } = await runRefresh(['--all']);
      expect(error).toBeUndefined();
      const w = warningsOf();
      expect(w).toContain('3 resource(s) were NOT refreshed');
      expect(w).toContain('2 of them may keep the refusal');
    });

    it('--dry-run words it the same way, with no "rest" when every refusal may stick', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ P: refused('unverifiable-parameter') }));

      const { error } = await runRefresh(['TestStack', '--dry-run']);
      expect(error).toBeUndefined();
      const w = warningsOf();
      expect(w).toContain('1 resource(s) would NOT be refreshed');
      expect(w).toContain('1 of them may keep the refusal even through a deploy that changes them');
      expect(w).not.toContain('For the rest');
      expect(w).not.toContain(DEPLOY_CLEARS);
    });
  });

  it('--dry-run applies the SAME gate: a marked resource is not planned as a refresh', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Refused: makeResource({
          physicalId: 'refused',
          resourceType: 'AWS::SQS::Queue',
          properties: { QueueName: 'q', Password: WRONG_BRANCH_LITERAL },
          observedBaselineRefused: true,
        }),
        Sibling: makeResource({
          physicalId: 'sibling',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b' },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ BucketName: 'b' }),
    });

    const { error } = await runRefresh(['TestStack', '--dry-run']);
    expect(error).toBeUndefined();

    const messages = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(messages).toContain(
      'Plan TestStack (us-east-1): 1 resource(s) would be refreshed, 0 unsupported, ' +
        '1 refused (import baseline refusal)'
    );
    expect(mockAcquireLock).not.toHaveBeenCalled();
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  describe('a malformed record is refused, not refreshed (issue #3018)', () => {
    const MALFORMED_BAGS: ReadonlyArray<readonly [string, unknown]> = [
      ['null', null],
      ['absent', undefined],
      ['a string', 'abcdef'],
      ['an empty string', ''],
      ['a number', 5],
      ['zero', 0],
      ['negative zero', -0],
      ['Infinity', Infinity],
      ['-Infinity', -Infinity],
      // Keep the booleans: Object.entries(true) is [], so without the refusal the run reads an
      // empty stack and succeeds.
      ['true', true],
      ['false', false],
      ['an empty list', []],
    ];

    const MALFORMED_ENTRIES: ReadonlyArray<readonly [string, unknown]> = [
      ['null', null],
      ['a string', 'ab'],
      ['a number', 5],
      ['zero', 0],
      ['negative zero', -0],
      ['Infinity', Infinity],
      ['-Infinity', -Infinity],
      ['a list', []],
      // Keep each shape: falsy values, -0, Infinity and both list sizes each catch a different
      // guard bypass.
      ['an empty string', ''],
      ['a populated list', [{ physicalId: 'p', resourceType: 'AWS::S3::Bucket', properties: {} }]],
      ['an object with no resourceType', { physicalId: 'p', properties: {} }],
      ['true', true],
      ['false', false],
    ];

    function malformedState(resources: unknown): {
      state: StackState;
      etag: string;
    } {
      return {
        state: {
          version: 2,
          stackName: 'TestStack',
          region: 'us-east-1',
          resources: resources as StackState['resources'],
          outputs: {},
          lastModified: 0,
        },
        etag: '"etag-1"',
      };
    }

    for (const mode of [[], ['--dry-run']] as const) {
      const label = mode.length > 0 ? '--dry-run' : 'the real run';

      for (const [shape, bag] of MALFORMED_BAGS) {
        it(`${label}: refuses a resources bag that is ${shape}`, async () => {
          mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
          mockGetState.mockResolvedValueOnce(malformedState(bag));

          const { error } = await runRefresh(['TestStack', ...mode]);

          expect(error).toBeDefined();
          const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
          expect(message).toContain('CdkdError');
          expect(message).toContain("no readable 'resources' map");
          expect(message).toContain('State for TestStack (us-east-1)');
          expect(message).toContain('--json --state-bucket test-bucket');
          expect(mockAcquireLock).not.toHaveBeenCalled();
          expect(mockSaveState).not.toHaveBeenCalled();
        });
      }

      it(`${label}: refuses a bag edited from a MAP into a LIST of resource objects`, async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          malformedState([
            makeResource({ physicalId: 'b1', properties: { BucketName: 'b1' } }),
            makeResource({ physicalId: 'b2', properties: { BucketName: 'b2' } }),
          ])
        );
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({ BucketName: 'b1' }),
        });

        const { error } = await runRefresh(['TestStack', ...mode]);

        expect(error).toBeDefined();
        expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toContain("no readable 'resources' map");
        expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toContain(
          'State for TestStack (us-east-1)'
        );
        expect(mockAcquireLock).not.toHaveBeenCalled();
        expect(mockSaveState).not.toHaveBeenCalled();
      });

      for (const [shape, badEntry] of MALFORMED_ENTRIES) {
        it(`${label}: refuses an ENTRY that is ${shape}, naming it and not its healthy sibling`, async () => {
          mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
          mockGetState.mockResolvedValueOnce(
            malformedState({
              HealthyBucket: makeResource({ physicalId: 'b', properties: { BucketName: 'b' } }),
              BrokenRow: badEntry,
            })
          );
          mockRegistryGetProvider.mockReturnValue({
            readCurrentState: async () => ({ BucketName: 'b' }),
          });

          const { error } = await runRefresh(['TestStack', ...mode]);

          expect(error).toBeDefined();
          const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
          expect(message).toContain('CdkdError');
          expect(message).toContain('BrokenRow');
          expect(message).not.toContain('HealthyBucket');
          expect(message).toContain('State for TestStack (us-east-1)');
          expect(message).toContain('--json --state-bucket test-bucket');
          expect(mockAcquireLock).not.toHaveBeenCalled();
          expect(mockSaveState).not.toHaveBeenCalled();
        });
      }
    }

    const PREFLIGHT_CASES: ReadonlyArray<readonly [string, unknown, string]> = [
      ...MALFORMED_BAGS.map(
        ([shape, bag]) => [`a bag that is ${shape}`, bag, "no readable 'resources' map"] as const
      ),
      ...MALFORMED_ENTRIES.map(
        ([shape, entry]) => [`an entry that is ${shape}`, { BrokenRow: entry }, 'BrokenRow'] as const
      ),
    ];
    for (const [shape, brokenResources, expected] of PREFLIGHT_CASES) {
      it(`--all refuses the WHOLE run over ${shape}, before writing a healthy stack ahead of it`, async () => {
        // StackA must be healthy and sort first, so a missing pre-flight would save it before
        // StackB refuses.
        mockListStacks.mockResolvedValueOnce([
          { stackName: 'StackA', region: 'us-east-1' },
          { stackName: 'StackB', region: 'us-east-1' },
        ]);
        const named = (stackName: string, resources: unknown) => {
          const record = malformedState(resources);
          record.state.stackName = stackName;
          return record;
        };
        const records: Record<string, ReturnType<typeof malformedState>> = {
          StackA: named('StackA', { A: makeResource({ physicalId: 'a' }) }),
          StackB: named('StackB', brokenResources),
        };
        mockGetState.mockImplementation(async (stackName: string) => records[stackName] ?? null);
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({ BucketName: 'a' }),
        });

        const { error } = await runRefresh(['--all', '--yes']);

        expect(error).toBeDefined();
        const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
        expect(message).toContain(expected);
        expect(message).toContain('State for StackB (us-east-1)');
        expect(message).toContain('--json --state-bucket test-bucket');
        expect(mockAcquireLock).not.toHaveBeenCalled();
        expect(mockSaveState).not.toHaveBeenCalled();
      });
    }

    it('--all refuses a LEGACY region-less target before writing a healthy stack ahead of it', async () => {
      mockListStacks.mockResolvedValueOnce([
        { stackName: 'StackA', region: 'us-east-1' },
        { stackName: `Old${String.fromCharCode(0x1b)}'; rm -rf ~ #` },
      ]);
      const healthy = malformedState({ A: makeResource({ physicalId: 'a' }) });
      healthy.state.stackName = 'StackA';
      mockGetState.mockImplementation(async (stackName: string) =>
        stackName === 'StackA' ? healthy : null
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ BucketName: 'a' }),
      });

      const { error } = await runRefresh(['--all', '--yes']);

      expect(error).toBeDefined();
      const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(message).toContain('legacy state record without a region');
      expect(message).not.toContain(String.fromCharCode(0x1b));
      expect(message).not.toContain('Old');
      expect(message).toContain(
        "A stack whose name is not a plain identifier (see 'cdkd state list --long') has only a legacy"
      );
      expect(message).toContain('does NOT render exactly');
      expect(message).toMatch(/^Migrate with: cdkd deploy '<stack>'$/m);
      expect(message).not.toMatch(/cdkd deploy 'Old/);
      expect(mockGetState).not.toHaveBeenCalled();
      expect(mockAcquireLock).not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    for (const [label, name] of [
      ['a non-breaking space', 'Prod\u00a0Stack'],
      ['a wildcard', '*'],
      ['a wildcard after a prefix', 'Prod-*'],
      ['a display path', 'Stage/Stack'],
      ['a leading hyphen', '--all'],
      ['a single leading hyphen', '-x'],
      ['a bare hyphen', '-'],
    ] as const) {
      it(`HOLDS the name out of the \`cdkd deploy\` command for a legacy name with ${label}`, async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: name }]);
        mockGetState.mockResolvedValue(null);

        const { error } = await runRefresh(['--all', '--yes']);

        expect(error).toBeDefined();
        const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
        expect(message).toContain('legacy state record without a region');
        expect(message).toMatch(/^Migrate with: cdkd deploy '<stack>'$/m);
        expect(message).not.toContain(`cdkd deploy ${name}`);
        expect(message).not.toContain(`cdkd deploy '${name}'`);
        expect(message).toMatch(/cdkd deploy '<stack>'/);
        expect(message.match(/cdkd deploy \S+/g)).toEqual(["cdkd deploy '<stack>'"]);
      });
    }

    it('does not print a TRAILING-SPACE key as its healthy sibling (go-to-k/cdkd#3499 M9)', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'ProdStack ' }]);
      mockGetState.mockResolvedValue(null);

      const { error } = await runRefresh(['--all', '--yes']);

      expect(error).toBeDefined();
      const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(message).not.toContain('Stack ProdStack has only');
      expect(message).toContain('does NOT render exactly');
      expect(message).toContain("list the records as stored with 'cdkd state list --long'");
      expect(message).toMatch(/^Migrate with: cdkd deploy '<stack>'$/m);
    });

    it('gives a NAMED legacy name no withheld-name clause (go-to-k/cdkd#3499 M11)', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'Parent~Child' }]);
      mockGetState.mockResolvedValue(null);

      const { error } = await runRefresh(['--all', '--yes']);

      expect(error).toBeDefined();
      const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(message).toContain('Stack Parent~Child has only a legacy state record');
      expect(message).toMatch(/^Migrate with: cdkd deploy 'Parent~Child'$/m);
      expect(message.trimEnd().endsWith(`Migrate with: cdkd deploy 'Parent~Child'`)).toBe(true);
      expect(message).not.toContain('does NOT render exactly');
      expect(message).not.toContain('is not a plain identifier');
      expect(message).not.toContain('is not named in the command below');
    });

    it('WITHHOLDS an exact but non-plain legacy name from BOTH the prose and the command (go-to-k/cdkd#3696)', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'Old;Stack' }]);
      mockGetState.mockResolvedValue(null);

      const { error } = await runRefresh(['--all', '--yes']);

      expect(error).toBeDefined();
      const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(message).toContain('legacy state record without a region');
      expect(message).not.toContain('Old;Stack');
      expect(message).toContain('is not a plain identifier');
      expect(message).toMatch(/^Migrate with: cdkd deploy '<stack>'$/m);
      expect(message.trimEnd().endsWith(`Migrate with: cdkd deploy '<stack>'`)).toBe(true);
    });

    it('cannot be wrapped into a counterfeit `Migrate with:` row by a padded legacy name (go-to-k/cdkd#3696)', async () => {
      const forged = `ProdStack${' '.repeat(60)}Migrate with: cdkd destroy --all --force #`;
      mockListStacks.mockResolvedValueOnce([{ stackName: forged }]);
      mockGetState.mockResolvedValue(null);

      const { error } = await runRefresh(['--all', '--yes']);

      expect(error).toBeDefined();
      const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(message).toContain('legacy state record without a region');
      expect(message).not.toContain('cdkd destroy');
      expect(message).not.toContain('ProdStack');
      expect(message.match(/Migrate with:/g)).toEqual(['Migrate with:']);
      expect(message).toMatch(/^Migrate with: cdkd deploy '<stack>'$/m);
    });

    it('explains the HOLE for an option-shaped legacy name (go-to-k/cdkd#3499 M11)', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: '--all' }]);
      mockGetState.mockResolvedValue(null);

      const { error } = await runRefresh(['--all', '--yes']);

      expect(error).toBeDefined();
      const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(message).toMatch(/^Migrate with: cdkd deploy '<stack>'$/m);
      expect(message).toContain(
        `This record's name begins with a '-', so it is not safe to print as an argument to ` +
          `'cdkd deploy' — a name like '--all' is parsed as the FLAG and targets every stack`
      );
      expect(message).toContain('it is not named in the command below');
      expect(message.trimEnd().endsWith(`Migrate with: cdkd deploy '<stack>'`)).toBe(true);
      expect(message).not.toContain('does NOT render exactly');
      expect(message).toContain(
        "A stack whose name is not a plain identifier (see 'cdkd state list --long') has only a legacy"
      );
      expect(message).not.toContain('Stack --all');
    });

    for (const [label, name] of [
      ['a wildcard', '*'],
      ['a wildcard after a prefix', 'Prod-*'],
      ['a display path', 'Stage/Stack'],
    ] as const) {
      it(`explains the HOLE as a PATTERN for a legacy name with ${label} (go-to-k/cdkd#3499 M11)`, async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: name }]);
        mockGetState.mockResolvedValue(null);

        const { error } = await runRefresh(['--all', '--yes']);

        expect(error).toBeDefined();
        const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
        expect(message).toContain(
          `This record's name would be read as a PATTERN by 'cdkd deploy', which can match ` +
            `other stacks`
        );
        expect(message).toMatch(/^Migrate with: cdkd deploy '<stack>'$/m);
        expect(message.trimEnd().endsWith(`Migrate with: cdkd deploy '<stack>'`)).toBe(true);
        expect(message).not.toContain('does NOT render exactly');
        expect(message).not.toContain(`begins with a '-'`);
        expect(message).not.toContain(`Stack ${name} has only`);
        expect(message).toContain('A stack whose name is not a plain identifier');
      });
    }

    it('explains the HOLE as OVER-LONG for a legacy name past the cap (go-to-k/cdkd#3499 M11)', async () => {
      // listStacks can never return a name this long; the mock is the only way to reach this arm.
      const overLong = 'A'.repeat(STACK_REF_MAX_CODE_POINTS + 1);
      mockListStacks.mockResolvedValueOnce([{ stackName: overLong }]);
      mockGetState.mockResolvedValue(null);

      const { error } = await runRefresh(['--all', '--yes']);

      expect(error).toBeDefined();
      const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(message).toContain(`This record's name is too long to print`);
      expect(message).toMatch(/^Migrate with: cdkd deploy '<stack>'$/m);
      expect(message.trimEnd().endsWith(`Migrate with: cdkd deploy '<stack>'`)).toBe(true);
      expect(message).not.toContain('does NOT render exactly');
    });

    it('explains the HOLE as EMPTY for a blank legacy name (go-to-k/cdkd#3499 M11)', async () => {
      // listStacks drops empty stack names; the mock is the only way to reach this arm.
      mockListStacks.mockResolvedValueOnce([{ stackName: '' }]);
      mockGetState.mockResolvedValue(null);

      const { error } = await runRefresh(['--all', '--yes']);

      expect(error).toBeDefined();
      const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(message).toContain(`This record's name is empty`);
      expect(message).toMatch(/^Migrate with: cdkd deploy '<stack>'$/m);
      expect(message.trimEnd().endsWith(`Migrate with: cdkd deploy '<stack>'`)).toBe(true);
      expect(message).not.toContain('does NOT render exactly');
      expect(message).not.toContain('would be read as a PATTERN');
    });

    it('prints the `cdkd deploy` example for an ordinary HYPHENATED legacy name', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'My-App-Stack' }]);
      mockGetState.mockResolvedValue(null);

      const { error } = await runRefresh(['--all', '--yes']);

      expect(error).toBeDefined();
      const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(message).toMatch(/^Migrate with: cdkd deploy My-App-Stack$/m);
      expect(message.trimEnd().endsWith('Migrate with: cdkd deploy My-App-Stack')).toBe(true);
    });

    it('prints the `cdkd deploy` example for a legacy target whose name is a plain identifier', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'Parent~Child' }]);
      mockGetState.mockResolvedValue(null);

      const { error } = await runRefresh(['--all', '--yes']);

      expect(error).toBeDefined();
      const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(message).toMatch(/^Migrate with: cdkd deploy 'Parent~Child'$/m);
      expect(message.trimEnd().endsWith("Migrate with: cdkd deploy 'Parent~Child'")).toBe(true);
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it('--all leaves a target with NO record to the loop, which names it', async () => {
      mockListStacks.mockResolvedValueOnce([
        { stackName: 'StackA', region: 'us-east-1' },
        { stackName: 'Gone', region: 'us-east-1' },
      ]);
      const healthy = malformedState({ A: makeResource({ physicalId: 'a' }) });
      healthy.state.stackName = 'StackA';
      mockGetState.mockImplementation(async (stackName: string) =>
        stackName === 'StackA' ? healthy : null
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ BucketName: 'a' }),
      });

      const { error } = await runRefresh(['--all', '--yes']);

      expect(error).toBeDefined();
      const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(message).toContain('No state found for stack Gone (us-east-1).');
      expect(message).not.toContain('TypeError');
    });

    it('a healthy record still refreshes and saves — the guards are not a blanket refusal', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Bucket1: makeResource({ physicalId: 'b', properties: { BucketName: 'b' } }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ BucketName: 'b', Tags: [] }),
      });

      const { error } = await runRefresh(['TestStack']);

      expect(error).toBeUndefined();
      expect(mockAcquireLock).toHaveBeenCalled();
      expect(mockSaveState).toHaveBeenCalled();
    });

    it('an EMPTY bag is a legitimate record and still takes the no-resources path', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({}));

      const { error } = await runRefresh(['TestStack']);

      expect(error).toBeUndefined();
      expect(infoSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
        'no resources in state, skipping'
      );
      expect(mockAcquireLock).not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it('#5064: readCurrentState runs inside the record stack instance scope', async () => {
      const STACK_INSTANCE_ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
      const seenIds: Array<string | undefined> = [];
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState(
          {
            Bucket1: makeResource({ physicalId: 'b', properties: { BucketName: 'b' } }),
          },
          STACK_INSTANCE_ID
        )
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => {
          seenIds.push(getCurrentStackInstanceId());
          return { BucketName: 'b', Tags: [] };
        },
      });

      const { error } = await runRefresh(['TestStack']);

      expect(error).toBeUndefined();
      expect(seenIds).toEqual([STACK_INSTANCE_ID]);
    });
  });
});

describe('cdkd state refresh-observed — a declared property changed outside cdkd (issue #9580)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  const TYPE = 'AWS::Events::ApiDestination';
  const declared = {
    ConnectionArn: 'arn:aws:events:us-east-1:111111111111:connection/c/1',
    InvocationEndpoint: 'https://example.com/hook',
    HttpMethod: 'POST',
    InvocationRateLimitPerSecond: 5,
  };

  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockVerifyBucketExists.mockReset().mockResolvedValue(undefined);
    mockSaveState.mockReset().mockResolvedValue('"etag-2"');
    mockAcquireLock.mockReset().mockResolvedValue(true);
    mockReleaseLock.mockReset().mockResolvedValue(undefined);
    mockRegistryGetProvider.mockReset();
    mockRegistryShouldSkip.mockReset().mockReturnValue(false);
    errorSpy.mockReset();
    infoSpy.mockReset();
    warnSpy.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.clearAllMocks();
  });

  async function refreshWith(
    resource: ResourceState,
    read: Record<string, unknown>
  ): Promise<ResourceState | undefined> {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Dest: resource }));
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => read });
    const { error } = await runRefresh(['TestStack']);
    expect(error).toBeUndefined();
    const saved = mockSaveState.mock.calls[0]?.[2] as StackState;
    return saved.resources['Dest'];
  }

  it('keeps the declared value in a first baseline, so drift still reports the change', async () => {
    const saved = await refreshWith(
      makeResource({ physicalId: 'dest', resourceType: TYPE, properties: declared }),
      { ...declared, InvocationRateLimitPerSecond: 50, Name: 'dest' }
    );
    expect(saved?.observedProperties).toEqual({ ...declared, Name: 'dest' });
  });

  it('keeps the earlier baseline at a declared key, and takes AWS at an undeclared one', async () => {
    const saved = await refreshWith(
      makeResource({
        physicalId: 'dest',
        resourceType: TYPE,
        properties: declared,
        observedProperties: { ...declared, Name: 'dest', Description: 'before' },
      }),
      { ...declared, InvocationRateLimitPerSecond: 50, Name: 'dest', Description: 'after' }
    );
    expect(saved?.observedProperties).toEqual({ ...declared, Name: 'dest', Description: 'after' });
  });

  it('keeps a value drift --accept took, which AWS still holds', async () => {
    const accepted = { ...declared, InvocationRateLimitPerSecond: 50, Name: 'dest' };
    const saved = await refreshWith(
      makeResource({
        physicalId: 'dest',
        resourceType: TYPE,
        properties: declared,
        observedProperties: accepted,
      }),
      accepted
    );
    expect(saved?.observedProperties).toEqual(accepted);
  });

  it('compares a declared key the earlier baseline lacks with the template', async () => {
    const { InvocationRateLimitPerSecond: _unread, ...unread } = declared;
    const saved = await refreshWith(
      makeResource({
        physicalId: 'dest',
        resourceType: TYPE,
        properties: declared,
        observedProperties: { ...unread, Name: 'dest' },
        unreadKeysAtCapture: ['InvocationRateLimitPerSecond'],
      }),
      { ...declared, InvocationRateLimitPerSecond: 50, Name: 'dest' }
    );
    expect(saved?.observedProperties).toEqual({ ...declared, Name: 'dest' });
  });

  it('keeps a removal drift --accept took at a declared key', async () => {
    const { InvocationRateLimitPerSecond: _removed, ...accepted } = declared;
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Dest: makeResource({
          physicalId: 'dest',
          resourceType: TYPE,
          properties: declared,
          observedProperties: { ...accepted, Name: 'dest' },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ ...accepted, Name: 'dest' }),
      getDriftReadbackKeys: () => Object.keys(declared),
    });
    const { error } = await runRefresh(['TestStack']);
    expect(error).toBeUndefined();
    const saved = mockSaveState.mock.calls[0]?.[2] as StackState;
    expect(saved.resources['Dest']?.observedProperties).toEqual({ ...accepted, Name: 'dest' });
  });

  it('takes an engine version AWS moved within the declared one', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Db: makeResource({
          physicalId: 'db',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { Engine: 'postgres', EngineVersion: '15' },
          observedProperties: { Engine: 'postgres', EngineVersion: '15.5' },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Engine: 'postgres', EngineVersion: '15.6' }),
    });
    const { error } = await runRefresh(['TestStack']);
    expect(error).toBeUndefined();
    const saved = mockSaveState.mock.calls[0]?.[2] as StackState;
    expect(saved.resources['Db']?.observedProperties).toEqual({
      Engine: 'postgres',
      EngineVersion: '15.6',
    });
  });

  it('keeps a plain member beside a secret, and stores no plaintext (#9581)', async () => {
    const ref = '{{resolve:secretsmanager:arn:aws:secretsmanager:us-east-1:123456789012:secret:db-AbCdEf:SecretString:password::}}';
    const plaintext = 'pw-9581-plaintext-value';
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Fn: makeResource({
          physicalId: 'fn',
          resourceType: 'AWS::Lambda::Function',
          properties: { FunctionName: 'fn', Environment: { Variables: { DB_PASSWORD: ref, LOG_LEVEL: 'info' } } },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        FunctionName: 'fn',
        Environment: { Variables: { DB_PASSWORD: plaintext, LOG_LEVEL: 'debug' } },
      }),
    });
    const { error } = await runRefresh(['TestStack']);
    expect(error).toBeUndefined();
    const saved = mockSaveState.mock.calls[0]?.[2] as StackState;
    const observed = saved.resources['Fn']?.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['LOG_LEVEL']).toBe('info');
    expect(JSON.stringify(saved)).not.toContain(plaintext);
  });

  it('takes AWS whole when nothing declared differs', async () => {
    const read = { ...declared, Name: 'dest' };
    const saved = await refreshWith(
      makeResource({ physicalId: 'dest', resourceType: TYPE, properties: declared }),
      read
    );
    expect(saved?.observedProperties).toEqual(read);
  });
});
