import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8439: `GetFunction` returns `Code.SourceKMSKeyArn` as declared
// (measured us-east-1, 2026-12-16; absent when none was), and the read now
// maps it instead of declaring it unreadable. Real `cdkd drift`, real Lambda
// provider, mocked Lambda client.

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
vi.mock('../../../src/utils/aws-clients.js', () => {
  const lambda = { send: lambdaSend, config: { region: async () => 'us-east-1' } };
  return {
    AwsClients: vi.fn(() => ({
      get s3() {
        return {};
      },
      get iam() {
        return { send: vi.fn() };
      },
      lambda,
      clientsForRegion: () => ({}),
      destroy: vi.fn(),
    })),
    setAwsClients: vi.fn(),
    runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
    getAwsClients: () => ({ lambda, ec2: { send: vi.fn() }, clientsForRegion: () => ({}) }),
  };
});

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: vi.fn(async () => '"etag-2"'),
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
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { clearWriteOnlyDriftPathsCache } from '../../../src/cli/commands/drift/baseline-keys.js';
import { LambdaFunctionProvider } from '../../../src/provisioning/providers/lambda-function-provider.js';

const KEY = 'arn:aws:kms:us-east-1:000000000000:key/source-a';
const OTHER = 'arn:aws:kms:us-east-1:000000000000:key/source-b';
const ROLE = 'arn:aws:iam::000000000000:role/exec';
const live = vi.hoisted(() => ({ key: '' as string | undefined, description: 'd' }));

const configuration = () => ({
  FunctionName: 'fn',
  FunctionArn: 'arn:aws:lambda:us-east-1:000000000000:function:fn',
  Runtime: 'nodejs22.x',
  Handler: 'index.handler',
  Role: ROLE,
  Timeout: 3,
  MemorySize: 128,
  Description: live.description,
  Architectures: ['x86_64'],
  PackageType: 'Zip',
  State: 'Active',
  LastUpdateStatus: 'Successful',
});

const templateProps = () => ({
  FunctionName: 'fn',
  Runtime: 'nodejs22.x',
  Handler: 'index.handler',
  Role: ROLE,
  Description: 'd',
  Code: { S3Bucket: 'assets', S3Key: 'asset.zip', SourceKMSKeyArn: KEY },
});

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
const driftedPaths = (out: string): string[] => {
  const [report] = JSON.parse(out) as Array<{ drifted: Array<{ changes: Array<{ path: string }> }> }>;
  return report!.drifted.flatMap((d) => d.changes.map((c) => c.path));
};
const stack = (extra: Partial<ResourceState>) => ({
  state: {
    version: 3,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: {
      Fn: {
        physicalId: 'fn',
        resourceType: 'AWS::Lambda::Function',
        properties: templateProps(),
        ...extra,
      } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  } as StackState,
  etag: '"etag-1"',
});

let exitSpy: ReturnType<typeof vi.spyOn>;
const exitCode = (): number | undefined => {
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? 0 : (calls[calls.length - 1]![0] as number | undefined);
};

beforeEach(() => {
  logged.lines.length = 0;
  live.key = KEY;
  live.description = 'd';
  clearWriteOnlyDriftPathsCache();
  registry.provider = new LambdaFunctionProvider();
  lambdaSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'GetFunctionCommand':
          return {
            Configuration: configuration(),
            Code: {
              RepositoryType: 'S3',
              Location: 'https://presigned.example/fn.zip',
              ...(live.key !== undefined && { SourceKMSKeyArn: live.key }),
            },
            Tags: {},
          };
        case 'GetFunctionConfigurationCommand':
          return configuration();
        case 'UpdateFunctionCodeCommand':
          live.key = cmd.input['SourceKMSKeyArn'] as string | undefined;
          return configuration();
        case 'UpdateFunctionConfigurationCommand':
          if (cmd.input['Description'] !== undefined) live.description = cmd.input['Description'] as string;
          return configuration();
        case 'GetFunctionRecursionConfigCommand':
          return { RecursiveLoop: 'Terminate' };
        case 'GetRuntimeManagementConfigCommand':
          return { UpdateRuntimeOn: 'Auto' };
        default:
          return {};
      }
    }
  );
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

/** What the read reported before it mapped the key: no `Code` for a ZIP function. */
async function legacyObserved(): Promise<Record<string, unknown>> {
  const read = (await new LambdaFunctionProvider().readCurrentState('fn', 'Fn', 'AWS::Lambda::Function')) as Record<
    string,
    unknown
  >;
  delete read['Code'];
  return read;
}

describe('AWS::Lambda::Function Code.SourceKMSKeyArn (go-to-k/cdkd#8439)', () => {
  it('the read reports the key, and no Code for a function without one', async () => {
    const provider = new LambdaFunctionProvider();
    const read = (await provider.readCurrentState('fn', 'Fn', 'AWS::Lambda::Function')) as Record<string, unknown>;
    expect(read['Code']).toEqual({ SourceKMSKeyArn: KEY });
    live.key = undefined;
    const bare = (await provider.readCurrentState('fn', 'Fn', 'AWS::Lambda::Function')) as Record<string, unknown>;
    expect(bare['Code']).toBeUndefined();
    expect(provider.getDriftUnknownPaths()).not.toContain('Code.SourceKMSKeyArn');
  });

  it('a template baseline: nothing changed is clean', async () => {
    mockGetState.mockResolvedValue(stack({}));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a template baseline: a key swapped out of band is drift', async () => {
    live.key = OTHER;
    mockGetState.mockResolvedValue(stack({}));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Code.SourceKMSKeyArn']);
  });

  it('a baseline captured before the read mapped the key: clean, and a swapped key is drift', async () => {
    const observedProperties = await legacyObserved();
    mockGetState.mockResolvedValue(stack({ observedProperties }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    live.key = OTHER;
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Code.SourceKMSKeyArn']);
  });

  for (const label of ['a template baseline', 'a baseline captured before the read mapped the key'] as const) {
    it(`${label}: a revert of the key re-sends the template's code with it`, async () => {
      const extra = label === 'a template baseline' ? {} : { observedProperties: await legacyObserved() };
      live.key = OTHER;
      mockGetState.mockResolvedValue(stack(extra));
      await runDrift(['--revert', '--yes']);
      const [input] = sent('UpdateFunctionCodeCommand');
      expect(input).toEqual(
        expect.objectContaining({ FunctionName: 'fn', S3Bucket: 'assets', S3Key: 'asset.zip', SourceKMSKeyArn: KEY })
      );
      expect(live.key).toBe(KEY);
      expect(exitCode()).toBe(0);
    });

    it(`${label}: a Description-only revert uploads no code`, async () => {
      const extra = label === 'a template baseline' ? {} : { observedProperties: await legacyObserved() };
      live.description = 'changed';
      mockGetState.mockResolvedValue(stack(extra));
      await runDrift(['--revert', '--yes']);
      expect(sent('UpdateFunctionCodeCommand')).toEqual([]);
      expect(live.description).toBe('d');
      expect(exitCode()).toBe(0);
    });
  }
});
