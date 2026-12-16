import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: warnSpy, error: vi.fn() }),
  }),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

const ec2Send = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => {
  const ec2 = { send: ec2Send, config: { region: () => Promise.resolve('us-east-1') } };
  return {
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
    getAwsClients: () => ({ ec2, ec2SingleSend: ec2, cloudControl: ec2 }),
  };
});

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
 * go-to-k/cdkd#8463, end to end through `cdkd drift --revert` with the real
 * EC2 provider: the drift read's record of the volume at each device reaches
 * `update()` through every transform the revert applies to the read (the
 * comparison, the merge, the scalar conversion), so a template listing its
 * devices in another order and declaring fewer members has its root's `true`
 * set back on the volume the read found, and not once that volume is gone.
 */
import {
  DescribeImagesCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  ModifyInstanceAttributeCommand,
} from '@aws-sdk/client-ec2';
import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { forgetDetectedInstanceVolumes } from '../../../src/provisioning/providers/ec2/instance-volume-identity.js';

const AMI = 'ami-0123456789abcdef0';
const TEMPLATE_BDM = [
  { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, VolumeType: 'gp2', DeleteOnTermination: false } },
  { DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8, VolumeType: 'gp3', DeleteOnTermination: true } },
];
const VOLUMES: Record<string, Record<string, unknown>> = {
  'vol-root': { VolumeType: 'gp3', Size: 8, Iops: 3000, Throughput: 125, Encrypted: false, SnapshotId: 'snap-0aaaaaaaaaaaaaaaa' },
  'vol-data': { VolumeType: 'gp2', Size: 1, Iops: 100, Encrypted: false, SnapshotId: '' },
  'vol-new': { VolumeType: 'gp3', Size: 8, Iops: 3000, Throughput: 125, Encrypted: false, SnapshotId: 'snap-0aaaaaaaaaaaaaaaa' },
};

/** Each DescribeInstances answers the next queued root volume, then the last one. */
let roots: string[];

function instance(root: string): Record<string, unknown> {
  return {
    InstanceId: 'i-1',
    ImageId: AMI,
    State: { Name: 'running' },
    RootDeviceType: 'ebs',
    BlockDeviceMappings: [
      { DeviceName: '/dev/xvda', Ebs: { VolumeId: root, DeleteOnTermination: false } },
      { DeviceName: '/dev/sdb', Ebs: { VolumeId: 'vol-data', DeleteOnTermination: true } },
    ],
  };
}

function installEc2(): void {
  ec2Send.mockImplementation(async (command: unknown) => {
    if (command instanceof DescribeInstancesCommand) {
      const root = roots.length > 1 ? roots.shift()! : roots[0]!;
      return { Reservations: [{ Instances: [instance(root)] }] };
    }
    if (command instanceof DescribeVolumesCommand) {
      const ids = (command.input.VolumeIds ?? []) as string[];
      return { Volumes: ids.map((VolumeId) => ({ VolumeId, ...VOLUMES[VolumeId] })) };
    }
    if (command instanceof DescribeImagesCommand) {
      return {
        Images: [
          {
            ImageId: AMI,
            BlockDeviceMappings: [
              { DeviceName: '/dev/xvda', Ebs: { VolumeType: 'gp3', VolumeSize: 8, SnapshotId: 'snap-0aaaaaaaaaaaaaaaa' } },
            ],
          },
        ],
      };
    }
    return {};
  });
}

function record(): ResourceState {
  return {
    physicalId: 'i-1',
    resourceType: 'AWS::EC2::Instance',
    properties: { ImageId: AMI, BlockDeviceMappings: TEMPLATE_BDM },
    observedProperties: { ImageId: AMI, BlockDeviceMappings: TEMPLATE_BDM },
  } as ResourceState;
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

function blockDeviceWrites(): unknown[] {
  return ec2Send.mock.calls
    .map((c) => c[0])
    .filter((c): c is ModifyInstanceAttributeCommand => c instanceof ModifyInstanceAttributeCommand)
    .map((c) => c.input.BlockDeviceMappings)
    .filter((m) => m !== undefined);
}

describe('cdkd drift --revert arms DeleteOnTermination on the volume the drift read found (go-to-k/cdkd#8463)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockRegistryGetProvider.mockReset();
    ec2Send.mockReset();
    warnSpy.mockClear();
    forgetDetectedInstanceVolumes();
    installEc2();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
    mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValue({
      state: {
        version: 3,
        stackName: 'TestStack',
        region: 'us-east-1',
        resources: { Inst: record() },
        outputs: {},
        lastModified: 0,
      } as StackState,
      etag: '"etag-1"',
    });
    const provider = new EC2Provider();
    mockRegistryGetProvider.mockReturnValue(provider);
  });
  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('sets the root back to true and clears /dev/sdb when the root is still the read one', async () => {
    roots = ['vol-root'];
    await runRevert();
    expect(blockDeviceWrites()).toEqual([
      [
        { DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: false } },
        { DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: true } },
      ],
    ]);
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('was not set to true');
  });

  it('withholds the root once another volume is attached there after the drift read', async () => {
    // The drift read finds vol-root; every later read finds vol-new.
    roots = ['vol-root', 'vol-new'];
    await runRevert();
    expect(blockDeviceWrites()).toEqual([[{ DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: false } }]]);
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      '/dev/xvda now holds vol-new, not vol-root'
    );
  });
});
