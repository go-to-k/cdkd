import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => ({
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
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
const mockSaveState = vi.fn<(s: string, r: string, state: StackState) => Promise<string>>(async () => '"etag-2"');
const mockListStacks = vi.fn<() => Promise<Array<{ stackName: string; region?: string }>>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: mockListStacks,
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: mockSaveState,
  })),
}));

vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    releaseLock: vi.fn(async () => undefined),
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

const INSTANCE = 'AWS::EC2::Instance';
const LT = { LaunchTemplateId: 'lt-0123456789abcdef0', Version: '1' };
const TEMPLATE_BDM = [{ DeviceName: '/dev/xvda', Ebs: { VolumeSize: 16, DeleteOnTermination: true } }];

const REPLICAS = [{ Region: 'eu-west-1', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: '***' } }];

function record(resourceType: string, unsettled?: string[]): ResourceState {
  return {
    ...(unsettled && { unsettledProperties: unsettled }),
    physicalId: 'i-1',
    resourceType,
    properties: { ImageId: 'ami-1', BlockDeviceMappings: TEMPLATE_BDM, LaunchTemplate: LT, UserData: 'secret-ish', Replicas: REPLICAS, StageName: 'live' },
    observedProperties: {
      ImageId: 'ami-1',
      BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: true } }],
      UserData: 'secret-ish',
    },
  };
}

async function runRevert(): Promise<void> {
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--revert', '--yes'], { from: 'user' });
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
}

describe('cdkd drift --revert threads the instance template to update() (go-to-k/cdkd#8452)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockRegistryGetProvider.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });
  afterEach(() => {
    exitSpy.mockRestore();
  });

  it.each([
    [INSTANCE, { BlockDeviceMappings: TEMPLATE_BDM, LaunchTemplate: LT }, 'ami-1'],
    ['AWS::KinesisFirehose::DeliveryStream', record('').properties, undefined],
    ['AWS::DynamoDB::GlobalTable', { Replicas: REPLICAS }, undefined],
    ['AWS::DynamoDB::GlobalTable', undefined, undefined, ['Replicas']],
    ['AWS::ApiGateway::Deployment', { StageName: 'live' }, undefined],
    ['AWS::EC2::Volume', undefined, undefined],
  ])('%s', async (resourceType, expected, expectedImage, unsettled?: string[]) => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'i-1' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce({
      state: {
        version: 3,
        stackName: 'TestStack',
        region: 'us-east-1',
        resources: { Inst: record(resourceType, unsettled) },
        outputs: {},
        lastModified: 0,
      } as StackState,
      etag: '"etag-1"',
    });
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        ImageId: 'ami-1',
        BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: false } }],
        UserData: 'secret-ish',
      }),
      update,
    });

    await runRevert();

    expect(update).toHaveBeenCalledTimes(1);
    const context = update.mock.calls[0]![5] as {
      revertTemplateProperties?: unknown;
      revertRecordedImageId?: unknown;
    };
    expect(context.revertTemplateProperties).toEqual(expected);
    expect(context.revertRecordedImageId).toBe(expectedImage);
  });

  // A revert cannot see there what a failed deploy added, so the next deploy takes it out.
  it.each([
    ['AWS::ApiGateway::Deployment', 'StageDescription', 'StageDescription.Variables'],
    ['AWS::RTBFabric::Link', 'ModuleConfigurationList', 'ModuleConfigurationList'],
  ])('%s keeps the unsettled %s and the names a failed deploy added', async (resourceType, name, path) => {
    mockSaveState.mockClear();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    const resource = {
      physicalId: 'i-1',
      resourceType,
      properties: { Description: 'x', Other: 'o' },
      observedProperties: { Description: 'x', Other: 'o' },
      unsettledProperties: ['Description', name],
      unsettledItems: { [path]: ['added'] },
    } as unknown as ResourceState;
    mockGetState.mockResolvedValueOnce({
      state: { version: 3, stackName: 'TestStack', region: 'us-east-1', resources: { Inst: resource }, outputs: {}, lastModified: 0 } as StackState,
      etag: '"etag-1"',
    });
    let live = 'by hand';
    const update = vi.fn(async () => {
      live = 'x';
      return { physicalId: 'i-1' };
    });
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => ({ Description: live, Other: 'o' }), update });
    await runRevert();
    expect(update).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls.at(-1)![2].resources['Inst']!;
    expect([saved.unsettledProperties, saved.unsettledItems]).toEqual([[name], { [path]: ['added'] }]);
  });
});
