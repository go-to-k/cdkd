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
const mockListStacks = vi.fn<() => Promise<Array<{ stackName: string; region?: string }>>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: mockListStacks,
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: vi.fn(async () => '"etag-2"'),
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


/**
 * go-to-k/cdkd#8452: `cdkd drift --revert` hands an `AWS::EC2::Instance`'s
 * `update()` the record template's `BlockDeviceMappings` and `LaunchTemplate`,
 * against which its DeleteOnTermination gate projects the read as the drift
 * comparison did; no other type gets them.
 */
import { createDriftCommand } from '../../../src/cli/commands/drift.js';

const INSTANCE = 'AWS::EC2::Instance';
const LT = { LaunchTemplateId: 'lt-0123456789abcdef0', Version: '1' };
const TEMPLATE_BDM = [{ DeviceName: '/dev/xvda', Ebs: { VolumeSize: 16, DeleteOnTermination: true } }];

function record(resourceType: string): ResourceState {
  return {
    physicalId: 'i-1',
    resourceType,
    properties: { ImageId: 'ami-1', BlockDeviceMappings: TEMPLATE_BDM, LaunchTemplate: LT, UserData: 'secret-ish' },
    // A sparse observed capture: the flag only.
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
    // go-to-k/cdkd#8845: the whole template, whose declared members are never cleared.
    ['AWS::KinesisFirehose::DeliveryStream', record('').properties, undefined],
    ['AWS::EC2::Volume', undefined, undefined],
  ])('%s', async (resourceType, expected, expectedImage) => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'i-1' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce({
      state: {
        version: 3,
        stackName: 'TestStack',
        region: 'us-east-1',
        resources: { Inst: record(resourceType) },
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
    // go-to-k/cdkd#8463: the recorded image, for the arming identity check.
    expect(context.revertRecordedImageId).toBe(expectedImage);
  });
});
