import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8454: `GetFunction` returns a ZIP function's
// `Code.SourceKMSKeyArn`, and the SDK read now maps it. Real `cdkd drift`,
// real Lambda function provider, a mocked Lambda client answering as AWS did
// (us-east-1, 2026-12-17, throwaway functions): the key comes back as sent and
// is absent without one; `UpdateFunctionCode` naming a key without the code is
// refused ("Please provide a source for function code."); one omitting the
// key keeps the live key, and an empty key removes it.

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]) => {
    logged.lines.push(args.map(String).join(' '));
  };
  const logger = {
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: log,
    info: log,
    warn: log,
    error: log,
  };
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

const lambdaSend = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    clientsForRegion: () => ({}),
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({
    lambda: { send: lambdaSend, config: {} },
    ec2: { send: vi.fn() },
    clientsForRegion: () => ({}),
  }),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const saved = vi.hoisted(() => vi.fn());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: (...args: unknown[]) => saved(...args),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const registry = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => registry.provider,
    getProviderFor: () => ({ provider: registry.provider, provisionedBy: 'sdk' }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({ readCurrentState: vi.fn(async () => undefined) })),
}));
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: function STSClient() {
    return { send: async () => ({ Account: '000000000000' }), config: {} };
  },
}));

import { InvalidParameterValueException } from '@aws-sdk/client-lambda';
import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { clearWriteOnlyDriftPathsCache } from '../../../src/cli/commands/drift/baseline-keys.js';
import { LambdaFunctionProvider } from '../../../src/provisioning/providers/lambda-function-provider.js';

const ACCOUNT = '000000000000';
const KEY = `arn:aws:kms:us-east-1:${ACCOUNT}:key/declared-8454`;
const OTHER_KEY = `arn:aws:kms:us-east-1:${ACCOUNT}:key/other-8454`;
const THIRD_KEY = `arn:aws:kms:us-east-1:${ACCOUNT}:key/third-8454`;
const ROLE = `arn:aws:iam::${ACCOUNT}:role/exec`;
const SOURCE = { S3Bucket: 'cdk-assets-bucket', S3Key: 'asset-hash.zip' };

interface LiveFunction {
  key: string | undefined;
  timeout: number;
  architectures: string[];
  /** The code source each accepted UpdateFunctionCode carried. */
  uploads: Array<Record<string, unknown>>;
}
const live = vi.hoisted(() => ({ fn: {} as LiveFunction }));

function getFunction(): Record<string, unknown> {
  const fn = live.fn;
  return {
    Configuration: {
      FunctionName: 'fn',
      Runtime: 'nodejs20.x',
      Handler: 'index.handler',
      Role: ROLE,
      Timeout: fn.timeout,
      MemorySize: 128,
      PackageType: 'Zip',
      Architectures: [...fn.architectures],
      State: 'Active',
      LastUpdateStatus: 'Successful',
    },
    // Measured: a ZIP function returns a pre-signed URL, plus the key when set.
    Code: {
      RepositoryType: 'S3',
      Location: 'https://presigned.example',
      ...(fn.key !== undefined && { SourceKMSKeyArn: fn.key }),
    },
    Tags: {},
  };
}

function updateFunctionCode(input: Record<string, unknown>): Record<string, unknown> {
  const hasSource =
    (input['S3Bucket'] !== undefined && input['S3Key'] !== undefined) ||
    input['ZipFile'] !== undefined ||
    input['ImageUri'] !== undefined;
  if (!hasSource) {
    throw new InvalidParameterValueException({
      message: 'Please provide a source for function code.',
      $metadata: {},
    });
  }
  const key = input['SourceKMSKeyArn'] as string | undefined;
  // Measured: an omitted key keeps the live one, an empty one removes it.
  if (key !== undefined) live.fn.key = key === '' ? undefined : key;
  if (Array.isArray(input['Architectures'])) live.fn.architectures = [...(input['Architectures'] as string[])];
  live.fn.uploads.push(input);
  return {};
}

async function runDrift(args: string[]): Promise<string> {
  const original = process.stdout.write.bind(process.stdout);
  let out = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...args], {
      from: 'user',
    });
  } catch {
    // drift exits through the stubbed process.exit
  } finally {
    process.stdout.write = original;
  }
  return out;
}

const sent = (name: string) =>
  lambdaSend.mock.calls
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Record<string, unknown> })
    .filter((cmd) => cmd.constructor.name === name)
    .map((cmd) => cmd.input);
const WRITES = [
  'UpdateFunctionCodeCommand',
  'UpdateFunctionConfigurationCommand',
  'PutFunctionConcurrencyCommand',
  'DeleteFunctionConcurrencyCommand',
  'PutFunctionRecursionConfigCommand',
  'TagResourceCommand',
  'UntagResourceCommand',
];
const writes = () =>
  lambdaSend.mock.calls
    .map(([cmd]) => (cmd as { constructor: { name: string } }).constructor.name)
    .filter((name) => WRITES.includes(name));

let exitSpy: ReturnType<typeof vi.spyOn>;
const exitCode = (): number | undefined => {
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? 0 : (calls[calls.length - 1]![0] as number | undefined);
};
const driftedPaths = (out: string): string[] => {
  const [report] = JSON.parse(out) as Array<{ drifted: Array<{ changes: Array<{ path: string }> }> }>;
  return report!.drifted.flatMap((d) => d.changes.map((c) => c.path));
};
/** The state the last `--accept` / `--revert` saved, as the next run loads it. */
const lastSaved = (): { state: StackState; etag: string } => {
  const calls = saved.mock.calls;
  return { state: structuredClone(calls[calls.length - 1]![2] as StackState), etag: '"etag-2"' };
};

/** The template's properties; `null` declares no source key. */
const templateProps = (key: string | null = KEY): Record<string, unknown> => ({
  Runtime: 'nodejs20.x',
  Handler: 'index.handler',
  Role: ROLE,
  Timeout: 3,
  Code: { ...SOURCE, ...(key !== null && { SourceKMSKeyArn: key }) },
});

/** What a deploy's capture records: the provider's own read of the live function. */
async function capture(): Promise<Record<string, unknown>> {
  return (await new LambdaFunctionProvider().readCurrentState('fn', 'Fn', 'AWS::Lambda::Function')) as Record<
    string,
    unknown
  >;
}

const stackOf = (properties: Record<string, unknown>, extra: Partial<ResourceState> = {}) => ({
  state: {
    version: 3,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: {
      Fn: {
        physicalId: 'fn',
        resourceType: 'AWS::Lambda::Function',
        properties,
        attributes: { Arn: `arn:aws:lambda:us-east-1:${ACCOUNT}:function:fn` },
        ...extra,
      } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  } as StackState,
  etag: '"etag-1"',
});

beforeEach(() => {
  logged.lines.length = 0;
  live.fn = { key: KEY, timeout: 3, architectures: ['x86_64'], uploads: [] };
  clearWriteOnlyDriftPathsCache();
  lambdaSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'GetFunctionCommand':
          return getFunction();
        case 'UpdateFunctionCodeCommand':
          return updateFunctionCode(cmd.input);
        case 'UpdateFunctionConfigurationCommand':
          if (typeof cmd.input['Timeout'] === 'number') live.fn.timeout = cmd.input['Timeout'];
          return {};
        case 'GetFunctionRecursionConfigCommand':
          return { RecursiveLoop: 'Terminate' };
        case 'GetRuntimeManagementConfigCommand':
          return { UpdateRuntimeOn: 'Auto' };
        default:
          return {};
      }
    }
  );
  registry.provider = new LambdaFunctionProvider();
  saved.mockReset().mockResolvedValue('"etag-2"');
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

describe('AWS::Lambda::Function Code.SourceKMSKeyArn (go-to-k/cdkd#8454)', () => {
  for (const label of ['a template baseline', 'an observed baseline'] as const) {
    const state = async (key: string | null = KEY) =>
      stackOf(templateProps(key), label === 'an observed baseline' ? { observedProperties: await capture() } : {});

    it(`${label}: nothing changed is clean`, async () => {
      mockGetState.mockResolvedValue(await state());
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });

    it(`${label}: a source key swapped out of band is drift`, async () => {
      const s = await state();
      live.fn.key = OTHER_KEY;
      mockGetState.mockResolvedValue(s);
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['Code.SourceKMSKeyArn']);
    });

    it(`${label}: its revert uploads the template's code source with the recorded key`, async () => {
      const s = await state();
      live.fn.key = OTHER_KEY;
      mockGetState.mockResolvedValue(s);
      await runDrift(['--revert', '--yes']);
      expect(sent('UpdateFunctionCodeCommand')).toEqual([
        expect.objectContaining({ FunctionName: 'fn', ...SOURCE, SourceKMSKeyArn: KEY }),
      ]);
      expect(live.fn.key).toBe(KEY);
      expect(exitCode()).toBe(0);
    });

    it(`${label}: a Timeout-only revert sends no code update`, async () => {
      const s = await state();
      live.fn.timeout = 30;
      mockGetState.mockResolvedValue(s);
      await runDrift(['--revert', '--yes']);
      expect(sent('UpdateFunctionCodeCommand')).toEqual([]);
      expect(live.fn.timeout).toBe(3);
      expect(exitCode()).toBe(0);
    });
  }

  it('a keyless function is clean, and a key added out of band is not drift (the template declares none, as CloudFormation compares)', async () => {
    live.fn.key = undefined;
    const s = stackOf(templateProps(null), { observedProperties: await capture() });
    expect(s.state.resources['Fn']!.observedProperties).not.toHaveProperty('Code');
    mockGetState.mockResolvedValue(s);
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    live.fn.key = OTHER_KEY;
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a baseline captured before the read names no Code: no phantom drift', async () => {
    const observed = await capture();
    delete observed['Code'];
    mockGetState.mockResolvedValue(stackOf(templateProps(), { observedProperties: observed }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a key removed out of band is drift, and its revert is refused before any write', async () => {
    const s = stackOf(templateProps(), { observedProperties: await capture() });
    live.fn.key = undefined;
    mockGetState.mockResolvedValue(s);
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Code']);
    lambdaSend.mockClear();
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    expect(writes()).toEqual([]);
    expect(live.fn.key).toBeUndefined();
    expect(exitCode()).not.toBe(0);
    expect(logged.lines.join('\n')).toContain('holds no code source');
    expect(logged.lines.join('\n')).toContain("cdkd drift --accept");
  });

  it('a key removed out of band, on a template baseline: the revert uploads the template Code whole', async () => {
    const s = stackOf(templateProps());
    live.fn.key = undefined;
    mockGetState.mockResolvedValue(s);
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Code']);
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    expect(sent('UpdateFunctionCodeCommand')).toEqual([
      expect.objectContaining({ ...SOURCE, SourceKMSKeyArn: KEY }),
    ]);
    expect(live.fn.key).toBe(KEY);
    expect(exitCode()).toBe(0);
  });

  it('a template S3ObjectVersion held masked: the source is not filled without it, so the revert is refused', async () => {
    const props = templateProps();
    (props['Code'] as Record<string, unknown>)['S3ObjectVersion'] = '***';
    const s = stackOf(props, { observedProperties: await capture() });
    live.fn.key = OTHER_KEY;
    mockGetState.mockResolvedValue(s);
    lambdaSend.mockClear();
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    expect(writes()).toEqual([]);
    expect(live.fn.key).toBe(OTHER_KEY);
    expect(exitCode()).not.toBe(0);
  });

  it('an unrelated revert after --accept of another key sends no code update', async () => {
    mockGetState.mockResolvedValue(stackOf(templateProps(), { observedProperties: await capture() }));
    live.fn.key = OTHER_KEY;
    await runDrift(['--accept', '--yes']);
    mockGetState.mockResolvedValue(lastSaved());
    live.fn.timeout = 30;
    logged.lines.length = 0;
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    expect(live.fn.timeout).toBe(3);
    expect(sent('UpdateFunctionCodeCommand')).toEqual([]);
    expect(exitCode()).toBe(0);
  });

  it('a key accepted, then swapped again: the revert is refused before any write', async () => {
    mockGetState.mockResolvedValue(stackOf(templateProps(), { observedProperties: await capture() }));
    live.fn.key = OTHER_KEY;
    await runDrift(['--accept', '--yes']);
    const accepted = lastSaved();
    expect(accepted.state.resources['Fn']!.observedProperties!['Code']).toEqual({
      SourceKMSKeyArn: OTHER_KEY,
    });
    live.fn.key = THIRD_KEY;
    mockGetState.mockResolvedValue(accepted);
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Code.SourceKMSKeyArn']);
    lambdaSend.mockClear();
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    expect(writes()).toEqual([]);
    expect(live.fn.key).toBe(THIRD_KEY);
    expect(exitCode()).not.toBe(0);
    expect(logged.lines.join('\n')).toContain('holds no code source');
  });

  it('an architecture switched out of band on a keyless function: its revert is refused before any write', async () => {
    live.fn.key = undefined;
    const s = stackOf(templateProps(null), { observedProperties: await capture() });
    live.fn.architectures = ['arm64'];
    mockGetState.mockResolvedValue(s);
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Architectures']);
    lambdaSend.mockClear();
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    expect(writes()).toEqual([]);
    expect(live.fn.architectures).toEqual(['arm64']);
    expect(exitCode()).not.toBe(0);
    expect(logged.lines.join('\n')).toContain('holds no code source');
  });

  it('an architecture switched out of band on a keyed function: its revert uploads the template source', async () => {
    const s = stackOf(templateProps(), { observedProperties: await capture() });
    live.fn.architectures = ['arm64'];
    mockGetState.mockResolvedValue(s);
    await runDrift(['--revert', '--yes']);
    expect(sent('UpdateFunctionCodeCommand')).toEqual([
      expect.objectContaining({ ...SOURCE, SourceKMSKeyArn: KEY, Architectures: ['x86_64'] }),
    ]);
    expect(live.fn.architectures).toEqual(['x86_64']);
    expect(exitCode()).toBe(0);
  });

  it('a key declared as an alias ARN reads back as sent: clean on the template baseline', async () => {
    const alias = `arn:aws:kms:us-east-1:${ACCOUNT}:alias/source-8454`;
    live.fn.key = alias;
    mockGetState.mockResolvedValue(stackOf(templateProps(alias)));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });
});
