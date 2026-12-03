import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#7619: a destroy-then-create replacement deleted the old
 * resource and only then reached the replacement create's pre-flight refusal,
 * leaving NO resource where the refusal should have changed nothing.
 * `--recreate-via-sdk-provider <id> --force-stateful-recreation` on a Kinesis
 * stream whose template is PROVISIONED without ShardCount (which
 * CloudFormation fails, A/B on the issue) did exactly that. Both
 * destroy-then-create arms now run the provider's `refuseCreate` first.
 */

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-kinesis', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-kinesis')>(
    '@aws-sdk/client-kinesis'
  );
  return {
    ...actual,
    KinesisClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

const stubLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => stubLogger,
};
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => stubLogger,
  Logger: class {},
  LogLevel: { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 },
}));

import { KinesisStreamProvider } from '../../../src/provisioning/providers/kinesis-provider.js';
import { recreateDestroyThenCreate } from '../../../src/deployment/deploy-engine/update-replace/recreate.js';
import { replaceDeleteFirstAndRecreate } from '../../../src/deployment/deploy-engine/replacement/delete-first.js';
import { SecretsRunState } from '../../../src/deployment/deploy-engine/masking.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::Kinesis::Stream';
const LOGICAL_ID = 'Stream';
/** The template the replacement creates from: PROVISIONED (by default), no ShardCount. */
const REFUSED_PROPS = { Name: 'mystream' };

const RECORD = {
  physicalId: 'mystream',
  resourceType: TYPE,
  properties: { Name: 'mystream', ShardCount: 2 },
  attributes: {},
} as unknown as ResourceState;

function makeDeps() {
  const secretsRun = new SecretsRunState();
  const deps = {
    stackRegion: 'us-east-1',
    options: { forceStatefulRecreation: true },
    logger: stubLogger,
    secretsRun: () => secretsRun,
    providerRegistry: () => ({ getProvider: () => new KinesisStreamProvider() }),
  };
  const engine = {
    stackRegion: 'us-east-1',
    options: { forceStatefulRecreation: true },
    logger: stubLogger,
    secretsRun,
    replacementRun: { retainedOldOnReplacement: new Set() },
    replacementDeps: () => deps,
    providerRegistry: { getProvider: () => new KinesisStreamProvider() },
  };
  return { deps, engine };
}

describe('a destroy-then-create replacement refuses the create before the delete (#7619)', () => {
  let oldDelete: ReturnType<typeof vi.fn>;
  let oldDeleteProvider: ResourceProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockReset();
    mockSend.mockResolvedValue({});
    oldDelete = vi.fn().mockResolvedValue(undefined);
    oldDeleteProvider = {
      create: vi.fn(),
      update: vi.fn(),
      delete: oldDelete,
    } as unknown as ResourceProvider;
  });

  it('--recreate-via-sdk-provider: refused, the old stream is never deleted', async () => {
    const { engine } = makeDeps();
    await expect(
      recreateDestroyThenCreate(engine as never, {
        currentResource: RECORD,
        equalIdIsSameResource: true,
        logicalId: LOGICAL_ID,
        noEchoDeleteValues: undefined,
        oldDeleteProvider,
        oldDeleteRoute: { provider: oldDeleteProvider, provisionedBy: 'sdk' },
        oldResourceType: TYPE,
        replaceDecision: { provider: new KinesisStreamProvider(), provisionedBy: 'sdk' },
        replaceProps: REFUSED_PROPS,
        replaceProvider: new KinesisStreamProvider(),
        resolvedProps: REFUSED_PROPS,
        resourceType: TYPE,
        stackName: 'MyStack',
        updateReplacePolicy: undefined,
        updateSecrets: new Map(),
        recreateViaCcApi: false,
      } as never)
    ).rejects.toThrow(/declares a PROVISIONED stream without ShardCount/);
    expect(oldDelete).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('the delete-first arm: refused, the old stream is never deleted', async () => {
    const { deps } = makeDeps();
    await expect(
      replaceDeleteFirstAndRecreate(
        { retainedOldOnReplacement: new Set() } as never,
        deps as never,
        LOGICAL_ID,
        TYPE,
        TYPE,
        RECORD,
        oldDeleteProvider,
        new KinesisStreamProvider(),
        REFUSED_PROPS,
        new Map(),
        undefined,
        'sdk'
      )
    ).rejects.toThrow(/declares a PROVISIONED stream without ShardCount/);
    expect(oldDelete).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('a template the create accepts still deletes the old stream first', async () => {
    const { engine } = makeDeps();
    // The create after the delete is not under test; let it fail fast.
    mockSend.mockRejectedValue(new Error('stop after the delete'));
    await recreateDestroyThenCreate(engine as never, {
      currentResource: RECORD,
      equalIdIsSameResource: true,
      logicalId: LOGICAL_ID,
      noEchoDeleteValues: undefined,
      oldDeleteProvider,
      oldDeleteRoute: { provider: oldDeleteProvider, provisionedBy: 'sdk' },
      oldResourceType: TYPE,
      replaceDecision: { provider: new KinesisStreamProvider(), provisionedBy: 'sdk' },
      replaceProps: { ...REFUSED_PROPS, ShardCount: 2 },
      replaceProvider: new KinesisStreamProvider(),
      resolvedProps: { ...REFUSED_PROPS, ShardCount: 2 },
      resourceType: TYPE,
      stackName: 'MyStack',
      updateReplacePolicy: undefined,
      updateSecrets: new Map(),
      recreateViaCcApi: false,
    } as never).catch(() => undefined);
    expect(oldDelete).toHaveBeenCalledTimes(1);
  });
});
