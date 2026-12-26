import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';

const errorSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());
const debugSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  // Keep mocked: drift.ts calls this on `--json`; if absent it throws and every `--json` case
  // parses an empty string.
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

const SECRET_EXPR = '{{resolve:secretsmanager:cdkd-test-secret:SecretString:password::}}';
const SECRET_PLAINTEXT = 'cdkd-known-pw-123';
const OTHER_EXPR = '{{resolve:secretsmanager:cdkd-other-secret:SecretString:password::}}';
const OTHER_PLAINTEXT = 'cdkd-other-pw-777';
const SECURE_EXPR = '{{resolve:ssm:/cdkd/test/secure}}';
const SECURE_PLAINTEXT = 'cdkd-known-secure-value-456';
const PUBLIC_SSM_EXPR = '{{resolve:ssm:/cdkd/test/public}}';
// Deliberately unsupported spelling: the resolver returns the literal, so AWS holds it verbatim
// and it is not a secret.
const UNSUPPORTED_EXPR = '{{resolve:notaservice:/cdkd/test/unsupported}}';
const LIVE_AT_UNSUPPORTED = 'cdkd-live-at-lookalike-000';
const SSM_SECURE_EXPR = '{{resolve:ssm-secure:/cdkd/test/secure}}';
const ROTATED_SECURE_PLAINTEXT = 'cdkd-rotated-secure-value-999';
const PUBLIC_SSM_VALUE = 'cdkd-known-ssm-value';

const mockSecretsManagerSend = vi.hoisted(() =>
  vi.fn(async (command: { input?: { SecretId?: string } }) =>
    command?.input?.SecretId === 'cdkd-other-secret'
      ? { SecretString: JSON.stringify({ password: 'cdkd-other-pw-777' }) }
      : { SecretString: JSON.stringify({ password: 'cdkd-known-pw-123' }) }
  )
);
const mockSsmSend = vi.hoisted(() =>
  vi.fn(async (command: { input?: { Name?: string } }) =>
    command?.input?.Name === '/cdkd/test/public'
      ? { Parameter: { Value: 'cdkd-known-ssm-value', Type: 'String' } }
      : { Parameter: { Value: 'cdkd-known-secure-value-456', Type: 'SecureString' } }
  )
);
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({
    secretsManager: { send: mockSecretsManagerSend },
    ssm: { send: mockSsmSend },
  }),
}));

const mockGetState =
  vi.fn<
    (
      stackName: string,
      region: string
    ) => Promise<{ state: StackState; etag: string; migrationPending?: boolean } | null>
  >();
const mockListStacks = vi.fn<() => Promise<Array<{ stackName: string; region?: string }>>>();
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
const mockReleaseLock = vi.fn<() => Promise<void>>();
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: mockAcquireLock,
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
  ProviderRegistry: vi.fn(() => ({
    getProvider: mockRegistryGetProvider,
    getProviderFor: mockRegistryGetProviderFor,
    shouldSkipResource: mockRegistryShouldSkip,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({
    readCurrentState: vi.fn(async () => undefined),
  })),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';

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

const LAMBDA_TYPE = 'AWS::Lambda::Function';

function lambdaResource(observedOverride?: Record<string, unknown>): ResourceState {
  const templateBag = {
    FunctionName: 'fn',
    Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } },
  };
  return {
    physicalId: 'fn',
    resourceType: LAMBDA_TYPE,
    properties: JSON.parse(JSON.stringify(templateBag)) as Record<string, unknown>,
    observedProperties:
      observedOverride ?? (JSON.parse(JSON.stringify(templateBag)) as Record<string, unknown>),
  };
}

function makeState(resources: Record<string, ResourceState>): {
  state: StackState;
  etag: string;
} {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources,
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

function awsEnv(extra: Record<string, string> = {}): Record<string, unknown> {
  return {
    FunctionName: 'fn',
    Environment: {
      Variables: { SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'ok', ...extra },
    },
  };
}

describe('cdkd drift — secret dynamic references (issue #1914)', () => {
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
    mockSecretsManagerSend.mockClear();
    mockSecretsManagerSend.mockImplementation(async (command: { input?: { SecretId?: string } }) =>
      command?.input?.SecretId === 'cdkd-other-secret'
        ? { SecretString: JSON.stringify({ password: OTHER_PLAINTEXT }) }
        : { SecretString: JSON.stringify({ password: SECRET_PLAINTEXT }) }
    );
    // Re-implement, not just clear: `mockClear` keeps a test's `mockImplementation`, which would
    // leak into later cases.
    mockSsmSend.mockClear();
    mockSsmSend.mockImplementation(async (command: { input?: { Name?: string } }) =>
      command?.input?.Name === '/cdkd/test/public'
        ? { Parameter: { Value: PUBLIC_SSM_VALUE, Type: 'String' } }
        : { Parameter: { Value: SECURE_PLAINTEXT, Type: 'SecureString' } }
    );
    errorSpy.mockReset();
    warnSpy.mockReset();
    infoSpy.mockReset();
    debugSpy.mockReset();
    // The resolved-value cache is module-global; clear it so send call-count assertions hold.
    resetAccountInfoCache();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('reports NO drift when the only difference is expression-vs-resolved-plaintext', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => awsEnv() });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('no drift detected');
    expect(exitSpy).not.toHaveBeenCalled();
    expect(mockSecretsManagerSend).toHaveBeenCalledTimes(1);
  });

  it('detects a console-side change to a secret-bearing property, and MASKS the AWS side', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
    });

    const { output } = await runDrift(['TestStack']);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(output).toContain('Environment.Variables.SECRET_PASSWORD');
    expect(output).toContain(SECRET_MASK);
    expect(output).not.toContain('tampered-in-the-console');
    expect(output).toContain(SECRET_EXPR);
    expect(output).not.toContain(SECRET_PLAINTEXT);
  });

  it.each([
    ['a secret', SECRET_EXPR, SECRET_EXPR],
    ['a public parameter', PUBLIC_SSM_VALUE, PUBLIC_SSM_EXPR],
    ['a secret, encoded', SECRET_EXPR, Buffer.from(SECRET_EXPR).toString('base64')],
  ])('reports that AWS holds the text of a reference to %s', async (_kind, recorded, live) => {
    const bag = (value: string): Record<string, unknown> => ({
      FunctionName: 'fn',
      Environment: { Variables: { SECRET_PASSWORD: value, PLAIN: 'ok' } },
    });
    const resource = { ...lambdaResource(bag(recorded)), properties: bag(recorded) };
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: resource }));
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => bag(live) });
    const { output } = await runDrift(['TestStack']);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(output).toContain('SECRET_PASSWORD');
    expect(output).not.toContain(SECRET_PLAINTEXT);
  });

  it('MASKS the previous version of a rotated secret instead of printing it', async () => {
    const ROTATED_AWAY = 'cdkd-previous-pw-000';
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: ROTATED_AWAY }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain(ROTATED_AWAY);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    const change = payload[0]!.drifted[0]!.changes.find(
      (c) => c.path === 'Environment.Variables.SECRET_PASSWORD'
    );
    expect(change?.awsValue).toBe(SECRET_MASK);
  });

  it('does not mask a NON-secret property that merely sits beside a secret one', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'edited-in-the-console' }),
    });

    const { output } = await runDrift(['TestStack']);

    expect(output).toContain('Environment.Variables.PLAIN');
    expect(output).toContain('edited-in-the-console');
    expect(output).not.toContain(SECRET_MASK);
  });

  it('shows a declared literal that CONTAINS the secret text as written (issue #7351)', async () => {
    const literal = `${SECRET_PLAINTEXT}-suffix`;
    const resource = lambdaResource({
      FunctionName: 'fn',
      LogTypes: [`${SECRET_PLAINTEXT}-suffix`],
      Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } },
    });
    resource.properties = { ...resource.properties, LogTypes: [literal] };
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: resource }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        ...awsEnv(),
        LogTypes: [literal, `${SECRET_PLAINTEXT}-edited`],
      }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; stateValue: unknown; awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    const change = payload[0]!.drifted[0]!.changes.find((c) => c.path === 'LogTypes');
    expect(change?.stateValue).toEqual([literal]);
    expect(change?.awsValue).toEqual([literal, `${SECRET_EXPR}-edited`]);
  });

  it('treats a SecureString ssm reference as secret and a String one as public (issue #1901)', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: {
            Environment: {
              Variables: { SSM_SECURE: SECURE_EXPR, SSM_PUBLIC: PUBLIC_SSM_EXPR },
            },
          },
          observedProperties: {
            Environment: {
              Variables: { SSM_SECURE: SECURE_EXPR, SSM_PUBLIC: PUBLIC_SSM_VALUE },
            },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: {
          Variables: { SSM_SECURE: 'rotated-away-secure', SSM_PUBLIC: 'changed-in-console' },
        },
      }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain('rotated-away-secure');
    expect(output).not.toContain(SECURE_PLAINTEXT);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    const changes = payload[0]!.drifted[0]!.changes;
    expect(
      changes.find((c) => c.path === 'Environment.Variables.SSM_SECURE')?.awsValue
    ).toBe(SECRET_MASK);
    expect(
      changes.find((c) => c.path === 'Environment.Variables.SSM_PUBLIC')?.awsValue
    ).toBe('changed-in-console');
  });

  it('masks a secret nested in an ARRAY element, against the array path the comparator emits', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Tags: [{ Key: 'secret', Value: SECRET_EXPR }] },
          observedProperties: { Tags: [{ Key: 'secret', Value: SECRET_EXPR }] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Tags: [{ Key: 'secret', Value: 'rotated-away-tag-value' }],
      }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain('rotated-away-tag-value');
    expect(output).not.toContain(SECRET_PLAINTEXT);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    expect(payload[0]!.drifted[0]!.changes[0]!.path).toBe('Tags');
    expect(payload[0]!.drifted[0]!.changes[0]!.awsValue).toBe(SECRET_MASK);
  });

  it('masks a secret that arrives as an object KEY in the readback', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ [SECRET_PLAINTEXT]: 'anything' }),
    });

    const { output } = await runDrift(['TestStack']);

    expect(output).not.toContain(SECRET_PLAINTEXT);
    expect(output).toContain(`Environment.Variables.${SECRET_MASK}`);
  });

  it('makes no SecretsManager call for a stack that references no secret', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Bucket: {
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b' },
          observedProperties: { BucketName: 'b' },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ BucketName: 'b' }),
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('no drift detected');
    expect(mockSecretsManagerSend).not.toHaveBeenCalled();
  });

  it('redacts the resolved plaintext out of the human drift REPORT', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ COPY_OF_SECRET: SECRET_PLAINTEXT }),
    });

    const { output } = await runDrift(['TestStack']);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(output).toContain('drift detected');
    expect(output).toContain('Environment.Variables.COPY_OF_SECRET');
    expect(output).toContain(SECRET_EXPR);
    expect(output).not.toContain(SECRET_PLAINTEXT);
    expect(output).not.toContain('Environment.Variables.SECRET_PASSWORD');
  });

  it('redacts the resolved plaintext out of the --json drift REPORT', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ COPY_OF_SECRET: SECRET_PLAINTEXT }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain(SECRET_PLAINTEXT);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    const change = payload[0]!.drifted[0]!.changes.find(
      (c) => c.path === 'Environment.Variables.COPY_OF_SECRET'
    );
    expect(change?.awsValue).toBe(SECRET_EXPR);
  });

  it('--accept keeps a declared literal containing the secret text and records it (issue #7351)', async () => {
    const literal = `${SECRET_PLAINTEXT}-suffix`;
    const resource = lambdaResource({
      FunctionName: 'fn',
      LogTypes: [literal],
      Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } },
    });
    resource.properties = { ...resource.properties, LogTypes: [literal] };
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: resource }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        ...awsEnv(),
        LogTypes: [literal, 'upgrade', `${SECRET_PLAINTEXT}-edited`],
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    const observed = saved.resources['Consumer']!.observedProperties as { LogTypes: unknown };
    expect(observed.LogTypes).toEqual([literal, 'upgrade', `${SECRET_EXPR}-edited`]);
    expect(JSON.stringify(saved)).not.toContain(`${SECRET_PLAINTEXT}-edited`);
    const warned = warnSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(warned).not.toContain('was NOT recorded');
  });

  it('--accept persists the {{resolve:...}} expression, never the AWS-current plaintext', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ COPY_OF_SECRET: SECRET_PLAINTEXT }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['COPY_OF_SECRET']).toBe(SECRET_EXPR);
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
  });

  it('--accept redacts a secret the OBSERVED baseline never captured', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: lambdaResource({
          FunctionName: 'fn',
          Environment: { Variables: { PLAIN: 'ok' } },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => awsEnv() });

    const { output } = await runDrift(['TestStack', '--accept', '--yes']);

    expect(output).not.toContain(SECRET_PLAINTEXT);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
  });

  it('--accept REFUSES a secret-bearing path whose AWS value it could not identify', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
    expect(JSON.stringify(saved)).not.toContain(SECRET_MASK);
    expect(JSON.stringify(saved)).not.toContain('tampered-in-the-console');
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
    const refusal = warnSpy.mock.calls
      .map((c) => (typeof c[0] === 'string' ? c[0] : ''))
      .find((m) => m.includes('not accepting') && m.includes('SECRET_PASSWORD'));
    expect(refusal).toBeDefined();
    expect(refusal).toMatch(
      /^Revert with: cdkd drift TestStack --stack-region us-east-1 --revert$/m
    );
    expect(refusal).toContain('Push the referenced value back to AWS with the command below');
    expect(refusal).not.toContain(`Run 'cdkd drift --revert' for this stack`);
    expect(refusal).not.toMatch(/'cdkd drift[^']*--revert[^']*'/);
  });

  it('WITHHOLDS the revert command when the target cannot be named safely', async () => {
    // `Test:Stack` passes the command gate; only `isPasteableIdent` refuses it, since a `:` can
    // forge a label.
    const odd = makeState({ Consumer: lambdaResource() });
    odd.state.stackName = 'Test:Stack';
    mockListStacks.mockResolvedValueOnce([{ stackName: 'Test:Stack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(odd);
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
    });

    await runDrift(['--all', '--accept', '--yes']);

    const refusal = warnSpy.mock.calls
      .map((c) => (typeof c[0] === 'string' ? c[0] : ''))
      .find((m) => m.includes('not accepting') && m.includes('SECRET_PASSWORD'));
    expect(refusal, 'the accept refusal did not fire -- the negatives below would be vacuous')
      .toBeDefined();
    expect(refusal).not.toMatch(/^Revert with: /m);
    expect(refusal).not.toContain("cdkd drift '<stack>'");
    expect(refusal).toContain(`Run 'cdkd drift --revert' for this stack`);
  });

  it('--accept still records the NON-secret paths in the same run', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () =>
        awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console', PLAIN: 'edited' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
      .observedProperties as { Environment: { Variables: Record<string, unknown> } };
    expect(observed.Environment.Variables['PLAIN']).toBe('edited');
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
  });

  it('--accept re-redacts a plaintext an OLDER binary already wrote into the baseline', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: lambdaResource({
          FunctionName: 'fn',
          Environment: { Variables: { SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'ok' } },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'edited-in-the-console' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
    expect(observed.Environment.Variables['PLAIN']).toBe('edited-in-the-console');
  });

  it('--accept re-redacts a ROTATED-AWAY plaintext the secrets map cannot name', async () => {
    mockSecretsManagerSend.mockImplementation(async () => ({
      SecretString: JSON.stringify({ password: 'cdkd-rotated-in-pw-999' }),
    }));
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: lambdaResource({
          FunctionName: 'fn',
          Environment: { Variables: { SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'ok' } },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        FunctionName: 'fn',
        Environment: {
          Variables: { SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'edited-in-the-console' },
        },
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
  });

  it('--revert hands provider.update the RESOLVED secret, not the literal expression', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(sent.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_PLAINTEXT);
    expect(JSON.stringify(sent)).not.toContain('{{resolve:');
  });

  it('--revert sends the value where AWS holds the text of the reference', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: SECRET_EXPR }),
      update,
    });
    await runDrift(['TestStack', '--revert', '--yes']);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]![3]).toMatchObject({
      Environment: { Variables: { SECRET_PASSWORD: SECRET_PLAINTEXT } },
    });
  });

  it('--revert tells the provider nothing was removed (issue #1160)', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    const context = update.mock.calls[0]![5] as { removedProperties?: ReadonlySet<string> };
    expect(context.removedProperties).toEqual(new Set());
  });

  it('--revert hands provider.update a WORKING secret masker (issue #1932 item 3)', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    const context = update.mock.calls[0]![5] as {
      desiredFromAwsReadback?: boolean;
      maskSecrets?: (text: string) => string;
      expectedRegion?: string;
    };
    expect(typeof context?.maskSecrets).toBe('function');
    expect(context.maskSecrets!(`AWS rejected "${SECRET_PLAINTEXT}"`)).toBe(
      `AWS rejected "${SECRET_MASK}"`
    );
    expect(context.maskSecrets!('AWS rejected "PLAIN"')).toBe('AWS rejected "PLAIN"');
    expect(context.desiredFromAwsReadback).toBe(true);
    // Presence only: `us-east-1` is also the fallback, so a value assertion would pass against a
    // hardcoded literal.
    expect(context.expectedRegion).toBeDefined();
  });

  it('--revert does not persist the plaintext a provider echoes back in effectiveProperties', async () => {
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      effectiveProperties: {
        FunctionName: 'fn',
        Environment: { Variables: { SECRET_PASSWORD: SECRET_PLAINTEXT } },
      },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['PLAIN']).toBeUndefined();
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
  });

  describe('a PUBLIC ssm mixed leaf on an empty map (issue #2036)', () => {
    const MIXED = `https://${PUBLIC_SSM_EXPR}/health`;
    const RESOLVED = 'https://cdkd-known-ssm-value/health';
    const publicOnlyResource = (): ResourceState => ({
      physicalId: 'fn',
      resourceType: LAMBDA_TYPE,
      properties: { Environment: { Variables: { URL: MIXED, PLAIN: 'ok' } } },
      observedProperties: { Environment: { Variables: { URL: MIXED, PLAIN: 'ok' } } },
    });

    it('--revert records a narrowing with the public value AWS echoed, not the expression', async () => {
      const update = vi.fn().mockResolvedValue({
        physicalId: 'fn',
        effectiveProperties: { Environment: { Variables: { URL: RESOLVED } } },
      });
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ Consumer: publicOnlyResource() }));
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          Environment: { Variables: { URL: RESOLVED, PLAIN: 'edited' } },
        }),
        update,
      });

      await runDrift(['TestStack', '--revert', '--yes']);

      expect(update).toHaveBeenCalledTimes(1);
      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
        .observedProperties as { Environment: { Variables: Record<string, unknown> } };
      expect(observed.Environment.Variables['PLAIN']).toBeUndefined();
      expect(observed.Environment.Variables['URL']).toBe(RESOLVED);
    });

    it('--accept records the public value when AWS holds exactly the proven value', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Consumer: {
            ...publicOnlyResource(),
            observedProperties: {
              Environment: { Variables: { URL: 'https://stale/health', PLAIN: 'ok' } },
            },
          },
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          Environment: { Variables: { URL: RESOLVED, PLAIN: 'ok' } },
        }),
      });

      await runDrift(['TestStack', '--accept', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
        .observedProperties as { Environment: { Variables: Record<string, unknown> } };
      expect(observed.Environment.Variables['URL']).toBe(RESOLVED);
      expect(warnSpy.mock.calls.flat().join('\n')).not.toContain('was NOT recorded');
    });

    it('--accept keeps the EXPRESSION when AWS holds a value the proof does not vouch for', async () => {
      const MOVED = 'https://moved-host/health';
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ Consumer: publicOnlyResource() }));
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          Environment: { Variables: { URL: MOVED, PLAIN: 'ok' } },
        }),
      });

      await runDrift(['TestStack', '--accept', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const saved = mockSaveState.mock.calls[0]![2];
      const observed = saved.resources['Consumer']!.observedProperties as {
        Environment: { Variables: Record<string, unknown> };
      };
      expect(observed.Environment.Variables['URL']).toBe(MIXED);
      expect(JSON.stringify(saved)).not.toContain('moved-host');
    });
  });

  it('--revert records the narrowing against the baseline it RESOLVED, not against properties', async () => {
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      effectiveProperties: {
        Environment: { Variables: { SECRET_PASSWORD: OTHER_PLAINTEXT } },
      },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } } },
          observedProperties: {
            Environment: { Variables: { SECRET_PASSWORD: OTHER_EXPR, PLAIN: 'ok' } },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { SECRET_PASSWORD: OTHER_PLAINTEXT, PLAIN: 'edited' } },
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
      .observedProperties as { Environment: { Variables: Record<string, unknown> } };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(OTHER_EXPR);
    expect(JSON.stringify(mockSaveState.mock.calls[0]![2])).not.toContain(OTHER_PLAINTEXT);
  });

  it('the --revert PLAN masks a secret-carrying key in the PRESERVED-tag list', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Tags: [{ Key: 'a', Value: SECRET_EXPR }] },
          observedProperties: { Tags: [{ Key: 'a', Value: SECRET_EXPR }] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Tags: [
          { Key: 'a', Value: 'drifted' },
          { Key: `aws:${SECRET_PLAINTEXT}`, Value: 'service-authored' },
        ],
      }),
      update: vi.fn().mockResolvedValue({ physicalId: 'fn' }),
    });

    const { output } = await runDrift(['TestStack', '--revert', '--dry-run']);

    expect(output).not.toContain(SECRET_PLAINTEXT);
    expect(output).toContain('reverting this tag list KEEPS');
    expect(output).toContain('ECS needs AmazonECSManaged');
    expect(output).not.toContain('withheld');
  });

  it('masks the AWS error text a failed revert reports', async () => {
    const update = vi
      .fn()
      .mockRejectedValue(
        new Error(`ValidationException: invalid value '${SECRET_PLAINTEXT}' for SECRET_PASSWORD`)
      );
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'edited' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    const reported = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(reported).toContain('AWS update failed');
    expect(reported).not.toContain(SECRET_PLAINTEXT);
    expect(reported).toContain(SECRET_MASK);
  });

  it('--accept refuses a key it cannot NAME, and does not insert a `***` key', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: lambdaResource({
          FunctionName: 'fn',
          Environment: { Variables: { [SECRET_PLAINTEXT]: 'was-here', PLAIN: 'ok' } },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => awsEnv() });

    const { output } = await runDrift(['TestStack', '--accept', '--yes']);

    expect(output).not.toContain(SECRET_PLAINTEXT);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(Object.keys(observed.Environment.Variables)).not.toContain(SECRET_MASK);
    // Accepted limitation: the refused plaintext KEY stays in state, because the alternative is
    // inventing a `***` key.
    expect(Object.keys(observed.Environment.Variables)).toContain(SECRET_PLAINTEXT);
    expect(
      warnSpy.mock.calls.some(
        (c) => typeof c[0] === 'string' && c[0].includes('cannot name the key')
      )
    ).toBe(true);
  });

  it('the --accept SUMMARY says 0 accepted when every drifted change was refused', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(info).toContain('0 resource(s) accepted');
    expect(info).not.toContain('accepted drift on');
  });

  it('POSITIVE CONTROL: the --accept summary still counts a resource that DID accept something', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'edited' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(info).toContain('accepted drift on 1 resource(s)');
    expect(info).not.toContain('0 resource(s) accepted');
  });

  it('the --accept summary COUNTS, rather than reporting one-or-none', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({ Consumer: lambdaResource(), Second: lambdaResource() })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'edited' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(info).toContain('accepted drift on 2 resource(s)');
  });

  it('...and EXCLUDES a resource whose every change was refused, rather than counting rows', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Accepts: lambdaResource(),
        Refuses: lambdaResource({
          FunctionName: 'fn',
          Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'edited' } },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () =>
        awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console', PLAIN: 'edited' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(info).toContain('accepted drift on 1 resource(s)');
    expect(info).not.toContain('accepted drift on 2 resource(s)');
  });

  it('the --accept PLAN header does not promise an update when every line is SKIPPED', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
    });

    const { output } = await runDrift(['TestStack', '--accept', '--dry-run']);

    expect(output).toContain('no accepted values will be written to cdkd state for TestStack');
    expect(output).not.toContain('Plan (--accept): update cdkd state for TestStack');
    expect(output).toContain('the run still writes the positioned re-redaction');
    expect(output).not.toContain('NOTHING will be written');
    expect(output).toContain('Environment.Variables.SECRET_PASSWORD: SKIPPED');
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it('the --accept PLAN and the real run say the SAME thing about the write (issue #1958 review)', async () => {
    const provider = {
      readCurrentState: async (): Promise<Record<string, unknown>> =>
        awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
    };

    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue(provider);
    const { output: planned } = await runDrift(['TestStack', '--accept', '--dry-run']);

    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue(provider);
    await runDrift(['TestStack', '--accept', '--yes']);
    const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    expect(info).toContain('positioned re-redaction');
    expect(planned).toContain('positioned re-redaction');
    expect(planned).not.toContain('NOTHING will be written');
    expect(info).toContain('0 resource(s) accepted');
  });

  it('POSITIVE CONTROL: the --accept PLAN header still promises the update when a line will be written', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'edited' }),
    });

    const { output } = await runDrift(['TestStack', '--accept', '--dry-run']);

    expect(output).toContain('Plan (--accept): update cdkd state for TestStack');
    expect(output).not.toContain('no accepted values will be written');
  });

  it('--accept --dry-run prints the SAME refusal the real run will make', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
    });

    const { output } = await runDrift(['TestStack', '--accept', '--dry-run']);

    expect(output).toContain('Environment.Variables.SECRET_PASSWORD: SKIPPED');
    expect(output).not.toContain('tampered-in-the-console');
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it('the --revert PLAN masks an AWS-authored key that carries a secret', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          // No `observedProperties`: that puts `--revert` on the template baseline, so the
          // unbaselined-key block prints.
          properties: { Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR } } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { SECRET_PASSWORD: 'tampered', [SECRET_PLAINTEXT]: 'v' } },
      }),
      update: vi.fn().mockResolvedValue({ physicalId: 'fn' }),
    });

    const { output } = await runDrift(['TestStack', '--revert', '--dry-run']);

    expect(output).not.toContain(SECRET_PLAINTEXT);
    expect(output).toContain('has no observed-capture baseline');
    // Path-shaped on purpose: the drift line already prints a bare mask, so
    // `toContain(SECRET_MASK)` pins nothing.
    expect(output).toContain(`Environment.Variables.${SECRET_MASK}`);
  });

  it('--accept does not descend arrays positionally when redacting the persisted bag', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: {
            Tags: [{ Value: SECRET_EXPR }, { Value: OTHER_EXPR }],
            Timeout: 3,
          },
          // Plaintext in the OPPOSITE order, so pairing by index would swap the references.
          observedProperties: {
            Tags: [{ Value: OTHER_PLAINTEXT }, { Value: SECRET_PLAINTEXT }],
            Timeout: 3,
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Tags: [{ Value: OTHER_PLAINTEXT }, { Value: SECRET_PLAINTEXT }],
        Timeout: 10,
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    const observed = saved.resources['Consumer']!.observedProperties as {
      Tags: Array<{ Value: string }>;
      Timeout: number;
    };
    expect(observed.Tags[0]!.Value).toBe(OTHER_EXPR);
    expect(observed.Tags[1]!.Value).toBe(SECRET_EXPR);
    expect(observed.Timeout).toBe(10);
  });

  it('--revert positions the narrowing on a value the secrets map cannot name', async () => {
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      effectiveProperties: {
        Environment: { Variables: { SECRET_PASSWORD: 'stale-echo-not-in-the-map' } },
      },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'edited' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
    expect(JSON.stringify(mockSaveState.mock.calls[0]![2])).not.toContain(
      'stale-echo-not-in-the-map'
    );
  });

  it('--revert does not descend arrays positionally when redacting the narrowing', async () => {
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      // Reordered relative to the baseline on purpose, as an AWS readback may be.
      effectiveProperties: {
        Tags: [{ Value: OTHER_PLAINTEXT }, { Value: SECRET_PLAINTEXT }],
      },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Tags: [{ Value: SECRET_EXPR }, { Value: OTHER_EXPR }] },
          observedProperties: { Tags: [{ Value: SECRET_EXPR }, { Value: OTHER_EXPR }] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Tags: [{ Value: 'drifted-a' }, { Value: 'drifted-b' }] }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
      .observedProperties as { Tags: Array<{ Value: string }> };
    expect(observed.Tags[0]!.Value).toBe(OTHER_EXPR);
    expect(observed.Tags[1]!.Value).toBe(SECRET_EXPR);
  });

  it('masks the AWS error text of an update-not-supported revert', async () => {
    const err = new ResourceUpdateNotSupportedError(
      LAMBDA_TYPE,
      'Consumer',
      `the current value '${SECRET_PLAINTEXT}' is immutable`
    );
    const update = vi.fn().mockRejectedValue(err);
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'edited' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('could not revert');
    expect(warned).not.toContain(SECRET_PLAINTEXT);
    const debugged = debugSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(debugged).toContain('is immutable');
    expect(debugged).not.toContain(SECRET_PLAINTEXT);
    expect(debugged).toContain(SECRET_MASK);
  });

  it('does not mark a PUBLIC reference secret-bearing on a sub-threshold substring match', async () => {
    mockSecretsManagerSend.mockImplementation(async () => ({
      SecretString: JSON.stringify({ password: 'ok' }),
    }));
    mockSsmSend.mockImplementation(async () => ({
      Parameter: { Value: 'looks ok here', Type: 'String' },
    }));
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          // TINY first: the secret must be in the map before the public reference resolves.
          properties: {
            Environment: { Variables: { TINY: SECRET_EXPR, PUB: PUBLIC_SSM_EXPR } },
          },
          observedProperties: {
            Environment: { Variables: { TINY: SECRET_EXPR, PUB: PUBLIC_SSM_EXPR } },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { TINY: 'ok', PUB: 'looks ok here EDITED' } },
      }),
    });

    const { output } = await runDrift(['TestStack']);

    expect(output).toContain('looks ok here EDITED');
    expect(output).not.toContain(SECRET_MASK);
  });

  it('--accept saves the texts beside a PUBLIC reference that was removed', async () => {
    mockSsmSend.mockImplementation(async () => ({ Parameter: { Value: 'looks ok here', Type: 'String', Version: 1 } }));
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    const bag = { Environment: { Variables: { PUB: PUBLIC_SSM_EXPR, PLAIN: 'as-is' } } };
    mockGetState.mockResolvedValueOnce(
      makeState({ Consumer: { physicalId: 'fn', resourceType: LAMBDA_TYPE, properties: bag, observedProperties: bag } })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Environment: { Variables: { PLAIN: 'as-is', NEW: 'looks ok here EDITED' } } }),
    });
    await runDrift(['TestStack', '--accept', '--yes']);
    const saved = mockSaveState.mock.calls.at(-1)![2] as StackState;
    expect(JSON.stringify(saved.resources['Consumer']!.observedProperties)).toContain('looks ok here EDITED');
  });

  it('--revert completes its secrets map from `properties`, not only from the baseline', async () => {
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      effectiveProperties: {
        Environment: { Variables: { PLAIN: 'ok', SECRET_PASSWORD: SECRET_PLAINTEXT } },
      },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: {
            Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } },
          },
          observedProperties: { Environment: { Variables: { PLAIN: 'ok' } } },
          },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Environment: { Variables: { PLAIN: 'edited' } } }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
  });

  it('does not report — or ERASE — a write-only credential AWS never returns', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Db: {
          physicalId: 'db-1',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { DBInstanceClass: 'db.t3.micro', MasterUserPassword: SECRET_EXPR },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ DBInstanceClass: 'db.t3.micro' }),
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('no drift detected');
    expect(output).not.toContain('MasterUserPassword');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('reports the same write-only credential as CLEAN in --json', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Db: {
          physicalId: 'db-1',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { DBInstanceClass: 'db.t3.micro', MasterUserPassword: SECRET_EXPR },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ DBInstanceClass: 'db.t3.micro' }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as Array<{
      drifted: unknown[];
      clean: Array<{ logicalId: string }>;
    }>;
    expect(payload[0]!.drifted).toEqual([]);
    expect(payload[0]!.clean.map((c) => c.logicalId)).toContain('Db');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  describe('a READABLE secret-reference leaf removed out of band (issue #9174)', () => {
    const awsWithoutSecret = (): Record<string, unknown> => ({
      FunctionName: 'fn',
      Environment: { Variables: { PLAIN: 'ok' } },
    });

    for (const [label, resource] of [
      ['observed baseline', (): ResourceState => lambdaResource()],
      [
        'properties baseline',
        (): ResourceState => {
          const { observedProperties: _observed, ...rest } = lambdaResource();
          return rest;
        },
      ],
    ] as const) {
      it(`reports it as drift against the ${label}, showing only the expression`, async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(makeState({ Consumer: resource() }));
        mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => awsWithoutSecret() });

        const { output } = await runDrift(['TestStack', '--json']);

        expect(exitSpy).toHaveBeenCalledWith(1);
        const payload = JSON.parse(output) as Array<{
          drifted: Array<{
            logicalId: string;
            changes: Array<{ path: string; stateValue: unknown; awsValue?: unknown }>;
          }>;
        }>;
        const changes = payload[0]!.drifted.find((d) => d.logicalId === 'Consumer')!.changes;
        const change = changes.find((c) => c.path === 'Environment.Variables.SECRET_PASSWORD');
        expect(change?.stateValue).toBe(SECRET_EXPR);
        expect(change?.awsValue).toBeUndefined();
        expect(output).not.toContain(SECRET_PLAINTEXT);
      });
    }

    it('--accept refuses it rather than erase the reference from state', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
      mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => awsWithoutSecret() });

      await runDrift(['TestStack', '--accept', '--yes']);

      for (const [, , saved] of mockSaveState.mock.calls) {
        const variables = (
          saved.resources['Consumer']!.observedProperties as {
            Environment: { Variables: Record<string, unknown> };
          }
        ).Environment.Variables;
        expect(variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
      }
      const refusal = warnSpy.mock.calls
        .map((c) => (typeof c[0] === 'string' ? c[0] : ''))
        .find((m) => m.includes('not accepting') && m.includes('SECRET_PASSWORD'));
      expect(refusal).toContain('AWS no longer reports it');
    });

    it('--revert sends the RESOLVED value back', async () => {
      const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => awsWithoutSecret(),
        update,
      });

      await runDrift(['TestStack', '--revert', '--yes']);

      expect(update).toHaveBeenCalledTimes(1);
      const sent = update.mock.calls[0]![3] as {
        Environment: { Variables: Record<string, unknown> };
      };
      expect(sent.Environment.Variables).toEqual({
        SECRET_PASSWORD: SECRET_PLAINTEXT,
        PLAIN: 'ok',
      });
    });
  });

  it('REPORTS a whole subtree vanishing from AWS, rather than dropping it as unreadable', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ FunctionName: 'fn' }),
    });

    const { output } = await runDrift(['TestStack']);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(output).toContain('Environment');
    expect(output).not.toContain(SECRET_PLAINTEXT);
  });

  it('--accept REFUSES a vanished subtree rather than deleting the reference with it', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ FunctionName: 'fn' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
      .observedProperties as { Environment: { Variables: Record<string, unknown> } };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
    expect(
      warnSpy.mock.calls.some(
        (c) => typeof c[0] === 'string' && c[0].includes('accepting an absence DELETES')
      )
    ).toBe(true);
  });

  it('--accept does not erase a write-only credential reference from state', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Db: {
          physicalId: 'db-1',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { DBInstanceClass: 'db.t3.micro', MasterUserPassword: SECRET_EXPR },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ DBInstanceClass: 'db.t3.small' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    const observed = saved.resources['Db']!.observedProperties!;
    expect(observed).toEqual({ DBInstanceClass: 'db.t3.small' });
    expect(saved.resources['Db']!.properties).toEqual({
      DBInstanceClass: 'db.t3.micro',
      MasterUserPassword: SECRET_EXPR,
    });
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
  });

  it('--revert masks a resolved ssm-secure value out of an ARRAY-nested narrowing delta (issue #2482)', async () => {
    const update = vi.fn().mockResolvedValue({
      physicalId: 'td',
      effectiveProperties: {
        // Must differ from what was sent (`Name` dropped): only CHANGED keys reach the narrowing
        // delta.
        ContainerDefinitions: [{ Environment: [{ Name: 'DB', Value: SECURE_PLAINTEXT }] }],
        Cpu: '512',
      },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: {
            ContainerDefinitions: [
              { Name: 'app', Environment: [{ Name: 'DB', Value: SSM_SECURE_EXPR }] },
            ],
            Cpu: '256',
          },
          observedProperties: {
            ContainerDefinitions: [
              { Name: 'app', Environment: [{ Name: 'DB', Value: SSM_SECURE_EXPR }] },
            ],
            Cpu: '256',
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        ContainerDefinitions: [
          { Name: 'app', Environment: [{ Name: 'DB', Value: SECURE_PLAINTEXT }] },
        ],
        Cpu: '1024',
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as {
      ContainerDefinitions: Array<{ Environment: Array<{ Value: string }> }>;
    };
    expect(sent.ContainerDefinitions[0]!.Environment[0]!.Value).toBe(SECURE_PLAINTEXT);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockSaveState.mock.calls[0]![2])).not.toContain(SECURE_PLAINTEXT);
  });

  it('--revert does not register a MIXED leaf, whose send string carries resolved plaintext', async () => {
    const mixed = UNSUPPORTED_EXPR + ':' + SECRET_EXPR;
    const liveDsn = LIVE_AT_UNSUPPORTED + ':' + SECRET_PLAINTEXT;
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      effectiveProperties: { Env: { DSN: liveDsn, LEVEL: 'x' } },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: { DSN: mixed, LEVEL: 'info' } },
          observedProperties: { Env: { DSN: mixed, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { DSN: liveDsn, LEVEL: 'debug' } }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = JSON.stringify(mockSaveState.mock.calls[0]![2]);
    expect(saved).not.toContain(SECRET_PLAINTEXT);
    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    expect(sent.Env['DSN']).toBe(liveDsn);
  });

  it('--revert resolves the ssm-secure half of a MIXED leaf into the payload and masks it in the logs (issue #2482)', async () => {
    const update = vi
      .fn()
      .mockRejectedValue(new Error('ValidationException: rejected the DSN value'));
    const mixed2 = SSM_SECURE_EXPR + ':' + SECRET_EXPR;
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: { DSN: mixed2, LEVEL: 'info' } },
          observedProperties: { Env: { DSN: mixed2, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Env: { DSN: ROTATED_SECURE_PLAINTEXT + ':' + SECRET_PLAINTEXT, LEVEL: 'debug' },
      }),
      update,
    });

    const { output } = await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    expect(sent.Env['DSN']).toBe(SECURE_PLAINTEXT + ':' + SECRET_PLAINTEXT);
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).not.toContain('cannot resolve');
    const reported = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    for (const text of [output, warned, reported]) {
      expect(text).not.toContain(SECURE_PLAINTEXT);
      expect(text).not.toContain(SECRET_PLAINTEXT);
      expect(text).not.toContain(ROTATED_SECURE_PLAINTEXT);
    }
  });

  it('--revert does not make a NEEDLE out of a short live value', async () => {
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      effectiveProperties: { Env: { DB: 'ok', LEVEL: 'ok' } },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: { DB: UNSUPPORTED_EXPR, LEVEL: 'info' } },
          observedProperties: { Env: { DB: UNSUPPORTED_EXPR, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { DB: 'ok', LEVEL: 'debug' } }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
      .observedProperties as { Env: Record<string, unknown> };
    expect(observed.Env['LEVEL']).toBe('ok');
  });

  it('--revert does not register a live value for a look-alike spelling', async () => {
    const ODD = '{{resolve:notaservice:/x}}';
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      effectiveProperties: { Env: { DB: 'ordinary-live-value', LEVEL: 'ordinary-live-value' } },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: { DB: ODD, LEVEL: 'info' } },
          observedProperties: { Env: { DB: ODD, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Env: { DB: 'ordinary-live-value', LEVEL: 'debug' },
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
      .observedProperties as { Env: Record<string, unknown> };
    expect(observed.Env['LEVEL']).toBe('ordinary-live-value');
  });

  it('--revert masks a resolved ssm-secure value out of the AWS error text (issue #2482)', async () => {
    const update = vi
      .fn()
      .mockRejectedValue(new Error(`ValidationException: bad value '${SECURE_PLAINTEXT}'`));
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Env: { DB: SSM_SECURE_EXPR, LEVEL: 'info' } },
          observedProperties: { Env: { DB: SSM_SECURE_EXPR, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { DB: SECURE_PLAINTEXT, LEVEL: 'debug' } }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    const reported = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(reported).toContain('AWS update failed');
    expect(reported).not.toContain(SECURE_PLAINTEXT);
    expect(reported).toContain(SECRET_MASK);
  });

  it('does not treat an arbitrary unsupported spelling as a secret', async () => {
    const ODD = '{{resolve:notaservice:/x}}';
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Tags: [{ Key: 'k', Value: ODD }] },
          observedProperties: { Tags: [{ Key: 'k', Value: ODD }] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Tags: [{ Key: 'k', Value: 'plain-edit' }] }),
    });

    const { output } = await runDrift(['TestStack']);

    expect(output).toContain('plain-edit');
    expect(output).not.toContain(SECRET_MASK);
  });

  it('withholds the revert plan key lists when ONE reference of several was unresolvable', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: {
            Secret: SECRET_EXPR,
            Secure: UNSUPPORTED_EXPR,
            Tags: [{ Key: 'a', Value: 'x' }],
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Secret: SECRET_PLAINTEXT,
        Secure: LIVE_AT_UNSUPPORTED,
        Tags: [
          { Key: 'a', Value: 'drifted' },
          { Key: 'aws:cloudformation:managed', Value: 'service' },
          { Key: 'extra', Value: 'authored-by-aws' },
        ],
      }),
      update: vi.fn().mockResolvedValue({ physicalId: 'fn' }),
    });

    const { output } = await runDrift(['TestStack', '--revert', '--dry-run']);

    // Both withhold notes say `withheld`, so the tag-list note also needs its own unique anchor.
    expect(output).toContain('AWS-authored tag(s) will be preserved');
    expect(output).toContain('withheld');
    expect(output).not.toContain('reverting this tag list KEEPS');
    expect(output).toContain('will be left untouched');
    expect(output).not.toContain('has no observed-capture baseline');
  });

  it('resolves a CFn-migrated ssm-secure record and compares it CLEAN when AWS holds the same value (issue #2482)', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Secrets: [{ Name: 'DB', ValueFrom: SSM_SECURE_EXPR }] },
          observedProperties: { Secrets: [{ Name: 'DB', ValueFrom: SSM_SECURE_EXPR }] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Secrets: [{ Name: 'DB', ValueFrom: SECURE_PLAINTEXT }] }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(mockSsmSend).toHaveBeenCalled();
    expect(mockSsmSend.mock.calls[0]![0]).toMatchObject({
      input: { Name: '/cdkd/test/secure', WithDecryption: true },
    });
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).not.toContain('cannot resolve');
    expect(warned).not.toContain('Unsupported dynamic reference');
    expect(output).not.toContain(SECURE_PLAINTEXT);
    const payload = JSON.parse(output) as Array<{
      drifted: unknown[];
      clean: Array<{ logicalId: string }>;
      notCompared: unknown[];
    }>;
    expect(payload[0]!.drifted).toEqual([]);
    expect(payload[0]!.notCompared).toEqual([]);
    expect(payload[0]!.clean.map((c) => c.logicalId)).toEqual(['Task']);
  });

  it('REFUSES an ssm-secure reference to a String parameter: the resource is `refused`, exit 2 (issue #2482)', async () => {
    const PUBLIC_UNDER_SECURE = '{{resolve:ssm-secure:/cdkd/test/public}}';
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: { DB: PUBLIC_UNDER_SECURE, LEVEL: 'info' } },
          observedProperties: { Env: { DB: PUBLIC_UNDER_SECURE, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { DB: PUBLIC_SSM_VALUE, LEVEL: 'info' } }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as Array<{
      drifted: unknown[];
      notCompared: Array<{ logicalId: string; cause: string }>;
    }>;
    expect(payload[0]!.drifted).toEqual([]);
    expect(payload[0]!.notCompared).toEqual([
      expect.objectContaining({ logicalId: 'Consumer', cause: 'refused' }),
    ]);
    expect(exitSpy).toHaveBeenCalledWith(2);
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('refused to resolve a dynamic reference');
    expect(warned).not.toContain('could not resolve the dynamic reference');
    expect(warned).toContain('ssm-secure spelling is defined for SecureString parameters only');
    expect(warned).not.toContain(PUBLIC_SSM_VALUE);
  });

  it('reports a persisted `{{resolve:<plaintext>}}` as an unresolved token, masked, even when the pass already recorded that plaintext (issue #2743)', async () => {
    const leaked = `{{resolve:${SECRET_PLAINTEXT}}}`;
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: { DB: SECRET_EXPR, LEAK: leaked } },
          observedProperties: { Env: { DB: SECRET_EXPR, LEAK: leaked } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { DB: SECRET_PLAINTEXT, LEAK: leaked } }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as Array<{
      drifted: unknown[];
      notCompared: Array<{ logicalId: string; cause: string }>;
    }>;
    expect(payload[0]!.drifted).toEqual([]);
    expect(payload[0]!.notCompared).toEqual([
      expect.objectContaining({ logicalId: 'Consumer', cause: 'unresolvedToken' }),
    ]);
    const said = [warnSpy, errorSpy]
      .flatMap((spy) => spy.mock.calls.map((c) => String(c[0])))
      .concat(output)
      .join('\n');
    expect(said).not.toContain('Refusing to resolve');
    expect(said).toContain('cdkd cannot resolve {{resolve:***}}');
    expect(said).not.toContain(SECRET_PLAINTEXT);
  });

  it('a record scrubbed BEFORE the corrected template is deployed is not compared at that leaf, and the live plaintext is never displayed (issue #2743)', async () => {
    const healed = `{{resolve:${SECRET_EXPR}}}`;
    const live = `{{resolve:${SECRET_PLAINTEXT}}}`;
    for (const shape of ['whole', 'embedded'] as const) {
      const st = shape === 'whole' ? healed : `x-${healed}-y`;
      const aws = shape === 'whole' ? live : `x-${live}-y`;
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Consumer: {
            physicalId: 'fn',
            resourceType: LAMBDA_TYPE,
            properties: { Env: { LEAK: st, LEVEL: 'info' } },
            observedProperties: { Env: { LEAK: st, LEVEL: 'info' } },
          },
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ Env: { LEAK: aws, LEVEL: 'info' } }),
      });
      const { output } = await runDrift(['TestStack', '--json']);
      const payload = JSON.parse(output) as Array<{
        drifted: unknown[];
        notCompared: Array<{ cause: string }>;
      }>;
      expect(payload[0]!.drifted, shape).toEqual([]);
      expect(payload[0]!.notCompared.map((n) => n.cause), shape).toEqual(['unresolvedToken']);
      expect(output, shape).not.toContain(SECRET_PLAINTEXT);
    }
    const said = [warnSpy, errorSpy].flatMap((spy) => spy.mock.calls.map((c) => String(c[0])));
    expect(said.join('\n')).not.toContain(SECRET_PLAINTEXT);
  });

  it('MASKS a rotated value at an ssm-secure position (issue #2482)', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Secrets: [{ Name: 'DB', ValueFrom: SSM_SECURE_EXPR }] },
          observedProperties: { Secrets: [{ Name: 'DB', ValueFrom: SSM_SECURE_EXPR }] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Secrets: [{ Name: 'DB', ValueFrom: ROTATED_SECURE_PLAINTEXT }],
      }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain(SECURE_PLAINTEXT);
    expect(output).not.toContain(ROTATED_SECURE_PLAINTEXT);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    expect(payload[0]!.drifted[0]!.changes[0]!.path).toBe('Secrets');
    expect(payload[0]!.drifted[0]!.changes[0]!.awsValue).toBe(SECRET_MASK);
  });

  it('--revert leaves the LIVE value alone at a look-alike token', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'td' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: {
            Env: { DB: UNSUPPORTED_EXPR, LEVEL: 'info' },
          },
          observedProperties: {
            Env: { DB: UNSUPPORTED_EXPR, LEVEL: 'info' },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { DB: LIVE_AT_UNSUPPORTED, LEVEL: 'debug' } }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    expect(sent.Env['DB']).toBe(LIVE_AT_UNSUPPORTED);
    expect(sent.Env['LEVEL']).toBe('info');
  });

  it('--revert writes the RESOLVED ssm-secure value over an out-of-band edit and persists the expression (issue #2482)', async () => {
    const update = vi.fn().mockResolvedValue({
      physicalId: 'td',
      effectiveProperties: { Env: { DB: SECURE_PLAINTEXT, LEVEL: 'info', REGION: 'us' } },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Env: { DB: SSM_SECURE_EXPR, LEVEL: 'info' } },
          observedProperties: { Env: { DB: SSM_SECURE_EXPR, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Env: { DB: ROTATED_SECURE_PLAINTEXT, LEVEL: 'debug' },
      }),
      update,
    });

    const { output } = await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    expect(sent.Env['DB']).toBe(SECURE_PLAINTEXT);
    expect(sent.Env['LEVEL']).toBe('info');
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = JSON.stringify(mockSaveState.mock.calls[0]![2]);
    expect(saved).toContain(SSM_SECURE_EXPR);
    expect(saved).not.toContain(SECURE_PLAINTEXT);
    expect(output).not.toContain(SECURE_PLAINTEXT);
    expect(output).not.toContain(ROTATED_SECURE_PLAINTEXT);
  });

  it('--revert keeps the LIVE value of a look-alike token EMBEDDED in a longer string (issue #2102)', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'td' });
    const stateUrl = `jdbc:mysql://db/app?password=${UNSUPPORTED_EXPR}`;
    const liveUrl = `jdbc:mysql://db/app?password=${LIVE_AT_UNSUPPORTED}`;
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Env: { DB: stateUrl, LEVEL: 'info' } },
          observedProperties: { Env: { DB: stateUrl, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { DB: liveUrl, LEVEL: 'debug' } }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    expect(sent.Env['DB']).toBe(liveUrl);
    expect(sent.Env['LEVEL']).toBe('info');
  });

  it('--revert keeps a MIXED leaf live when its resolved half matches, and persists no plaintext from the echo (issue #2102)', async () => {
    const stateDb = `${UNSUPPORTED_EXPR}:${SECRET_EXPR}`;
    const liveDb = `${LIVE_AT_UNSUPPORTED}:${SECRET_PLAINTEXT}`;
    const update = vi.fn().mockResolvedValue({
      physicalId: 'td',
      effectiveProperties: { Env: { DB: liveDb, LEVEL: 'info', REGION: 'us' } },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Env: { DB: stateDb, LEVEL: 'info' } },
          observedProperties: { Env: { DB: stateDb, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { DB: liveDb, LEVEL: 'debug' } }),
      update,
    });

    const { output } = await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    expect(sent.Env['DB']).toBe(liveDb);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = JSON.stringify(mockSaveState.mock.calls[0]![2]);
    expect(saved).toContain('REGION');
    expect(saved).not.toContain(SECRET_PLAINTEXT);
    expect(output).not.toContain(SECRET_PLAINTEXT);
    const said = [warnSpy, errorSpy, infoSpy, debugSpy]
      .flatMap((spy) => spy.mock.calls.map((c) => String(c[0])))
      .join('\n');
    expect(said).not.toContain(SECRET_PLAINTEXT);
  });

  it('--revert never moves a ROTATED secret beside a look-alike token into the payload (issue #2102)', async () => {
    const ROTATED_AWAY = 'cdkd-rotated-away-pw-2102';
    const stateDb = `${UNSUPPORTED_EXPR}:${SECRET_EXPR}`;
    const update = vi.fn().mockResolvedValue({ physicalId: 'td' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Env: { DB: stateDb, LEVEL: 'info' } },
          observedProperties: { Env: { DB: stateDb, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Env: { DB: `${LIVE_AT_UNSUPPORTED}:${ROTATED_AWAY}`, LEVEL: 'debug' },
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    expect(sent.Env['DB']).toBe(`${UNSUPPORTED_EXPR}:${SECRET_PLAINTEXT}`);
    expect(JSON.stringify(sent)).not.toContain(ROTATED_AWAY);
  });

  it('--revert copies nothing when a survivor span overlaps a resolved secret spelling the same token (issue #2102)', async () => {
    mockSecretsManagerSend.mockImplementation(async () => ({
      SecretString: JSON.stringify({ password: `x${UNSUPPORTED_EXPR}y` }),
    }));
    const stateDb = `${SECRET_EXPR}-${UNSUPPORTED_EXPR}`;
    const update = vi.fn().mockResolvedValue({ physicalId: 'td' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Env: { DB: stateDb, LEVEL: 'info' } },
          observedProperties: { Env: { DB: stateDb, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Env: { DB: 'xINSIDE-THE-SECRETy-live', LEVEL: 'debug' },
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    expect(sent.Env['DB']).toBe(`x${UNSUPPORTED_EXPR}y-${UNSUPPORTED_EXPR}`);
    expect(JSON.stringify(sent)).not.toContain('INSIDE-THE-SECRET');
  });

  it('masks a needle the failed-resolution clear discarded in the readFailed warning (issue #2102)', async () => {
    mockSecretsManagerSend.mockImplementation(async (command: { input?: { SecretId?: string } }) => {
      if (command?.input?.SecretId === 'cdkd-missing-secret') {
        throw new Error('ResourceNotFoundException: Secrets Manager cannot find the secret');
      }
      return { SecretString: JSON.stringify({ password: SECRET_PLAINTEXT }) };
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: {
            Env: {
              A: SECRET_EXPR,
              B: '{{resolve:secretsmanager:cdkd-missing-secret:SecretString:password::}}',
            },
          },
          observedProperties: {
            Env: {
              A: SECRET_EXPR,
              B: '{{resolve:secretsmanager:cdkd-missing-secret:SecretString:password::}}',
            },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { A: SECRET_PLAINTEXT, B: 'x' } }),
      canonicalizeDriftPair: async () => {
        throw new Error(`comparison failed near ${SECRET_PLAINTEXT}`);
      },
    });

    const { output } = await runDrift(['TestStack', '--json']);

    const said = [warnSpy, errorSpy, infoSpy, debugSpy]
      .flatMap((spy) => spy.mock.calls.map((c) => String(c[0])))
      .join('\n');
    expect(mockSecretsManagerSend).toHaveBeenCalledTimes(2);
    expect(said).toContain('could not resolve the dynamic reference');
    expect(said).toContain('could not be compared');
    expect(said).toContain('comparison failed near');
    expect(said).not.toContain(SECRET_PLAINTEXT);
    expect(output).not.toContain(SECRET_PLAINTEXT);
  });

  it('masks a drifted KEY carrying a needle the failed-resolution clear discarded (issue #2102)', async () => {
    mockSecretsManagerSend.mockImplementation(async (command: { input?: { SecretId?: string } }) => {
      if (command?.input?.SecretId === 'cdkd-missing-secret') {
        throw new Error('ResourceNotFoundException: Secrets Manager cannot find the secret');
      }
      return { SecretString: JSON.stringify({ password: SECRET_PLAINTEXT }) };
    });
    const env = {
      A: SECRET_EXPR,
      B: '{{resolve:secretsmanager:cdkd-missing-secret:SecretString:password::}}',
      [SECRET_PLAINTEXT]: 'v1',
    };
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: env },
          observedProperties: { Env: env },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Env: { A: SECRET_PLAINTEXT, B: 'x', [SECRET_PLAINTEXT]: 'v2' },
      }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(mockSecretsManagerSend).toHaveBeenCalledTimes(2);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    expect(payload[0]!.drifted[0]!.changes.map((c) => c.path)).toEqual([`Env.${SECRET_MASK}`]);
    expect(output).not.toContain(SECRET_PLAINTEXT);
    const said = [warnSpy, errorSpy, infoSpy, debugSpy]
      .flatMap((spy) => spy.mock.calls.map((c) => String(c[0])))
      .join('\n');
    expect(said).not.toContain(SECRET_PLAINTEXT);

    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: env },
          observedProperties: { Env: env },
        },
      })
    );
    const accepted = await runDrift(['TestStack', '--accept', '--yes']);
    expect(accepted.error).toBeUndefined();
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    for (const call of mockSaveState.mock.calls) {
      const saved = JSON.stringify(call[2]);
      expect(saved).not.toContain('v2');
      expect(saved).not.toContain(SECRET_MASK);
    }
  });

  it('--revert still sends the literal where AWS has nothing at that position', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: { DB: UNSUPPORTED_EXPR, LEVEL: 'info' } },
          observedProperties: { Env: { DB: UNSUPPORTED_EXPR, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { LEVEL: 'debug' } }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    expect(sent.Env['DB']).toBe(UNSUPPORTED_EXPR);
  });

  it('does not report a `{{resolve:...}}`-shaped substring of a resolved SECRET as unresolved', async () => {
    const SHAPED = '{{resolve:ssm-secure:/not/a/real/reference}}';
    mockSecretsManagerSend.mockImplementation(async () => ({
      SecretString: JSON.stringify({ password: SHAPED }),
    }));
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: SHAPED, PLAIN: 'edited' }),
    });

    await runDrift(['TestStack']);

    // The negative assertions below are vacuous unless the resolve ran and succeeded; keep both
    // checks.
    expect(mockSecretsManagerSend).toHaveBeenCalledTimes(1);
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).not.toContain('cannot resolve');
    expect(warned).not.toContain('could not resolve');
    expect(warned).not.toContain(SHAPED);
  });

  it('reports a token containing `{`, which the RESOLVER matches', async () => {
    const BRACED = '{{resolve:notaservice:/a{b}}';
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Secrets: [{ Name: 'DB', ValueFrom: BRACED }] },
          observedProperties: { Secrets: [{ Name: 'DB', ValueFrom: BRACED }] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Secrets: [{ Name: 'DB', ValueFrom: LIVE_AT_UNSUPPORTED }],
      }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ awsValue: unknown }>; referencesUnresolved: boolean }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    expect(payload[0]!.drifted[0]!.referencesUnresolved).toBe(true);
    expect(payload[0]!.drifted[0]!.changes[0]!.awsValue).toEqual([
      { Name: 'DB', ValueFrom: LIVE_AT_UNSUPPORTED },
    ]);
    expect(
      warnSpy.mock.calls.some((c) => typeof c[0] === 'string' && c[0].includes(BRACED))
    ).toBe(true);
  });

  it('marks a secret-bearing path from the BASELINE resolve alone', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR } } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { SECRET_PASSWORD: 'cdkd-previous-pw-000' } },
      }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain('cdkd-previous-pw-000');
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    expect(payload[0]!.drifted[0]!.changes[0]!.awsValue).toBe(SECRET_MASK);
  });

  it('marks a path whose leaf merely EMBEDS a secret above the needle floor', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Environment: { Variables: { DSN: `postgres://u:${SECRET_EXPR}@h/db` } } },
          observedProperties: {
            Environment: { Variables: { DSN: `postgres://u:${SECRET_EXPR}@h/db` } },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { DSN: 'postgres://u:cdkd-previous-pw-000@h/db' } },
      }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain('cdkd-previous-pw-000');
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    expect(payload[0]!.drifted[0]!.changes[0]!.awsValue).toBe(SECRET_MASK);
  });

  it('does not refuse a legitimate `***` value at a path with no secret', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: SECRET_MASK }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
      .observedProperties as { Environment: { Variables: Record<string, unknown> } };
    expect(observed.Environment.Variables['PLAIN']).toBe(SECRET_MASK);
  });

  it('warns when an accepted value is overwritten by an unresolved reference in state', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Environment: { Variables: { PUB: PUBLIC_SSM_EXPR } } },
          observedProperties: { Environment: { Variables: { PUB: PUBLIC_SSM_VALUE } } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { PUB: 'changed-in-console' } },
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(
      warnSpy.mock.calls.some(
        (c) => typeof c[0] === 'string' && c[0].includes('was NOT recorded')
      )
    ).toBe(true);
  });

  it('the summary does not count a resource whose only accepted value was NOT recorded', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Environment: { Variables: { PUB: PUBLIC_SSM_EXPR } } },
          observedProperties: { Environment: { Variables: { PUB: PUBLIC_SSM_VALUE } } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { PUB: 'changed-in-console' } },
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('was NOT recorded');
    expect(warned).not.toContain('not accepting');
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(info).toContain('0 resource(s) accepted');
    expect(info).not.toContain('accepted drift on');
  });

  it('POSITIVE CONTROL: a resource that records SOME of its accepted values still counts', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Environment: { Variables: { PUB: PUBLIC_SSM_EXPR, PLAIN: 'ok' } } },
          observedProperties: {
            Environment: { Variables: { PUB: PUBLIC_SSM_VALUE, PLAIN: 'ok' } },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { PUB: 'changed-in-console', PLAIN: 'edited' } },
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('was NOT recorded');
    const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(info).toContain('accepted drift on 1 resource(s)');
    expect(info).not.toContain('0 resource(s) accepted');
  });

  it('masks the AWS error text of an effectiveProperties read failure', async () => {
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      get effectiveProperties(): Record<string, unknown> {
        throw new Error(`could not serialise value '${SECRET_PLAINTEXT}'`);
      },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'edited' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('effective properties could not be read');
    expect(warned).not.toContain(SECRET_PLAINTEXT);
    expect(warned).toContain(SECRET_MASK);
  });

  it('masks the retry logger, which echoes the failing call verbatim', async () => {
    // Retryable on purpose: `withRetry` logs the AWS message only when it will retry.
    const throttled = Object.assign(
      new Error(`Rate exceeded while setting '${SECRET_PLAINTEXT}'`),
      { name: 'ThrottlingException' }
    );
    // Fail only once: a permanent rejection sits through the whole default backoff.
    const update = vi
      .fn()
      .mockRejectedValueOnce(throttled)
      .mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'edited' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(2);
    const debugged = debugSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(debugged).toContain('Retrying');
    expect(debugged).not.toContain(SECRET_PLAINTEXT);
    expect(debugged).toContain(SECRET_MASK);
  });

  it('masks a VALUE at a path whose name carries a secret', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ [SECRET_PLAINTEXT]: 'value-under-a-secret-key' }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain(SECRET_PLAINTEXT);
    expect(output).not.toContain('value-under-a-secret-key');
  });

  it('reports a revert it cannot perform, rather than silently skipping it', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: lambdaResource({
          FunctionName: 'fn',
          Description: 'declared-description',
          [SECRET_PLAINTEXT]: { Nested: 'v' },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        FunctionName: 'fn',
        Description: 'edited-description',
        [SECRET_PLAINTEXT]: { Nested: 'w' },
      }),
      update,
    });

    const { output } = await runDrift(['TestStack', '--revert', '--yes']);

    expect(output).not.toContain(SECRET_PLAINTEXT);
    const cannot = warnSpy.mock.calls
      .map((c) => c[0])
      .filter((m): m is string => typeof m === 'string' && m.includes('cannot revert'));
    expect(cannot.length).toBe(1);
    expect(cannot[0]).not.toContain('Description');
  });

  it('counts an unresolvable reference apart from an AWS update failure', async () => {
    mockSecretsManagerSend.mockImplementation(async () => {
      throw new Error('AccessDeniedException: not authorized');
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'edited' }),
      update: vi.fn(),
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    const reported = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(reported).toContain('0 AWS update failure(s)');
    expect(reported).toContain('1 refused or unresolvable');
    expect(reported).toContain('names its cause and remedy');
  });

  it('--revert replays an unresolvable token as the LITERAL it was deployed as, and warns', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: {
            Environment: { Variables: { SECURE: UNSUPPORTED_EXPR, PLAIN: 'ok' } },
          },
          observedProperties: {
            Environment: { Variables: { SECURE: UNSUPPORTED_EXPR, PLAIN: 'ok' } },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { SECURE: UNSUPPORTED_EXPR, PLAIN: 'edited' } },
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Environment: { Variables: Record<string, unknown> } };
    expect(sent.Environment.Variables['SECURE']).toBe(UNSUPPORTED_EXPR);
    expect(sent.Environment.Variables['PLAIN']).toBe('ok');
    expect(
      warnSpy.mock.calls.some(
        (c) =>
          // Match `[revert]` too: the detection warning names the same token.
          typeof c[0] === 'string' && c[0].includes('[revert]') && c[0].includes(UNSUPPORTED_EXPR)
      )
    ).toBe(true);
  });

  it('never prints a DECRYPTED sibling token when reporting an unresolvable one', async () => {
    const mixed = `postgres://u:${SECRET_EXPR}@h/${UNSUPPORTED_EXPR}`;
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Environment: { Variables: { DSN: mixed, PLAIN: 'ok' } } },
          observedProperties: { Environment: { Variables: { DSN: mixed, PLAIN: 'ok' } } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { DSN: mixed, PLAIN: 'edited' } },
      }),
    });

    const { output } = await runDrift(['TestStack']);

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain(UNSUPPORTED_EXPR);
    expect(warned).not.toContain(SECRET_PLAINTEXT);
    expect(output).not.toContain(SECRET_PLAINTEXT);
  });

  describe('when a dynamic reference cannot be resolved', () => {
    beforeEach(() => {
      mockSecretsManagerSend.mockImplementation(async () => {
        throw new Error(
          'AccessDeniedException: not authorized to perform secretsmanager:GetSecretValue'
        );
      });
    });

    it('warns and keeps going instead of aborting the whole drift run', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Consumer: lambdaResource(),
          Bucket: {
            physicalId: 'b',
            resourceType: 'AWS::S3::Bucket',
            properties: { BucketName: 'b' },
            observedProperties: { BucketName: 'b' },
          },
        })
      );
      mockRegistryGetProvider.mockImplementation((type: string) =>
        type === LAMBDA_TYPE
          ? { readCurrentState: async () => awsEnv() }
          : { readCurrentState: async () => ({ BucketName: 'changed-out-of-band' }) }
      );

      const { output } = await runDrift(['TestStack']);

      expect(
        warnSpy.mock.calls.some(
          (c) =>
            typeof c[0] === 'string' && c[0].includes('Consumer') && c[0].includes('NOT compared')
        )
      ).toBe(true);
      expect(output).not.toContain('Environment.Variables.SECRET_PASSWORD');
      expect(output).not.toContain(SECRET_PLAINTEXT);
      expect(output).toContain('BucketName');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('masks a plaintext an EARLIER leaf resolved out of the failure message', async () => {
      mockSecretsManagerSend.mockImplementation(
        async (command: { input?: { SecretId?: string } }) => {
          if (command?.input?.SecretId === 'cdkd-other-secret') {
            throw new Error(`AccessDenied while reading a secret near '${SECRET_PLAINTEXT}'`);
          }
          return { SecretString: JSON.stringify({ password: SECRET_PLAINTEXT }) };
        }
      );
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Consumer: {
            physicalId: 'fn',
            resourceType: LAMBDA_TYPE,
            properties: { Environment: { Variables: { A: SECRET_EXPR, B: OTHER_EXPR } } },
            observedProperties: { Environment: { Variables: { A: SECRET_EXPR, B: OTHER_EXPR } } },
          },
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ Environment: { Variables: { A: 'x', B: 'y' } } }),
      });

      await runDrift(['TestStack']);

      const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('NOT compared');
      expect(warned).not.toContain(SECRET_PLAINTEXT);
      expect(warned).toContain(SECRET_MASK);
    });

    it('still masks by POSITION when the drift is reported above a leaf it never resolved', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Consumer: {
            physicalId: 'fn',
            resourceType: LAMBDA_TYPE,
            properties: {
              FunctionName: 'fn',
              Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } },
            },
            // Container present but EMPTY, so drift lands one level above the secret leaf.
            observedProperties: { FunctionName: 'fn', Environment: {} },
          },
        })
      );
      mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => awsEnv() });

      const { output } = await runDrift(['TestStack', '--json']);

      expect(output).not.toContain(SECRET_PLAINTEXT);
      const payload = JSON.parse(output) as Array<{
        drifted: Array<{ changes: Array<{ path: string; awsValue: unknown }> }>;
      }>;
      expect(payload[0]!.drifted).toHaveLength(1);
      expect(payload[0]!.drifted[0]!.changes[0]!.path).toBe('Environment.Variables');
      expect(payload[0]!.drifted[0]!.changes[0]!.awsValue).toBe(SECRET_MASK);
    });

    it('still keeps a pre-fix plaintext out of the --accept write with no secrets map', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Consumer: lambdaResource({
            FunctionName: 'fn',
            Environment: { Variables: { SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'ok' } },
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => awsEnv({ PLAIN: 'edited-in-the-console' }),
      });

      await runDrift(['TestStack', '--accept', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const saved = mockSaveState.mock.calls[0]![2];
      expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
      const observed = saved.resources['Consumer']!.observedProperties as {
        Environment: { Variables: Record<string, unknown> };
      };
      expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
      expect(observed.Environment.Variables['PLAIN']).toBe('edited-in-the-console');
    });

    it('fails --revert per resource rather than shipping the unresolved bag to AWS', async () => {
      const update = vi.fn();
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => awsEnv({ PLAIN: 'edited-in-the-console' }),
        update,
      });

      await runDrift(['TestStack', '--revert', '--yes']);

      expect(update).not.toHaveBeenCalled();
      expect(
        errorSpy.mock.calls.some(
          (c) => typeof c[0] === 'string' && c[0].includes('could not re-resolve')
        )
      ).toBe(true);
    });
  });
});

describe('cdkd drift — a REDACTED (NoEcho custom-resource) baseline (issue #2274)', () => {
  const LIVE = 'live-noecho-plaintext-2274';
  const PARAM_TYPE = 'AWS::SSM::Parameter';
  let exitSpy: ReturnType<typeof vi.spyOn>;

  function maskedResource(): ResourceState {
    return {
      physicalId: '/app/token',
      resourceType: PARAM_TYPE,
      properties: { Name: '/app/token', Value: SECRET_MASK, Description: 'from-template' },
    };
  }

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
    warnSpy.mockReset();
    infoSpy.mockReset();
    resetAccountInfoCache();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('MASKS the live plaintext in the report instead of printing it', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Param: maskedResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/token',
        Value: LIVE,
        Description: 'from-template',
      }),
    });

    const { output } = await runDrift(['TestStack']);

    expect(output).not.toContain(LIVE);
    expect(output).toContain('Value');
  });

  it('--accept REFUSES to write the live plaintext over the redaction', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Param: maskedResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/token',
        Value: LIVE,
        Description: 'from-template',
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    const written = mockSaveState.mock.calls.map((c) => JSON.stringify(c[2])).join('');
    expect(written).not.toContain(LIVE);
  });

  it('--revert PRESERVES the live value instead of pushing the mask', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: '/app/token' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Param: maskedResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/token',
        Value: LIVE,
        Description: 'edited-in-the-console',
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as Record<string, unknown>;
    expect(sent['Value']).toBe(LIVE);
    expect(JSON.stringify(sent)).not.toContain(SECRET_MASK);
    expect(sent['Description']).toBe('from-template');
  });

  it('--revert REFUSES the resource when AWS has nothing to preserve there', async () => {
    const update = vi.fn();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Param: maskedResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: '/app/token', Description: 'from-template' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    expect(
      errorSpy.mock.calls.some(
        (c) => typeof c[0] === 'string' && c[0].includes('refused to revert')
      )
    ).toBe(true);
  });

  it('leaves an ORDINARY drifted property untouched (the negative case)', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: '/app/token' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          physicalId: '/app/token',
          resourceType: PARAM_TYPE,
          properties: { Name: '/app/token', Value: 'ordinary', Description: 'from-template' },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/token',
        Value: LIVE,
        Description: 'from-template',
      }),
      update,
    });

    const { output } = await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect((update.mock.calls[0]![3] as Record<string, unknown>)['Value']).toBe('ordinary');
    expect(output).toContain(LIVE);
  });

  const ECS_TYPE = 'AWS::ECS::TaskDefinition';

  function nestedMaskedResource(): ResourceState {
    return {
      physicalId: 'td:1',
      resourceType: ECS_TYPE,
      properties: {
        Family: 'app',
        ContainerDefinitions: [
          { Name: 'app', Environment: [{ Name: 'TOKEN', Value: SECRET_MASK }] },
        ],
      },
    };
  }

  function nestedLiveState(): Record<string, unknown> {
    return {
      Family: 'app',
      ContainerDefinitions: [{ Name: 'app', Environment: [{ Name: 'TOKEN', Value: LIVE }] }],
    };
  }

  it('MASKS a live plaintext whose baseline mask sits under an ARRAY', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Task: nestedMaskedResource() }));
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => nestedLiveState() });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain(LIVE);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    const change = payload[0]!.drifted[0]!.changes[0]!;
    expect(change.path).toBe('ContainerDefinitions');
    expect(change.awsValue).toBe(SECRET_MASK);
  });

  it('MASKS a POSITION the reported stateValue does not itself carry', async () => {
    // Observed holds an EMPTY list where `properties` has the masked leaf, so no value predicate
    // can match.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td:1',
          resourceType: ECS_TYPE,
          properties: {
            Family: 'app',
            ContainerDefinitions: [
              { Name: 'app', Environment: [{ Name: 'TOKEN', Value: SECRET_MASK }] },
            ],
          },
          observedProperties: { Family: 'app', ContainerDefinitions: [] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => nestedLiveState() });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain(LIVE);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; stateValue: unknown; awsValue: unknown }> }>;
    }>;
    const change = payload[0]!.drifted[0]!.changes.find((c) => c.path === 'ContainerDefinitions')!;
    expect(change.stateValue).toBe(SECRET_MASK);
    expect(change.awsValue).toBe(SECRET_MASK);
  });

  it('--accept REFUSES the array-nested position instead of persisting the live value', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Task: nestedMaskedResource() }));
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => nestedLiveState() });

    await runDrift(['TestStack', '--accept', '--yes']);

    const written = mockSaveState.mock.calls.map((c) => JSON.stringify(c[2])).join('');
    expect(written).not.toContain(LIVE);
  });

  it('names the REASON when --accept refuses a masked baseline', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Param: maskedResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/token',
        Value: LIVE,
        Description: 'from-template',
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('the baseline holds only the redaction mask');
    expect(warned).not.toContain(LIVE);
  });
});

describe('cdkd drift --revert — the token pass must not manufacture the mask pairing evidence (#2884 round 4)', () => {
  const TASK_TYPE = 'AWS::ECS::TaskDefinition';
  const TOK_1 = '{{resolve:notaservice:/cdkd/round4/one}}';
  const TOK_2 = '{{resolve:notaservice:/cdkd/round4/two}}';
  const TOK_3 = '{{resolve:notaservice:/cdkd/round4/three}}';
  let exitSpy: ReturnType<typeof vi.spyOn>;

  /**
   * Identity `Name` fields hold surviving tokens on purpose: the token pass copies live `Name`s in
   * by index.
   */
  function tokenFramedMaskedResource(): ResourceState {
    const bag = {
      ContainerDefinitions: [
        {
          Name: 'app',
          Environment: [
            { Name: TOK_1, Value: SECRET_MASK },
            { Name: TOK_2, Value: TOK_3 },
          ],
        },
      ],
      Cpu: '256',
    };
    return {
      physicalId: 'td-1',
      resourceType: TASK_TYPE,
      properties: JSON.parse(JSON.stringify(bag)) as Record<string, unknown>,
      observedProperties: JSON.parse(JSON.stringify(bag)) as Record<string, unknown>,
    };
  }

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
    warnSpy.mockReset();
    infoSpy.mockReset();
    resetAccountInfoCache();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('--revert REFUSES the masked env entry whose identity the token pass rewrote', async () => {
    const update = vi.fn();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Task: tokenFramedMaskedResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        ContainerDefinitions: [
          {
            Name: 'app',
            Environment: [
              { Name: 'nb', Value: 'vb' },
              { Name: 'na', Value: 'va' },
            ],
          },
        ],
        Cpu: '256',
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('refused to revert');
    expect(errored).toContain('ContainerDefinitions[0].Environment[0].Value');
  });

  it('--revert ships a RAW SDK Uint8Array through the walks untouched — the reachability pin', async () => {
    const blob = new Uint8Array([9, 8, 7]);
    const update = vi.fn().mockResolvedValue({ physicalId: 'p-1' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          physicalId: 'p-1',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Name: '/app/token', Value: SECRET_MASK },
          observedProperties: { Name: '/app/token', Value: SECRET_MASK },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/token',
        Value: 'live-noecho-value-2897',
        Blob: blob,
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as Record<string, unknown>;
    expect(sent['Blob']).toBe(blob);
    expect(sent['Value']).toBe('live-noecho-value-2897');
  });
});

describe('cdkd drift --revert refuses an unresolved intrinsic OBJECT baseline (issue #2855)', () => {
  const PARAM_TYPE = 'AWS::SSM::Parameter';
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
    warnSpy.mockReset();
    infoSpy.mockReset();
    resetAccountInfoCache();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  function rawIntrinsicResource(): ResourceState {
    return {
      physicalId: '/app/joined',
      resourceType: PARAM_TYPE,
      properties: {
        Name: '/app/joined',
        Value: { 'Fn::Join': ['', ['arn:aws:s3:::', 'bucket-from-ref']] },
        Description: 'from-template',
      },
    };
  }

  it('refuses the resource and never calls provider.update', async () => {
    const update = vi.fn();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Param: rawIntrinsicResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/joined',
        Value: 'the-live-resolved-value',
        Description: 'from-template',
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('refused to revert Value');
    expect(errored).toContain('unresolved CloudFormation intrinsic');
    expect(errored).toContain("cdkd deploy");
  });

  it('exits 2 — counted unresolvable, not an AWS update failure', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Param: rawIntrinsicResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/joined',
        Value: 'the-live-resolved-value',
        Description: 'from-template',
      }),
      update: vi.fn(),
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('a NON-drifted key echoing an intrinsic-shaped value does NOT refuse the revert', async () => {
    const echoed = { 'Fn::Join': ['', ['already-on', '-aws']] };
    const update = vi.fn().mockResolvedValue({ physicalId: '/app/joined' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          physicalId: '/app/joined',
          resourceType: PARAM_TYPE,
          properties: { Name: '/app/joined', Value: echoed, Description: 'from-template' },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/joined',
        Value: { 'Fn::Join': ['', ['already-on', '-aws']] },
        Description: 'edited-in-the-console',
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as Record<string, unknown>;
    expect(sent['Description']).toBe('from-template');
    expect(sent['Value']).toEqual(echoed);
  });

  it('refuses an intrinsic an observed baseline took from the record', async () => {
    const update = vi.fn();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    const raw = rawIntrinsicResource();
    mockGetState.mockResolvedValueOnce(
      makeState({ Param: { ...raw, observedProperties: structuredClone(raw.properties!) } })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ ...raw.properties, Value: 'the-live-resolved-value' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'refused to revert Value'
    );
  });

  it('refuses an intrinsic that also holds a secret reference', async () => {
    const update = vi.fn();
    const Value = { 'Fn::Join': ['', ['u:', SECRET_EXPR, { Ref: 'B' }]] };
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          ...rawIntrinsicResource(),
          properties: { Name: 'n', Value },
          observedProperties: { Name: 'n', Value },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: 'n', Value: 'live' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
  });

  it('refuses it where the baseline holds the list in another order', async () => {
    const update = vi.fn();
    const raw = { Key: 'a', Value: { Ref: 'B' } };
    const literal = { Key: 'b', Value: 'v' };
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          ...rawIntrinsicResource(),
          properties: { Name: 'n', Tags: [raw, literal] },
          observedProperties: { Name: 'n', Tags: [literal, raw] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: 'n', Tags: [literal, { Key: 'a', Value: 'live' }] }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('refused to revert');
  });

  it('refuses even when the overlay MERGE fuses the intrinsic with a live record', async () => {
    const update = vi.fn();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          physicalId: '/app/joined',
          resourceType: PARAM_TYPE,
          properties: { Name: '/app/joined', Cfg: { Ref: 'SomeResource' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: '/app/joined', Cfg: { A: 1 } }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('refused to revert Cfg');
    expect(errored).toContain('unresolved CloudFormation intrinsic');
  });

  it('MASKS a secret-bearing property NAME in the intrinsic refusal message', async () => {
    const update = vi.fn();
    mockSecretsManagerSend.mockImplementation(async () => ({
      SecretString: JSON.stringify({ password: SECRET_PLAINTEXT }),
    }));
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          physicalId: '/app/joined',
          resourceType: PARAM_TYPE,
          properties: {
            Name: '/app/joined',
            Value: SECRET_EXPR,
            Cfg: { [SECRET_PLAINTEXT]: { Ref: 'SomeResource' } },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/joined',
        Value: SECRET_PLAINTEXT,
        Cfg: { other: 1 },
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('refused to revert');
    expect(errored).not.toContain(SECRET_PLAINTEXT);
  });

  it('the refusal fires BEFORE the per-resource warnings — a refused resource is promised nothing', async () => {
    const update = vi.fn();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          physicalId: '/app/joined',
          resourceType: PARAM_TYPE,
          properties: {
            Name: '/app/joined',
            [`Tok${SECRET_MASK}Key`]: 'baseline-a',
            Value: { 'Fn::Join': ['', ['arn:aws:s3:::', 'bucket']] },
            Url: '{{resolve:notaservice:/cdkd/2912/order}}',
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/joined',
        [`Tok${SECRET_MASK}Key`]: 'edited-b',
        Value: 'the-live-resolved-value',
        Url: '{{resolve:notaservice:/cdkd/2912/order}}',
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('refused to revert Value');
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).not.toContain('cannot revert');
    expect(warned).not.toContain('[revert]');
  });

  it('an OBSERVED baseline is never scanned — a readback value shaped like an intrinsic reverts normally', async () => {
    const refShaped = { Ref: 'not-an-intrinsic-here' };
    const update = vi.fn().mockResolvedValue({ physicalId: '/app/cfg' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          physicalId: '/app/cfg',
          resourceType: PARAM_TYPE,
          properties: { Name: '/app/cfg', Cfg: refShaped, Description: 'from-template' },
          observedProperties: { Name: '/app/cfg', Cfg: refShaped, Description: 'from-template' },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/cfg',
        Cfg: { Ref: 'edited-in-console' },
        Description: 'from-template',
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as Record<string, unknown>;
    expect(sent['Cfg']).toEqual(refShaped);
  });

  it('an OBSERVED baseline holding the record intrinsic is refused where AWS holds other data', async () => {
    const update = vi.fn();
    const cfg = { 'Fn::If': ['C', 'a', 'b'] };
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          physicalId: '/app/cfg',
          resourceType: PARAM_TYPE,
          properties: { Name: '/app/cfg', Cfg: cfg },
          observedProperties: { Name: '/app/cfg', Cfg: cfg },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: '/app/cfg', Cfg: { Ref: ['x'] } }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']).catch(() => undefined);

    expect(update).not.toHaveBeenCalled();
  });

  it('the mask refusal names all THREE causes and their remedies (issue #2881)', async () => {
    const update = vi.fn();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          physicalId: '/app/token',
          resourceType: PARAM_TYPE,
          properties: { Name: '/app/token', Value: SECRET_MASK, Description: 'from-template' },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: '/app/token', Description: 'from-template' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('refused to revert');
    expect(errored).toContain('NoEcho custom-resource value');
    expect(errored).toContain('nonce');
    expect(errored).toContain('the Fn::Base64 encoding of a secret value');
    expect(errored).toContain('could not certify');
    expect(errored).toContain('which sends it the encoded value again');
    expect(errored).toContain('so its baseline is re-captured');
    expect(errored).toContain('so it resolves this refusal for none of them');
    expect(errored).not.toContain('clears none of them');
    expect(errored).not.toContain('Two causes');
    expect(errored).not.toContain('(a NoEcho custom-resource value)');
  });
});

describe('cdkd drift — the state-baseline walk and the destination-selected rules constant', () => {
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
    mockSecretsManagerSend.mockClear();
    mockSecretsManagerSend.mockImplementation(async (command: { input?: { SecretId?: string } }) =>
      command?.input?.SecretId === 'cdkd-other-secret'
        ? { SecretString: JSON.stringify({ password: OTHER_PLAINTEXT }) }
        : { SecretString: JSON.stringify({ password: SECRET_PLAINTEXT }) }
    );
    mockSsmSend.mockClear();
    mockSsmSend.mockImplementation(async (command: { input?: { Name?: string } }) =>
      command?.input?.Name === '/cdkd/test/public'
        ? { Parameter: { Value: PUBLIC_SSM_VALUE, Type: 'String' } }
        : { Parameter: { Value: SECURE_PLAINTEXT, Type: 'SecureString' } }
    );
    errorSpy.mockReset();
    warnSpy.mockReset();
    infoSpy.mockReset();
    debugSpy.mockReset();
    resetAccountInfoCache();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  /**
   * `JSON.parse` yields an OWN `__proto__` key; the secret reference makes the walk rebuild the
   * bag.
   */
  function protoKeyedBaseline(): Record<string, unknown> {
    return JSON.parse(
      '{"FunctionName":"fn","Environment":{"__proto__":{"polluted":"base"},' +
        `"Variables":{"SECRET_PASSWORD":${JSON.stringify(SECRET_EXPR)},"PLAIN":"ok",` +
        `"URL":${JSON.stringify(UNSUPPORTED_EXPR)}}}}`
    ) as Record<string, unknown>;
  }

  it('#2899: --revert ships the own __proto__ member of a rebuilt node, on an ordinary prototype', async () => {
    const baseline = protoKeyedBaseline();
    expect(Object.hasOwn(baseline['Environment'] as object, '__proto__')).toBe(true);
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource(baseline) }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        FunctionName: 'fn',
        Environment: {
          Variables: {
            SECRET_PASSWORD: SECRET_PLAINTEXT,
            PLAIN: 'edited-in-the-console',
            URL: LIVE_AT_UNSUPPORTED,
          },
        },
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as Record<string, unknown>;
    const env = sent['Environment'] as Record<string, unknown>;
    expect(Object.hasOwn(env, '__proto__')).toBe(true);
    expect(env['__proto__']).toEqual({ polluted: 'base' });
    expect((env as { polluted?: unknown }).polluted).toBeUndefined();
    expect(JSON.stringify(sent)).toContain('"__proto__":{"polluted":"base"}');
    const vars = env['Variables'] as Record<string, unknown>;
    expect(vars['URL']).toBe(LIVE_AT_UNSUPPORTED);
    expect(vars['SECRET_PASSWORD']).toBe(SECRET_PLAINTEXT);
    expect(vars['PLAIN']).toBe('ok');
  });

  it('#3121: a drift at a TOP-LEVEL key literally named __proto__ is detected and reported', async () => {
    const baseline = JSON.parse(
      '{"FunctionName":"fn","__proto__":{"polluted":"base"}}'
    ) as Record<string, unknown>;
    expect(Object.getOwnPropertyNames(baseline)).toContain('__proto__');
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { FunctionName: 'fn' },
          observedProperties: baseline,
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () =>
        JSON.parse('{"FunctionName":"fn","__proto__":{"polluted":"live"}}') as Record<
          string,
          unknown
        >,
    });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; stateValue: unknown; awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    const change = payload[0]!.drifted[0]!.changes.find((c) => c.path === '__proto__.polluted');
    expect(change).toEqual({ path: '__proto__.polluted', stateValue: 'base', awsValue: 'live' });
  });

  it('#3121: a Date readback reaches the comparator as a Date, and --accept persists its ISO form', async () => {
    const when = new Date('2026-09-14T00:00:00.000Z');
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { FunctionName: 'fn' },
          observedProperties: { FunctionName: 'fn', Outer: { When: '2026-09-13T00:00:00.000Z' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ FunctionName: 'fn', Outer: { When: when } }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    const observed = saved.resources['Consumer']!.observedProperties as {
      Outer: { When: unknown };
    };
    expect(JSON.stringify(observed.Outer.When)).toBe('"2026-09-14T00:00:00.000Z"');
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
      'was NOT recorded'
    );
  });

  it('#2427: on a resource that RECORDS a secret, --accept persists the Date readback as its ISO form', async () => {
    const when = new Date('2026-09-14T00:00:00.000Z');
    const baseline = {
      FunctionName: 'fn',
      Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } },
      LastModified: '2026-09-13T00:00:00.000Z',
    };
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource(baseline) }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        FunctionName: 'fn',
        Environment: { Variables: { SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'ok' } },
        LastModified: when,
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const persisted = JSON.stringify(mockSaveState.mock.calls[0]![2]);
    expect(persisted).not.toContain(SECRET_PLAINTEXT);
    const observed = (JSON.parse(persisted) as StackState).resources['Consumer']!
      .observedProperties as Record<string, unknown>;
    expect((observed['Environment'] as { Variables: Record<string, unknown> }).Variables).toEqual({
      SECRET_PASSWORD: SECRET_EXPR,
      PLAIN: 'ok',
    });
    expect(observed['LastModified']).toBe('2026-09-14T00:00:00.000Z');
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
      'was NOT recorded'
    );
  });

  it('#3121: run 2 after --accept compares the persisted ISO string equal to the same Date readback (0 drift)', async () => {
    const when = new Date('2026-09-14T00:00:00.000Z');
    const readback = async () => ({ FunctionName: 'fn', Outer: { When: when } });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { FunctionName: 'fn' },
          observedProperties: { FunctionName: 'fn', Outer: { When: '2026-09-13T00:00:00.000Z' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: readback });
    await runDrift(['TestStack', '--accept', '--yes']);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    // JSON round-trip as S3 would, so the in-memory Date does not leak into run 2.
    const persisted = JSON.parse(JSON.stringify(mockSaveState.mock.calls[0]![2])) as StackState;
    expect(
      (persisted.resources['Consumer']!.observedProperties as { Outer: { When: unknown } }).Outer
        .When
    ).toBe('2026-09-14T00:00:00.000Z');

    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce({ state: persisted, etag: '"etag-2"' });
    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ logicalId: string; changes: Array<{ path: string }> }>;
      clean: Array<{ logicalId: string }>;
    }>;
    expect(payload[0]!.drifted).toEqual([]);
    expect(payload[0]!.clean.map((c) => c.logicalId)).toEqual(['Consumer']);
  });

  it('#3121: the same convergence for a Date INSIDE AN ARRAY, which only deepEqual folds (PR #3148 delta review)', async () => {
    // Run 2 must read back a FRESH Date instance, so identity cannot make the comparison pass.
    const when = new Date('2026-09-14T00:00:00.000Z');
    let readbackWhen = when;
    const readback = async () => ({ FunctionName: 'fn', Items: [{ At: readbackWhen }] });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { FunctionName: 'fn' },
          observedProperties: { FunctionName: 'fn', Items: [{ At: '2026-09-13T00:00:00.000Z' }] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: readback });
    await runDrift(['TestStack', '--accept', '--yes']);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const persisted = JSON.parse(JSON.stringify(mockSaveState.mock.calls[0]![2])) as StackState;
    expect(
      (persisted.resources['Consumer']!.observedProperties as { Items: Array<{ At: unknown }> })
        .Items[0]!.At
    ).toBe('2026-09-14T00:00:00.000Z');

    readbackWhen = new Date(when.getTime());
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce({ state: persisted, etag: '"etag-2"' });
    const { output } = await runDrift(['TestStack', '--json']);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ logicalId: string }>;
      clean: Array<{ logicalId: string }>;
    }>;
    expect(payload[0]!.drifted).toEqual([]);
    expect(payload[0]!.clean.map((c) => c.logicalId)).toEqual(['Consumer']);
  });

  it('#2939: on the observedProperties arm, a stored plaintext at an UNPAIRABLE position is MASKED', async () => {
    const STALE = 'cdkd-stale-rotated-away-pw-2939';
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: lambdaResource({
          FunctionName: 'fn',
          Environment: { Variables: { SECRET_PASSWORD: { Nested: STALE }, PLAIN: 'ok' } },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        FunctionName: 'fn',
        Environment: { Variables: { SECRET_PASSWORD: { Nested: STALE }, PLAIN: 'edited' } },
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(STALE);
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toEqual({ Nested: SECRET_MASK });
    expect(observed.Environment.Variables['PLAIN']).toBe('edited');
    expect(JSON.stringify(saved.resources['Consumer']!.properties)).not.toContain(SECRET_MASK);
  });

  it('#2939 / #6125: a record with NO observed baseline gets one, masked at an uncertifiable position', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    const properties = {
      FunctionName: 'fn',
      Environment: { Variables: { CFG: PUBLIC_SSM_EXPR, PLAIN: 'ok' } },
    };
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: { physicalId: 'fn', resourceType: LAMBDA_TYPE, properties },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        FunctionName: 'fn',
        Environment: { Variables: { CFG: { Nested: 'live-cfg-2939' }, PLAIN: 'ok' } },
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    const record = saved.resources['Consumer']!;
    expect(record.properties).toEqual(properties);
    const observed = record.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['CFG']).toEqual({ Nested: SECRET_MASK });
    expect(observed.Environment.Variables['PLAIN']).toBe('ok');
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain("'Environment.Variables.CFG' was NOT recorded");
  });

  it('#6125: a baseline captured from the readback keeps an UNDRIFTED secret as its expression', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    const resource = lambdaResource();
    delete resource.observedProperties;
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: resource }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'x' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
    const record = saved.resources['Consumer']!;
    const observed = record.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
    expect(observed.Environment.Variables['PLAIN']).toBe('x');
    expect(record.properties).toEqual(lambdaResource().properties);
  });

  it('#2939 sibling: the --revert narrowing write masks an UNPAIRABLE echo on the observed arm', async () => {
    const ROTATED_UNKNOWN = 'cdkd-rotated-unknown-echo-2939';
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      effectiveProperties: {
        FunctionName: 'fn',
        Environment: { Variables: { SECRET_PASSWORD: { Nested: ROTATED_UNKNOWN }, PLAIN: 'ok' } },
      },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(ROTATED_UNKNOWN);
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toEqual({ Nested: SECRET_MASK });
    expect(observed.Environment.Variables['PLAIN']).toBe('ok');
    expect(saved.resources['Consumer']!.properties).toEqual(lambdaResource().properties);
  });
});

describe('cdkd drift keeps a reader copy of a secret-named physical id (go-to-k/cdkd#4810)', () => {
  const URL = `https://sqs.us-east-1.amazonaws.com/123456789012/${SECRET_PLAINTEXT}`;
  const QUEUE_TYPE = 'AWS::SQS::Queue';
  const queue = (): ResourceState => ({
    physicalId: URL,
    resourceType: QUEUE_TYPE,
    properties: { QueueName: SECRET_EXPR },
    observedProperties: { QueueName: SECRET_EXPR },
  });
  const readerBag = (): Record<string, unknown> => ({
    FunctionName: 'fn',
    Environment: { Variables: { QUEUE_URL: URL, SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } },
  });
  const reader = (): ResourceState => ({
    physicalId: 'fn',
    resourceType: LAMBDA_TYPE,
    properties: readerBag(),
    observedProperties: readerBag(),
    attributes: { QueueUrlCopy: URL, Version: '1' },
  });
  const readback = () => ({
    FunctionName: 'fn',
    Environment: {
      Variables: { QUEUE_URL: URL, SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'edited' },
    },
  });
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
    resetAccountInfoCache();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  const providers = (lambda: Record<string, unknown>) => {
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE_TYPE
        ? { readCurrentState: async () => ({ QueueName: SECRET_PLAINTEXT }) }
        : lambda
    );
  };

  it('--accept keeps the reader copy of the queue URL, and the literal reference as the reference', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Queue: queue(), Reader: reader() }));
    providers({ readCurrentState: async () => readback() });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2].resources['Reader']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(saved.Environment.Variables['PLAIN']).toBe('edited');
    expect(saved.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
    expect(saved.Environment.Variables['QUEUE_URL']).toBe(URL);
  });

  it('the drift REPORT still prints a drifted copy in its reference form (the copies are scoped to the write)', async () => {
    const drifted = (): ResourceState => ({
      ...reader(),
      properties: { ...readerBag(), Environment: { Variables: { QUEUE_URL: 'old', SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } } },
      observedProperties: { ...readerBag(), Environment: { Variables: { QUEUE_URL: 'old', SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } } },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Queue: queue(), Reader: drifted() }));
    providers({ readCurrentState: async () => readback() });

    const { output } = await runDrift(['TestStack']);

    expect(output).toContain('Environment.Variables.QUEUE_URL');
    expect(output).not.toContain(SECRET_PLAINTEXT);
  });

  it("--revert keeps a record's OWN name in reference form in its attributes (a deploy records no self-copy)", async () => {
    const own = `${SECRET_PLAINTEXT}-fn`;
    const producerBag = (name: string, plain: string): Record<string, unknown> => ({
      FunctionName: name,
      Environment: { Variables: { PLAIN: plain } },
    });
    const arn = (name: string) => `arn:aws:lambda:us-east-1:123456789012:function:${name}`;
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Producer: {
          physicalId: own,
          resourceType: LAMBDA_TYPE,
          properties: producerBag(`${SECRET_EXPR}-fn`, 'ok'),
          observedProperties: producerBag(`${SECRET_EXPR}-fn`, 'ok'),
          attributes: { Arn: arn(`${SECRET_EXPR}-fn`), Version: '1' },
        },
      })
    );
    const update = vi.fn().mockResolvedValue({
      physicalId: own,
      attributes: { Arn: arn(own), Version: '2' },
    });
    providers({ readCurrentState: async () => producerBag(own, 'edited'), update });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2].resources['Producer']!;
    expect(saved.attributes?.['Version']).toBe('2');
    expect(saved.attributes?.['Arn']).toBe(arn(`${SECRET_EXPR}-fn`));
  });

  it("--revert keeps the reader copy of the queue URL in the provider's attributes", async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Queue: queue(), Reader: reader() }));
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      attributes: { QueueUrlCopy: URL, Version: '2' },
    });
    providers({ readCurrentState: async () => readback(), update });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2].resources['Reader']!;
    expect(saved.attributes?.['Version']).toBe('2');
    expect(saved.attributes?.['QueueUrlCopy']).toBe(URL);
  });
});
