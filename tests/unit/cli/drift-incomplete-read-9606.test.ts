import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#9606: a read AWS answered without a required property is not compared, and neither
// --accept nor --revert acts on it.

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
    getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }),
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
import { IncompleteReadError } from '../../../src/types/resource.js';

const base = { ReplicationGroupId: 'rg-1', ReplicationGroupDescription: 'd', Port: 6379 };
const record = (): ResourceState =>
  ({
    physicalId: 'rg-1',
    resourceType: 'AWS::ElastiCache::ReplicationGroup',
    provisionedBy: 'cc-api',
    properties: { ReplicationGroupDescription: 'd', Port: 6379 },
    observedProperties: { ...base },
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

async function runDrift(args: string[]): Promise<string> {
  let printed = '';
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => {
    printed += String(chunk);
    return true;
  }) as typeof process.stdout.write;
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
  return printed;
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

describe('a read AWS answered without a required property (go-to-k/cdkd#9606)', () => {
  beforeEach(() => {
    provider.readCurrentState.mockRejectedValue(
      new IncompleteReadError('AWS::ElastiCache::ReplicationGroup', ['ReplicationGroupDescription'])
    );
  });

  it('is reported as not compared, and says what to do', async () => {
    const printed = await runDrift([]);
    expect(printed).toContain(
      'M (AWS::ElastiCache::ReplicationGroup) — AWS returned it without ReplicationGroupDescription'
    );
    expect(printed).toContain('run again when the modification has ended');
    expect(printed).not.toContain('Port');
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('has a cause of its own under --json', async () => {
    const payload = JSON.stringify(JSON.parse(await runDrift(['--json'])));
    expect(payload).toContain(
      '"notCompared":[{"logicalId":"M","type":"AWS::ElastiCache::ReplicationGroup","referencesUnresolved":false,"cause":"incompleteRead"}]'
    );
    expect(payload).toContain('"drifted":[]');
  });

  it('is left alone by --accept and --revert', async () => {
    await runDrift(['--accept', '--yes']);
    await runDrift(['--revert', '--yes']);
    expect(mockSaveState).not.toHaveBeenCalled();
    expect(provider.update).not.toHaveBeenCalled();
  });

  it('does not count toward the five failures that stop reading a stack', async () => {
    const ids = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
    const { state: one, etag } = state();
    mockGetState.mockResolvedValue({
      state: { ...one, resources: Object.fromEntries(ids.map((id) => [id, record()])) },
      etag,
    });
    await runDrift([]);
    expect(provider.readCurrentState).toHaveBeenCalledTimes(ids.length);
  });
});

describe('a baseline an earlier version accepted from such a read (go-to-k/cdkd#9606)', () => {
  beforeEach(() => {
    const { state: one, etag } = state();
    const bad = {
      ...record(),
      observedProperties: { ReplicationGroupId: 'rg-1' },
      ccUnsetKeysAtCapture: ['ClusterMode'],
    } as ResourceState;
    mockGetState.mockResolvedValue({ state: { ...one, resources: { M: bad } }, etag });
  });

  it('is not compared: the template is, and drift names the missing baseline', async () => {
    provider.readCurrentState.mockResolvedValue({ ...base, ClusterMode: 'disabled' });
    const printed = await runDrift(['--json']);
    expect(printed).toContain('"captureMissed"');
    expect(printed).not.toContain('ClusterMode');
  });

  it('still reports a change to a property the template sets', async () => {
    provider.readCurrentState.mockResolvedValue({ ...base, Port: 6380 });
    expect(await runDrift([])).toMatch(/Port/);
  });
});
