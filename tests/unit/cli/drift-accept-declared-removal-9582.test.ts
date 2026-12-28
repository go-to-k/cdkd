import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#9582: `drift --accept` of a declared property AWS removed records the key in
// `acceptedRemovedKeys`, so drift compares it again once AWS holds it.

vi.mock('../../../src/utils/logger.js', () => {
  const logger = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.ts', () => ({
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
  getAwsClients: vi.fn(),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const mockSaveState = vi.fn<(s: string, r: string, state: StackState) => Promise<string>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: mockSaveState,
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const provider = vi.hoisted(() => ({
  readCurrentState: vi.fn(),
  update: vi.fn(),
  canonicalizeDriftProperties: undefined as unknown,
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => provider,
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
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

import { createDriftCommand } from '../../../src/cli/commands/drift.js';

const base = { RestApiId: 'api-1', ResourceId: 'res-1', HttpMethod: 'GET', AuthorizationType: 'NONE' };
const record = (): ResourceState =>
  ({
    physicalId: 'api-1|res-1|GET',
    resourceType: 'AWS::ApiGateway::Method',
    provisionedBy: 'sdk',
    properties: { ...base, ApiKeyRequired: true },
    observedProperties: { ...base, ApiKeyRequired: true },
  }) as ResourceState;
const state = (): { state: StackState; etag: string } => ({
  state: {
    version: 2,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: { M: record() },
    outputs: {},
    lastModified: 0,
  } as StackState,
  etag: '"etag-1"',
});

async function runDrift(args: string[]): Promise<void> {
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...args], {
      from: 'user',
    });
  } catch (error) {
    // drift exits non-zero over drift (the process.exit stub throws
    // `__exit__`); anything else is a failure.
    const name = (error as { name?: string }).name;
    if (!(error instanceof Error) || (error.message !== '__exit__' && name !== 'CommanderError')) throw error;
  } finally {
    process.stdout.write = original;
  }
}

let exitSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  mockGetState.mockReset().mockResolvedValue(state());
  mockSaveState.mockReset().mockResolvedValue('"etag-2"');
  provider.readCurrentState.mockReset();
  provider.update.mockReset();
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => exitSpy.mockRestore());

const saved = (): ResourceState => mockSaveState.mock.calls[0]![2].resources['M']!;

describe('drift --accept of a declared property AWS removed (go-to-k/cdkd#9582)', () => {
  it('records the key as an accepted removal', async () => {
    provider.readCurrentState.mockResolvedValue({ ...base });
    await runDrift(['--accept', '--yes']);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    expect(saved().observedProperties).toEqual({ ...base });
    expect(saved().acceptedRemovedKeys).toEqual(['ApiKeyRequired']);
  });

  it('records it on a resource deployed without a snapshot', async () => {
    const bare = record();
    delete bare.observedProperties;
    mockGetState.mockResolvedValue({ ...state(), state: { ...state().state, resources: { M: bare } } });
    provider.readCurrentState.mockResolvedValue({ ...base });
    await runDrift(['--accept', '--yes']);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    expect(saved().acceptedRemovedKeys).toEqual(['ApiKeyRequired']);
  });

  it('records nothing for a changed value', async () => {
    provider.readCurrentState.mockResolvedValue({ ...base, ApiKeyRequired: false });
    await runDrift(['--accept', '--yes']);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    expect(saved().acceptedRemovedKeys).toBeUndefined();
  });
});
