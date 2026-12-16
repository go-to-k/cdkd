import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DescribeImagesCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
} from '@aws-sdk/client-ec2';

/**
 * go-to-k/cdkd#8444: the drift comparison drops an instance's undeclared,
 * launch-valued EBS members from the READ side. `cdkd drift --accept` must
 * still record the raw read, so the recorded baseline keeps every member AWS
 * holds: a later revert pairs a DeleteOnTermination-only change against it,
 * and an accepted io2 volume compares clean afterwards.
 */

vi.mock('../../../src/cli/commands/drift/revert-verify.js', () => ({
  verifyRevertedStack: vi.fn(async () => ({ notApplied: 0, unverified: 0 })),
}));
import type { ResourceState, StackState } from '../../../src/types/state.js';

const { mockSend, warnSpy, infoSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  warnSpy: vi.fn(),
  infoSpy: vi.fn(),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: infoSpy,
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    reserveStdoutForPayload: vi.fn(),
    getLogger: () => ({
      setLevel: vi.fn(),
      getLevel: () => 'info',
      debug: vi.fn(),
      info: infoSpy,
      warn: warnSpy,
      error: vi.fn(),
      child: () => child,
    }),
  };
});

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => {
    const client = { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } };
    return { ec2: client, cloudControl: client };
  },
}));

const mockGetState =
  vi.fn<(stackName: string, region: string) => Promise<{ state: StackState; etag: string } | null>>();
const mockSaveState = vi.fn<() => Promise<string>>();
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
    releaseLock: vi.fn(async () => undefined),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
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

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { blockDeviceMappingsDifferOnlyInDeleteOnTermination } from '../../../src/analyzer/replacement-rules/predicates.js';
import { planDeleteOnTerminationFlips } from '../../../src/provisioning/providers/ec2/instance-delete-on-termination.js';

const TYPE = 'AWS::EC2::Instance';
const AMI = 'ami-0123456789abcdef0';

/** One live data volume at /dev/sdb, plus the AL2023 AMI's root-only mapping. */
function liveVolume(volume: Record<string, unknown>, dot: boolean): void {
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof DescribeInstancesCommand) {
      return Promise.resolve({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-1',
                ImageId: AMI,
                State: { Name: 'running' },
                BlockDeviceMappings: [
                  { DeviceName: '/dev/sdb', Ebs: { VolumeId: 'vol-b', DeleteOnTermination: dot } },
                ],
              },
            ],
          },
        ],
      });
    }
    if (command instanceof DescribeVolumesCommand) {
      return Promise.resolve({ Volumes: [{ VolumeId: 'vol-b', ...volume }] });
    }
    if (command instanceof DescribeImagesCommand) {
      return Promise.resolve({
        Images: [
          {
            ImageId: AMI,
            BlockDeviceMappings: [
              { DeviceName: '/dev/xvda', Ebs: { VolumeType: 'gp3', VolumeSize: 8, SnapshotId: 'snap-0aaaaaaaaaaaaaaaa' } },
            ],
          },
        ],
      });
    }
    return Promise.resolve({});
  });
}

function record(properties: Record<string, unknown>): ResourceState {
  return { resourceType: TYPE, physicalId: 'i-1', properties, attributes: {} } as unknown as ResourceState;
}

async function acceptAndRead(resource: ResourceState): Promise<ResourceState> {
  mockGetState.mockResolvedValue({
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: { Inst: resource },
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  });
  const cmd = createDriftCommand();
  cmd.exitOverride();
  let error: unknown;
  await cmd.parseAsync(['TestStack', '--accept', '--yes'], { from: 'user' }).catch((e: unknown) => {
    error = e;
  });
  // Drift exits through commander with the drift status; anything else is a failure.
  if (error !== undefined) expect(String((error as { code?: unknown }).code ?? error)).toMatch(/exit|^commander\./);
  const lines = [...warnSpy.mock.calls, ...infoSpy.mock.calls].map((c) => String(c[0]));
  expect(lines.filter((l) => l.includes('was NOT recorded'))).toEqual([]);
  expect(lines.some((l) => l.includes('accepted drift on 1 resource(s)'))).toBe(true);
  const call = mockSaveState.mock.calls.at(-1) as unknown as [string, string, StackState] | undefined;
  expect(call).toBeDefined();
  return call![2].resources['Inst']!;
}

async function driftPaths(resource: ResourceState, provider: EC2Provider): Promise<string[]> {
  const aws = (await provider.readCurrentState('i-1', 'Inst', TYPE, resource.properties)) as Record<string, unknown>;
  const changes = await computeDriftChanges({
    resource,
    logicalId: 'Inst',
    provider,
    comparisonBaseline: resource.observedProperties ?? resource.properties,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
  });
  return changes.map((c) => c.path);
}

const GP2_50 = { VolumeType: 'gp2', Size: 50, Iops: 150, Encrypted: false, SnapshotId: '' };

describe('drift --accept on a template-baseline instance records the raw read (go-to-k/cdkd#8444)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    mockSaveState.mockReset();
    warnSpy.mockReset();
    infoSpy.mockReset();
    mockSaveState.mockResolvedValue('"etag-2"');
    mockRegistryGetProvider.mockReset();
    mockRegistryGetProvider.mockImplementation(() => provider);
  });
  let provider = new EC2Provider();

  it('an accepted io2 change keeps every member and then compares clean', async () => {
    provider = new EC2Provider();
    const properties = { ImageId: AMI, BlockDeviceMappings: [{ DeviceName: '/dev/sdb', Ebs: { VolumeSize: 50 } }] };
    const io2 = { ...GP2_50, VolumeType: 'io2' };
    liveVolume(io2, true);
    await expect(driftPaths(record(properties), provider)).resolves.toEqual(['BlockDeviceMappings']);
    const saved = await acceptAndRead(record(properties));
    expect(saved.observedProperties?.['BlockDeviceMappings']).toEqual([
      {
        DeviceName: '/dev/sdb',
        Ebs: { DeleteOnTermination: true, VolumeType: 'io2', VolumeSize: 50, Iops: 150, Encrypted: false, SnapshotId: '' },
      },
    ]);
    liveVolume(io2, true);
    await expect(driftPaths(saved, provider)).resolves.toEqual([]);
  });

  it('an accepted DeleteOnTermination false is restored by a later revert of an out-of-band true', async () => {
    provider = new EC2Provider();
    const properties = {
      ImageId: AMI,
      BlockDeviceMappings: [{ DeviceName: '/dev/sdb', Ebs: { VolumeSize: 50, DeleteOnTermination: true } }],
    };
    liveVolume(GP2_50, false);
    const saved = await acceptAndRead(record(properties));
    const recorded = saved.observedProperties?.['BlockDeviceMappings'] as unknown[];
    // Later flipped back to true out of band: the revert's desired side is the record.
    liveVolume(GP2_50, true);
    const aws = (await provider.readCurrentState('i-1', 'Inst', TYPE, properties)) as Record<string, unknown>;
    const desired = (await provider.canonicalizeDriftPair(TYPE, { BlockDeviceMappings: recorded }, aws, properties))
      .baseline['BlockDeviceMappings'] as unknown[];
    const live = aws['BlockDeviceMappings'] as unknown[];
    expect(blockDeviceMappingsDifferOnlyInDeleteOnTermination(live, desired)).toBe(true);
    expect(
      planDeleteOnTerminationFlips(desired, live, { desiredFromAwsReadback: true } as never, {
        logicalId: 'Inst',
        physicalId: 'i-1',
        resourceType: TYPE,
        warn: () => undefined,
      })
    ).toEqual([{ DeviceName: '/dev/sdb', DeleteOnTermination: false }]);
    // The SDK update's own planner, as `drift --revert` calls it.
    const plan = provider.planInstanceMemberUpdates(
      'Inst',
      'i-1',
      TYPE,
      { ...aws, BlockDeviceMappings: desired },
      aws,
      { desiredFromAwsReadback: true, changedProperties: new Set(['BlockDeviceMappings']) } as never
    );
    expect(plan.deleteOnTermination).toEqual([{ DeviceName: '/dev/sdb', DeleteOnTermination: false }]);
  });
});
