import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { renderLikeLogger } from '../../render-like-logger.js';

/**
 * go-to-k/cdkd#7673 (recurrence of #7292): `cdkd drift --revert` of a
 * DynamoDB table whose stream was turned off out of band turns it back on,
 * which mints a new stream ARN while AWS keeps the old stream disabled. The
 * revert records the new ARN; the event source mapping and the policy still
 * name the old one, so the command names them and the deploy that moves them.
 */

const errorSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());
// A level the mocked logger honors, so the re-read's held-back lines are
// observable: `warn` / `info` below `error` are dropped, as the real one does.
const logLevel = vi.hoisted(() => ({ current: 'info' as string }));

vi.mock('../../../src/utils/logger.js', () => ({
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: (level: string) => {
      logLevel.current = level;
    },
    getLevel: () => logLevel.current,
    debug: vi.fn(),
    info: (...args: unknown[]) => {
      if (logLevel.current !== 'error') infoSpy(...args);
    },
    warn: (...args: unknown[]) => {
      if (logLevel.current !== 'error') warnSpy(...args);
    },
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
  getAwsClients: () => ({}),
}));

const mockGetState =
  vi.fn<
    (stackName: string, region: string) => Promise<{ state: StackState; etag: string } | null>
  >();
const mockListStacks = vi.fn<() => Promise<Array<{ stackName: string; region?: string }>>>();
const mockSaveState = vi.fn(async () => '"etag-2"');
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: mockListStacks,
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: mockSaveState,
  })),
}));

const lockEvents = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => {
      lockEvents.push('acquire');
      return true;
    }),
    releaseLock: vi.fn(async () => {
      lockEvents.push('release');
    }),
  })),
}));

const mockRegistryGetProvider = vi.fn<(resourceType: string) => unknown>();
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: mockRegistryGetProvider,
    getProviderFor: (input: { resourceType: string }) => ({
      provider: mockRegistryGetProvider(input.resourceType),
      provisionedBy: 'sdk',
    }),
    shouldSkipResource: () => false,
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

const TABLE = 'AWS::DynamoDB::Table';
const ESM = 'AWS::Lambda::EventSourceMapping';
const POLICY = 'AWS::IAM::Policy';
const ARN = 'arn:aws:dynamodb:us-east-1:123456789012:table/hunt-tbl';
const OLD = `${ARN}/stream/2026-12-04T11:20:21.251`;
const NEW = `${ARN}/stream/2026-12-04T11:27:55.377`;
const STREAM = { StreamViewType: 'NEW_AND_OLD_IMAGES' };
const TABLE_PROPS = { TableName: 'hunt-tbl', StreamSpecification: STREAM };
const esmProps = (stream: string): Record<string, unknown> => ({
  FunctionName: 'fn',
  EventSourceArn: stream,
  StartingPosition: 'LATEST',
});
const policyProps = (stream: string): Record<string, unknown> => ({
  PolicyName: 'pol',
  Roles: ['role'],
  PolicyDocument: {
    Statement: [{ Effect: 'Allow', Action: 'dynamodb:GetRecords', Resource: stream }],
  },
});

function stateOf(resources: Record<string, ResourceState>): {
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

function resources(readerStream: string): Record<string, ResourceState> {
  return {
    Tbl: {
      physicalId: 'hunt-tbl',
      resourceType: TABLE,
      properties: { ...TABLE_PROPS },
      observedProperties: { ...TABLE_PROPS },
      attributes: { Arn: ARN, StreamArn: OLD },
      provisionedBy: 'sdk',
    },
    Esm: {
      physicalId: 'uuid-1',
      resourceType: ESM,
      properties: esmProps(readerStream),
      observedProperties: esmProps(readerStream),
      attributes: {},
      dependencies: ['Tbl'],
      provisionedBy: 'sdk',
    },
    Pol: {
      physicalId: 'pol',
      resourceType: POLICY,
      properties: policyProps(readerStream),
      observedProperties: policyProps(readerStream),
      attributes: {},
      dependencies: ['Tbl'],
      provisionedBy: 'sdk',
    },
  };
}

async function runRevert(): Promise<void> {
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    const done = cmd
      .parseAsync(['TestStack', '--revert', '--yes'], { from: 'user' })
      .catch(() => undefined);
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(5_000);
    await done;
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
}

const text = (spy: ReturnType<typeof vi.fn>): string =>
  spy.mock.calls.map((c) => renderLikeLogger(c)).join('\n');

describe('cdkd drift --revert of a disabled DynamoDB stream names its readers (#7673)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let tableReads: number;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockRegistryGetProvider.mockReset();
    mockSaveState.mockClear();
    errorSpy.mockReset();
    warnSpy.mockReset();
    infoSpy.mockReset();
    lockEvents.length = 0;
    logLevel.current = 'info';
    tableReads = 0;
    mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.useRealTimers();
  });

  function providers(readerStream: string): void {
    const table = {
      // The stream is off on the first read, back on after the revert.
      readCurrentState: vi.fn(async () =>
        tableReads++ === 0 ? { TableName: 'hunt-tbl' } : { ...TABLE_PROPS }
      ),
      update: vi.fn(async () => ({
        physicalId: 'hunt-tbl',
        wasReplaced: false,
        attributes: { Arn: ARN, StreamArn: NEW },
      })),
      create: vi.fn(),
      delete: vi.fn(),
    };
    const reader = (props: Record<string, unknown>): Record<string, unknown> => ({
      readCurrentState: vi.fn(async () => props),
      update: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
    });
    const esm = reader(esmProps(readerStream));
    const policy = reader(policyProps(readerStream));
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === TABLE ? table : type === ESM ? esm : policy
    );
  }

  it('warns naming the mapping, the policy and the deploy that moves them', async () => {
    providers(OLD);
    mockGetState.mockImplementation(async () => stateOf(resources(OLD)));
    await runRevert();
    expect(text(infoSpy)).toContain('Revert summary: 1 reverted.');
    const saved = (mockSaveState.mock.calls[0] as unknown as [string, string, StackState])[2];
    expect(saved.resources['Tbl']!.attributes?.['StreamArn']).toBe(NEW);
    // The readers' records are left as AWS holds them, on the old stream.
    expect(saved.resources['Esm']!.properties['EventSourceArn']).toBe(OLD);
    const warned = text(warnSpy);
    expect(warned).toContain(
      'TestStack (us-east-1): reverting Tbl gave it a new revision ARN or address, but Esm, Pol still reference the one recorded before'
    );
    expect(warned).toContain('cdkd deploy');
  });

  it('says nothing when no reader holds the previous stream', async () => {
    providers(`${ARN}/stream/2026-01-01T00:00:00.000`);
    mockGetState.mockImplementation(async () =>
      stateOf(resources(`${ARN}/stream/2026-01-01T00:00:00.000`))
    );
    await runRevert();
    expect(text(infoSpy)).toContain('Revert summary: 1 reverted.');
    expect(text(warnSpy)).not.toContain('a new revision ARN or address');
  });
});
