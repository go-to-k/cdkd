import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { renderLikeLogger } from '../../render-like-logger.js';

/**
 * go-to-k/cdkd#7292: `cdkd drift --revert` of a Batch job definition registers
 * a new revision. Its readers are not drifted, so the revert leaves them on
 * the revision recorded before it; the command names them and the deploy that
 * moves them.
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
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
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
  vi.fn<(stackName: string, region: string) => Promise<{ state: StackState; etag: string } | null>>();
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

const JD = 'AWS::Batch::JobDefinition';
const POLICY = 'AWS::IAM::Policy';
const BASE = 'arn:aws:batch:us-east-1:123456789012:job-definition/hunt-jd';
const JD_PROPS = { JobDefinitionName: 'hunt-jd', Type: 'container', Timeout: { AttemptDurationSeconds: 60 } };
const policyProps = (arn: string): Record<string, unknown> => ({
  PolicyName: 'pol',
  Roles: ['role'],
  PolicyDocument: { Statement: [{ Effect: 'Allow', Action: 'batch:SubmitJob', Resource: arn }] },
});

function stateOf(resources: Record<string, ResourceState>): { state: StackState; etag: string } {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources,
      outputs: { JobDefinitionArn: `${BASE}:3`, Other: 'plain' },
      exportNames: ['JobDefinitionArn'],
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

function resources(readerArn: string): Record<string, ResourceState> {
  return {
    Jd: {
      physicalId: 'hunt-jd',
      resourceType: JD,
      properties: { ...JD_PROPS },
      observedProperties: { ...JD_PROPS },
      attributes: { JobDefinitionArn: `${BASE}:3` },
      provisionedBy: 'sdk',
    },
    Pol: {
      physicalId: 'pol',
      resourceType: POLICY,
      properties: policyProps(readerArn),
      observedProperties: policyProps(readerArn),
      attributes: {},
      dependencies: ['Jd'],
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

describe('cdkd drift --revert of a job definition names the readers it leaves (#7292)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let jdReads: number;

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
    jdReads = 0;
    mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.useRealTimers();
  });

  function providers(readerArn: string): void {
    const jd = {
      // Drifted on the first read, reverted on the re-read.
      readCurrentState: vi.fn(async () =>
        jdReads++ === 0
          ? { ...JD_PROPS, Timeout: { AttemptDurationSeconds: 120 } }
          : { ...JD_PROPS }
      ),
      update: vi.fn(async () => ({
        physicalId: 'hunt-jd',
        wasReplaced: false,
        attributes: { JobDefinitionArn: `${BASE}:5` },
      })),
      create: vi.fn(),
      delete: vi.fn(),
    };
    const policy = {
      readCurrentState: vi.fn(async () => policyProps(readerArn)),
      update: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
    };
    mockRegistryGetProvider.mockImplementation((type: string) => (type === JD ? jd : policy));
  }

  it('warns naming the reader and the deploy that moves it', async () => {
    providers(`${BASE}:3`);
    mockGetState.mockImplementation(async () => stateOf(resources(`${BASE}:3`)));
    await runRevert();
    expect(text(infoSpy)).toContain('Revert summary: 1 reverted.');
    const saved = (mockSaveState.mock.calls[0] as unknown as [string, string, StackState])[2];
    expect(saved.resources['Jd']!.attributes?.['JobDefinitionArn']).toBe(`${BASE}:5`);
    // The recorded outputs follow the new revision.
    expect(saved.outputs).toEqual({ JobDefinitionArn: `${BASE}:5`, Other: 'plain' });
    const warned = text(warnSpy);
    expect(warned).toContain(
      'TestStack (us-east-1): reverting Jd gave it a new revision ARN or address, but Pol still reference the one recorded before'
    );
    expect(warned).toContain('cdkd deploy');
    expect(warned).toContain(
      'TestStack: the revert moved export JobDefinitionArn to the current physical id, revision or address'
    );
  });

  it('says nothing when no reader holds the previous revision', async () => {
    providers(`${BASE}:30`);
    mockGetState.mockImplementation(async () => stateOf(resources(`${BASE}:30`)));
    await runRevert();
    expect(text(infoSpy)).toContain('Revert summary: 1 reverted.');
    expect(text(warnSpy)).not.toContain('a new revision ARN or address');
  });

  it.each([
    ['the declared content', { Name: 'lt' }, { current: '3', earlier: ['1'] }],
    ['accepted content', { Name: 'accepted' }, { current: '3', earlier: [] }],
  ])('saves the launch template versions after a revert to %s (#9140)', async (_name, baseline, expected) => {
    const LT = 'AWS::EC2::LaunchTemplate';
    let reads = 0;
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: vi.fn(async () => (reads++ === 0 ? { Name: 'outside' } : baseline)),
      update: vi.fn(async () => ({
        physicalId: 'lt-1',
        wasReplaced: false,
        attributes: { LatestVersionNumber: '3' },
      })),
      create: vi.fn(),
      delete: vi.fn(),
    });
    mockGetState.mockImplementation(async () =>
      stateOf({
        Lt: {
          physicalId: 'lt-1',
          resourceType: LT,
          properties: { Name: 'lt' },
          observedProperties: baseline,
          attributes: { LatestVersionNumber: '1' },
          provisionedBy: 'sdk',
        },
      })
    );
    await runRevert();
    const saved = (mockSaveState.mock.calls[0] as unknown as [string, string, StackState])[2];
    expect(saved.resources['Lt']!.attributes).toEqual({ LatestVersionNumber: '3' });
    expect(saved.resources['Lt']!.sameContentVersions).toEqual({ LatestVersionNumber: expected });
  });
});
