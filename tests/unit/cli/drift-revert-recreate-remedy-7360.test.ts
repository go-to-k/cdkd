import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { renderLikeLogger } from '../../render-like-logger.js';
import { revertReplacementRefusal } from '../../../src/provisioning/revert-no-replace.js';

/**
 * go-to-k/cdkd#7360: a resource `cdkd drift --revert` cannot put back in place
 * used to be pointed at `cdkd deploy --replace`. After a drift the template
 * still matches state, so that deploy plans NO_CHANGE and changes nothing. The
 * per-resource line and the run summary name a remedy that re-creates it.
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

const TYPE = 'AWS::SNS::Subscription';
const RECORDED = { TopicArn: 'arn:aws:sns:us-east-1:123456789012:t', Protocol: 'sqs', RawMessageDelivery: 'false' };
const DRIFTED = { ...RECORDED, RawMessageDelivery: 'true' };

const record: ResourceState = {
  physicalId: 'sub-1',
  resourceType: TYPE,
  properties: { ...RECORDED },
  observedProperties: { ...RECORDED },
};

function stateWith(r: ResourceState): { state: StackState; etag: string } {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: { Sub: r },
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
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

const REMEDY =
  're-create it by deploying the stack without it and then with it again (anything that references it has to come out with it), or by destroying and re-deploying the stack (which deletes every resource in the stack, with its data)';

describe('cdkd drift --revert names a remedy that re-creates an unrevertable resource (go-to-k/cdkd#7360)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockRegistryGetProvider.mockReset();
    errorSpy.mockReset();
    warnSpy.mockReset();
    infoSpy.mockReset();
    logLevel.current = 'info';
    mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockImplementation(async () => stateWith(record));
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.useRealTimers();
  });

  it('a provider refusal prints the re-create remedy on its line and in the summary, never deploy --replace', async () => {
    const update = vi.fn(async () => {
      throw revertReplacementRefusal(TYPE, 'Sub', 'Endpoint changed');
    });
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: vi.fn(async () => ({ ...DRIFTED })),
      update,
    });

    await runRevert();

    expect(update).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(2);
    const warnings = text(warnSpy);
    expect(warnings).toContain(
      `⊘ TestStack/Sub (${TYPE}): could not revert — ${TYPE} (Sub) cannot be updated in place: ` +
        'Endpoint changed, so reverting it would replace it, and a drift revert never replaces a ' +
        `resource. Nothing was changed; ${REMEDY}`
    );
    expect(warnings).toContain(
      '1 resource(s) cannot be reverted in place, and a deploy does not re-create them: after a drift ' +
        'the template still matches cdkd state, so a deploy (with or without --replace) leaves them ' +
        `unchanged. To put the cdkd-state values back into AWS, for each of them, ${REMEDY}.`
    );
    expect(warnings).not.toContain('cdkd deploy --replace');
    expect(warnings).not.toContain('re-deploy with');
    expect(warnings).not.toContain('re-deploy the stack with');
  });
});
