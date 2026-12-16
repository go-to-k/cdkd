import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DescribeImagesCommand,
  DescribeInstancesCommand,
  DescribeSnapshotsCommand,
  DescribeVolumesCommand,
} from '@aws-sdk/client-ec2';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => {
    const client = { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } };
    return { ec2: client, cloudControl: client };
  },
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { INSTANCE_EBS_COMPLETION } from '../../../src/provisioning/providers/ec2/instance-drift-ebs.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::EC2::Instance';
const AMI = 'ami-0123456789abcdef0';
const AMI_SNAPSHOT = 'snap-0aaaaaaaaaaaaaaaa';
const KEY = 'arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000000';

/** The AL2023 AMI's mapping (DescribeImages, us-east-1). */
const AMI_ROOT = {
  DeleteOnTermination: true,
  Iops: 3000,
  SnapshotId: AMI_SNAPSHOT,
  VolumeSize: 8,
  VolumeType: 'gp3',
  Throughput: 125,
  Encrypted: false,
};

/** One live device: the DescribeInstances `DeleteOnTermination` and the DescribeVolumes volume. */
interface LiveDevice {
  device: string;
  dot: boolean;
  volume: Record<string, unknown>;
}

/**
 * go-to-k/cdkd#8444: what each launch request returned, measured us-east-1
 * (2026-12-16) with RunInstances on the AL2023 AMI. `declared` is the
 * mapping the request sent; `live` the volume DescribeVolumes returned.
 */
const MEASURED: ReadonlyArray<{ label: string; declared: Record<string, unknown>; live: LiveDevice }> = [
  {
    label: 'gp2 root, 8 GiB',
    declared: { DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8, VolumeType: 'gp2' } },
    live: {
      device: '/dev/xvda',
      dot: true,
      volume: { VolumeType: 'gp2', Size: 8, Iops: 100, Encrypted: false, SnapshotId: AMI_SNAPSHOT },
    },
  },
  {
    label: 'root declaring only its size',
    declared: { DeviceName: '/dev/xvda', Ebs: { VolumeSize: 10 } },
    live: {
      device: '/dev/xvda',
      dot: true,
      volume: {
        VolumeType: 'gp3',
        Size: 10,
        Iops: 3000,
        Throughput: 125,
        Encrypted: false,
        SnapshotId: AMI_SNAPSHOT,
      },
    },
  },
  {
    label: 'root declaring only its type',
    declared: { DeviceName: '/dev/xvda', Ebs: { VolumeType: 'gp2' } },
    live: {
      device: '/dev/xvda',
      dot: true,
      volume: { VolumeType: 'gp2', Size: 8, Iops: 100, Encrypted: false, SnapshotId: AMI_SNAPSHOT },
    },
  },
  {
    label: 'CDK root (gp3, size, DeleteOnTermination)',
    declared: {
      DeviceName: '/dev/xvda',
      Ebs: { DeleteOnTermination: true, VolumeType: 'gp3', VolumeSize: 8 },
    },
    live: {
      device: '/dev/xvda',
      dot: true,
      volume: {
        VolumeType: 'gp3',
        Size: 8,
        Iops: 3000,
        Throughput: 125,
        Encrypted: false,
        SnapshotId: AMI_SNAPSHOT,
      },
    },
  },
  {
    label: 'new volume declaring only its size',
    declared: { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1 } },
    live: {
      device: '/dev/sdb',
      dot: true,
      volume: { VolumeType: 'gp2', Size: 1, Iops: 100, Encrypted: false, SnapshotId: '' },
    },
  },
  {
    label: 'gp3, 1 GiB',
    declared: { DeviceName: '/dev/sdc', Ebs: { VolumeSize: 1, VolumeType: 'gp3' } },
    live: {
      device: '/dev/sdc',
      dot: true,
      volume: {
        VolumeType: 'gp3',
        Size: 1,
        Iops: 3000,
        Throughput: 125,
        Encrypted: false,
        SnapshotId: '',
      },
    },
  },
  ...(['st1', 'sc1'] as const).map((type) => ({
    label: `${type}, 125 GiB`,
    declared: { DeviceName: '/dev/sdd', Ebs: { VolumeSize: 125, VolumeType: type } },
    live: {
      device: '/dev/sdd',
      dot: true,
      volume: { VolumeType: type, Size: 125, Encrypted: false, SnapshotId: '' },
    },
  })),
  {
    label: 'standard, 1 GiB',
    declared: { DeviceName: '/dev/sdf', Ebs: { VolumeSize: 1, VolumeType: 'standard' } },
    live: {
      device: '/dev/sdf',
      dot: true,
      volume: { VolumeType: 'standard', Size: 1, Encrypted: false, SnapshotId: '' },
    },
  },
  ...(['io1', 'io2'] as const).map((type) => ({
    label: `${type}, 4 GiB at 100 IOPS`,
    declared: { DeviceName: '/dev/sdg', Ebs: { VolumeSize: 4, VolumeType: type, Iops: 100 } },
    live: {
      device: '/dev/sdg',
      dot: true,
      volume: { VolumeType: type, Size: 4, Iops: 100, Encrypted: false, SnapshotId: '' },
    },
  })),
  {
    label: 'gp2, 50 GiB',
    declared: { DeviceName: '/dev/sdi', Ebs: { VolumeSize: 50, VolumeType: 'gp2' } },
    live: {
      device: '/dev/sdi',
      dot: true,
      volume: { VolumeType: 'gp2', Size: 50, Iops: 150, Encrypted: false, SnapshotId: '' },
    },
  },
  {
    label: 'gp2, 6000 GiB (IOPS cap)',
    declared: { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 6000, VolumeType: 'gp2' } },
    live: {
      device: '/dev/sdb',
      dot: true,
      volume: { VolumeType: 'gp2', Size: 6000, Iops: 16000, Encrypted: false, SnapshotId: '' },
    },
  },
  {
    label: 'gp3 encrypted on the default key',
    declared: {
      DeviceName: '/dev/sdj',
      Ebs: { VolumeSize: 1, VolumeType: 'gp3', Encrypted: true },
    },
    live: {
      device: '/dev/sdj',
      dot: true,
      volume: {
        VolumeType: 'gp3',
        Size: 1,
        Iops: 3000,
        Throughput: 125,
        Encrypted: true,
        KmsKeyId: KEY,
        SnapshotId: '',
      },
    },
  },
];

interface Mocks {
  /** DescribeImages answer: the AMI's mapping, or an Error to throw. */
  ami?: Record<string, unknown> | Error;
  snapshots?: Record<string, number>;
}

function liveInstance(devices: readonly LiveDevice[], mocks: Mocks = {}): void {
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
                BlockDeviceMappings: devices.map((d, i) => ({
                  DeviceName: d.device,
                  Ebs: { VolumeId: `vol-${i}`, DeleteOnTermination: d.dot },
                })),
              },
            ],
          },
        ],
      });
    }
    if (command instanceof DescribeVolumesCommand) {
      return Promise.resolve({
        Volumes: devices.map((d, i) => ({ VolumeId: `vol-${i}`, ...d.volume })),
      });
    }
    if (command instanceof DescribeImagesCommand) {
      if (mocks.ami instanceof Error) return Promise.reject(mocks.ami);
      return Promise.resolve({
        Images: [
          {
            ImageId: AMI,
            RootDeviceName: '/dev/xvda',
            BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: mocks.ami ?? AMI_ROOT }],
          },
        ],
      });
    }
    if (command instanceof DescribeSnapshotsCommand) {
      const id = (command.input.SnapshotIds ?? [])[0]!;
      const size = mocks.snapshots?.[id];
      return Promise.resolve({
        Snapshots: size === undefined ? [] : [{ SnapshotId: id, VolumeSize: size }],
      });
    }
    return Promise.resolve({});
  });
}

/** Real EC2 read, real comparison, the template as the only baseline. */
async function templateDrift(mappings: unknown[], observed?: Record<string, unknown>): Promise<string[]> {
  const provider = new EC2Provider();
  const properties = { ImageId: AMI, BlockDeviceMappings: mappings };
  const aws = (await provider.readCurrentState('i-1', 'Inst', TYPE, properties)) as Record<
    string,
    unknown
  >;
  const baseline = observed ?? properties;
  const changes = await computeDriftChanges({
    resource: {
      resourceType: TYPE,
      physicalId: 'i-1',
      properties,
      ...(observed && { observedProperties: observed }),
      attributes: {},
    } as unknown as ResourceState,
    logicalId: 'Inst',
    provider,
    comparisonBaseline: baseline,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
  });
  return changes.map((c) => c.path);
}

const sent = (ctor: unknown): number => mockSend.mock.calls.filter(([c]) => c instanceof (ctor as never)).length;

function withVolume(live: LiveDevice, patch: Record<string, unknown>, dot = live.dot): LiveDevice {
  return { ...live, dot, volume: { ...live.volume, ...patch } };
}

describe("EC2 Instance template baseline vs the volume's undeclared members (go-to-k/cdkd#8444)", () => {
  beforeEach(() => {
    mockSend.mockReset();
  });

  it.each(MEASURED.map((m) => [m.label, m] as const))(
    'a template declaring %s compares clean against the measured read',
    async (_label, m) => {
      liveInstance([m.live]);
      await expect(templateDrift([m.declared])).resolves.toEqual([]);
    }
  );

  it('every measured shape compares clean together, with one AMI lookup at most', async () => {
    // Distinct devices: the 8 GiB gp2 root, the size-only new volume, and the rest.
    const picked = MEASURED.filter((m, i, all) => all.findIndex((o) => o.live.device === m.live.device) === i);
    liveInstance(picked.map((m) => m.live));
    await expect(templateDrift(picked.map((m) => m.declared))).resolves.toEqual([]);
    expect(sent(DescribeImagesCommand)).toBeLessThanOrEqual(1);
  });

  describe('a real change to an undeclared member is still drift', () => {
    const gp3 = MEASURED.find((m) => m.label === 'gp3, 1 GiB')!;
    const gp2Root = MEASURED.find((m) => m.label === 'gp2 root, 8 GiB')!;
    const sizeOnlyRoot = MEASURED.find((m) => m.label === 'root declaring only its size')!;
    const sizeOnlyNew = MEASURED.find((m) => m.label === 'new volume declaring only its size')!;
    it.each([
      ['gp3 IOPS raised', gp3, withVolume(gp3.live, { Iops: 4000 })],
      ['gp3 throughput raised', gp3, withVolume(gp3.live, { Throughput: 250 })],
      ['gp2 root moved to gp3 (type declared)', gp2Root, withVolume(gp2Root.live, { VolumeType: 'gp3', Iops: 3000, Throughput: 125 })],
      ['root type changed from the AMI default', sizeOnlyRoot, withVolume(sizeOnlyRoot.live, { VolumeType: 'io2', Iops: 3000, Throughput: undefined })],
      ['root grown past the AMI size', MEASURED.find((m) => m.label === 'root declaring only its type')!, withVolume(gp2Root.live, { Size: 20, Iops: 100 })],
      ['new volume moved off the gp2 default', sizeOnlyNew, withVolume(sizeOnlyNew.live, { VolumeType: 'gp3', Iops: 3000, Throughput: 125 })],
      ['DeleteOnTermination turned off', sizeOnlyNew, withVolume(sizeOnlyNew.live, {}, false)],
      ['root DeleteOnTermination turned off', sizeOnlyRoot, withVolume(sizeOnlyRoot.live, {}, false)],
    ])('%s', async (_label, m, live) => {
      liveInstance([live]);
      await expect(templateDrift([m.declared])).resolves.toEqual(['BlockDeviceMappings']);
    });

    it('a declared member that differs is drift (Encrypted, SnapshotId)', async () => {
      liveInstance([gp3.live]);
      const declared = gp3.declared as { DeviceName: string; Ebs: Record<string, unknown> };
      await expect(
        templateDrift([{ ...declared, Ebs: { ...declared.Ebs, Encrypted: true } }])
      ).resolves.toEqual(['BlockDeviceMappings']);
      await expect(
        templateDrift([{ ...declared, Ebs: { ...declared.Ebs, SnapshotId: 'snap-0bbbbbbbbbbbbbbbb' } }])
      ).resolves.toEqual(['BlockDeviceMappings']);
    });
  });

  it('an unreadable AMI completes nothing it would derive from it, so the difference stays', async () => {
    const m = MEASURED.find((x) => x.label === 'root declaring only its size')!;
    liveInstance([m.live], { ami: Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' }) });
    await expect(templateDrift([m.declared])).resolves.toEqual(['BlockDeviceMappings']);
    // A device the AMI may map is not given the new-volume defaults either.
    const fresh = MEASURED.find((x) => x.label === 'new volume declaring only its size')!;
    liveInstance([fresh.live], { ami: Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' }) });
    await expect(templateDrift([fresh.declared])).resolves.toEqual(['BlockDeviceMappings']);
    // A deregistered AMI (DescribeImages lists nothing) reads the same.
    liveInstance([fresh.live]);
    const base = mockSend.getMockImplementation()!;
    mockSend.mockImplementation((command: unknown) =>
      command instanceof DescribeImagesCommand ? Promise.resolve({ Images: [] }) : base(command)
    );
    await expect(templateDrift([fresh.declared])).resolves.toEqual(['BlockDeviceMappings']);
  });

  it('a declared snapshot sizes the volume it launched when the size is undeclared', async () => {
    const snap = 'snap-0ccccccccccccccccc';
    const declared = { DeviceName: '/dev/sdb', Ebs: { SnapshotId: snap } };
    const live = (size: number): LiveDevice => ({
      device: '/dev/sdb',
      dot: true,
      volume: { VolumeType: 'gp2', Size: size, Iops: 100, Encrypted: false, SnapshotId: snap },
    });
    liveInstance([live(5)], { snapshots: { [snap]: 5 } });
    await expect(templateDrift([declared])).resolves.toEqual([]);
    liveInstance([live(10)], { snapshots: { [snap]: 5 } });
    await expect(templateDrift([declared])).resolves.toEqual(['BlockDeviceMappings']);
    liveInstance([live(5)], { snapshots: {} });
    await expect(templateDrift([declared])).resolves.toEqual(['BlockDeviceMappings']);
  });

  it('an observed baseline is compared as captured, with no lookup', async () => {
    const m = MEASURED.find((x) => x.label === 'root declaring only its size')!;
    liveInstance([m.live]);
    const provider = new EC2Provider();
    const aws = (await provider.readCurrentState('i-1', 'Inst', TYPE, {
      BlockDeviceMappings: [m.declared],
    })) as Record<string, unknown>;
    mockSend.mockClear();
    await expect(templateDrift([m.declared], aws)).resolves.toEqual([]);
    expect(sent(DescribeImagesCommand)).toBe(0);
    // An observed baseline that captured a different IOPS keeps it.
    const bdm = aws['BlockDeviceMappings'] as Array<{ DeviceName: string; Ebs: Record<string, unknown> }>;
    const stale = { ...aws, BlockDeviceMappings: [{ ...bdm[0]!, Ebs: { ...bdm[0]!.Ebs, Iops: 4000 } }] };
    liveInstance([m.live]);
    await expect(templateDrift([m.declared], stale)).resolves.toEqual(['BlockDeviceMappings']);
  });

  it('writes nothing into the baseline; a read without the volume details stays different', async () => {
    // A volume gone between the two reads leaves only DescribeInstances' DeleteOnTermination.
    liveInstance([]);
    const declared = { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, VolumeType: 'gp2' } };
    const baseline = { BlockDeviceMappings: [declared] };
    const out = await new EC2Provider().canonicalizeDriftPair(
      TYPE,
      baseline,
      { ImageId: AMI, BlockDeviceMappings: [{ DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: true } }] },
      { BlockDeviceMappings: [declared] }
    );
    expect(out.baseline).toBe(baseline);
    expect(out.aws['BlockDeviceMappings']).toEqual([{ DeviceName: '/dev/sdb', Ebs: {} }]);
  });

  it('reports an undeclared DeleteOnTermination read false, leaving the baseline without it', async () => {
    const m = MEASURED.find((x) => x.label === 'new volume declaring only its size')!;
    liveInstance([withVolume(m.live, {}, false)]);
    const provider = new EC2Provider();
    const properties = { ImageId: AMI, BlockDeviceMappings: [m.declared] };
    const aws = (await provider.readCurrentState('i-1', 'Inst', TYPE, properties)) as Record<string, unknown>;
    const [change, ...rest] = await computeDriftChanges({
      resource: { resourceType: TYPE, physicalId: 'i-1', properties, attributes: {} } as unknown as ResourceState,
      logicalId: 'Inst',
      provider,
      comparisonBaseline: properties,
      aws,
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(rest).toEqual([]);
    const dot = (side: unknown): unknown =>
      (side as Array<{ Ebs: Record<string, unknown> }>)[0]!.Ebs['DeleteOnTermination'];
    // Never completed against a `false` read: an imported instance may have
    // launched with it, and a revert must not arm the volume for deletion.
    expect([change!.path, dot(change!.stateValue), dot(change!.awsValue)]).toEqual([
      'BlockDeviceMappings',
      undefined,
      false,
    ]);
    // What `drift --json` prints, and what the integ's Phase 5c asserts on.
    expect(change!.awsValue).toEqual([
      { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, DeleteOnTermination: false } },
    ]);
  });

  it('a DeleteOnTermination read false stays on the read side, so a revert sends no flip', async () => {
    const m = MEASURED.find((x) => x.label === 'new volume declaring only its size')!;
    liveInstance([withVolume(m.live, {}, false)]);
    const provider = new EC2Provider();
    const properties = { ImageId: AMI, BlockDeviceMappings: [m.declared] };
    const aws = (await provider.readCurrentState('i-1', 'Inst', TYPE, properties)) as Record<string, unknown>;
    const out = await provider.canonicalizeDriftPair(TYPE, properties, aws, properties);
    expect(out.baseline).toBe(properties);
    expect(out.aws['BlockDeviceMappings']).toEqual([
      { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, DeleteOnTermination: false } },
    ]);
    // planDeleteOnTerminationFlips sends nothing for a desired side without the member.
    const { planDeleteOnTerminationFlips } = await import(
      '../../../src/provisioning/providers/ec2/instance-delete-on-termination.js'
    );
    const flips = planDeleteOnTerminationFlips(
      out.baseline['BlockDeviceMappings'] as unknown[],
      aws['BlockDeviceMappings'] as unknown[],
      { desiredFromAwsReadback: true } as never,
      { logicalId: 'Inst', physicalId: 'i-1', resourceType: TYPE, warn: () => undefined }
    );
    expect(flips).toEqual([]);
  });

  it('a declared LaunchTemplate in the baseline alone is honoured when properties are absent', async () => {
    const declared = {
      LaunchTemplate: { LaunchTemplateId: 'lt-1', Version: '1' },
      BlockDeviceMappings: [{ DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1 } }],
    };
    const aws = {
      ImageId: AMI,
      BlockDeviceMappings: [
        { DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: true, VolumeType: 'gp2', VolumeSize: 1, Iops: 100 } },
      ],
    };
    liveInstance([]);
    const out = await new EC2Provider().canonicalizeDriftPair(TYPE, declared, aws);
    expect(out.baseline).toBe(declared);
    expect(out.aws['BlockDeviceMappings']).toEqual([
      { DeviceName: '/dev/sdb', Ebs: { VolumeType: 'gp2', VolumeSize: 1, Iops: 100 } },
    ]);
    expect(sent(DescribeImagesCommand)).toBe(0);
  });

  it('an unreadable AMI still completes a declared gp2 volume IOPS by its size', async () => {
    const m = MEASURED.find((x) => x.label === 'gp2, 50 GiB')!;
    liveInstance([m.live], { ami: Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' }) });
    await expect(templateDrift([m.declared])).resolves.toEqual([]);
  });

  it('a declared size makes no snapshot lookup; a rejected snapshot lookup logs no id', async () => {
    const snap = 'snap-0eeeeeeeeeeeeeeee';
    const live = (size: number): LiveDevice => ({
      device: '/dev/sdb',
      dot: true,
      volume: { VolumeType: 'gp2', Size: size, Iops: 100, Encrypted: false, SnapshotId: snap },
    });
    liveInstance([live(5)]);
    await templateDrift([{ DeviceName: '/dev/sdb', Ebs: { SnapshotId: snap, VolumeSize: 5 } }]);
    expect(sent(DescribeSnapshotsCommand)).toBe(0);
    const { getLogger } = await import('../../../src/utils/logger.js');
    const debug = getLogger().child('x').debug as ReturnType<typeof vi.fn>;
    debug.mockClear();
    liveInstance([live(5)]);
    const base = mockSend.getMockImplementation()!;
    mockSend.mockImplementation((command: unknown) =>
      command instanceof DescribeSnapshotsCommand
        ? Promise.reject(
            Object.assign(new Error(`not authorized for ${snap}`), {
              name: "UnauthorizedOperation",
              $fault: "client",
              $metadata: { httpStatusCode: 403 },
            })
          )
        : base(command)
    );
    await expect(templateDrift([{ DeviceName: '/dev/sdb', Ebs: { SnapshotId: snap } }])).resolves.toEqual([
      'BlockDeviceMappings',
    ]);
    const lines = debug.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('declared snapshot'))).toBe(true);
    expect(lines.filter((l) => l.includes(snap))).toEqual([]);
  });

  describe('a custom AMI with non-default gp3 settings and DeleteOnTermination false', () => {
    // Measured us-east-1 (2026-12-16): an AMI whose root is gp3, 8 GiB, 4000
    // IOPS, 250 MiB/s, DeleteOnTermination false, launched with each override.
    const CUSTOM = { ...AMI_ROOT, Iops: 4000, Throughput: 250, DeleteOnTermination: false };
    const volume = (patch: Record<string, unknown>): LiveDevice => ({
      device: '/dev/xvda',
      dot: true,
      volume: { Encrypted: false, SnapshotId: AMI_SNAPSHOT, ...patch },
    });
    it.each([
      [{ VolumeSize: 10 }, volume({ VolumeType: 'gp3', Size: 10, Iops: 4000, Throughput: 250 })],
      [{ VolumeType: 'gp3' }, volume({ VolumeType: 'gp3', Size: 8, Iops: 4000, Throughput: 250 })],
      [{ VolumeType: 'gp2' }, volume({ VolumeType: 'gp2', Size: 8, Iops: 100 })],
    ])('override %j compares clean against the measured read', async (ebs, live) => {
      liveInstance([live], { ami: CUSTOM });
      await expect(templateDrift([{ DeviceName: '/dev/xvda', Ebs: ebs }])).resolves.toEqual([]);
    });

    it('a gp2 AMI device grown by the template takes the IOPS of its new size', async () => {
      // gp2 IOPS follow the size (three per GiB), not the AMI's listed value.
      const gp2Ami = { ...AMI_ROOT, VolumeType: 'gp2', Iops: 100, Throughput: undefined };
      liveInstance([volume({ VolumeType: 'gp2', Size: 100, Iops: 300 })], { ami: gp2Ami });
      await expect(
        templateDrift([{ DeviceName: '/dev/xvda', Ebs: { VolumeSize: 100 } }])
      ).resolves.toEqual([]);
    });

    it('the AMI IOPS changed out of band is still drift', async () => {
      liveInstance([volume({ VolumeType: 'gp3', Size: 10, Iops: 3000, Throughput: 250 })], {
        ami: CUSTOM,
      });
      await expect(
        templateDrift([{ DeviceName: '/dev/xvda', Ebs: { VolumeSize: 10 } }])
      ).resolves.toEqual(['BlockDeviceMappings']);
    });
  });

  it('a declared LaunchTemplate leaves every derived member uncompleted, on both routes', async () => {
    const m = MEASURED.find((x) => x.label === 'new volume declaring only its size')!;
    const declared = { LaunchTemplate: { LaunchTemplateId: 'lt-1', Version: '1' }, BlockDeviceMappings: [m.declared] };
    const aws = {
      ImageId: AMI,
      BlockDeviceMappings: [
        {
          DeviceName: '/dev/sdb',
          Ebs: { DeleteOnTermination: false, VolumeType: 'gp2', VolumeSize: 1, Iops: 100, Encrypted: false, SnapshotId: '' },
        },
      ],
    };
    // Only `Encrypted` (fixed at creation) leaves the read.
    const kept = [
      {
        DeviceName: '/dev/sdb',
        Ebs: { DeleteOnTermination: false, VolumeType: 'gp2', VolumeSize: 1, Iops: 100, SnapshotId: '' },
      },
    ];
    liveInstance([]);
    const sdk = await new EC2Provider().canonicalizeDriftPair(TYPE, declared, aws, declared);
    expect(sdk.aws['BlockDeviceMappings']).toEqual(kept);
    // Cloud Control: a sparse observed baseline lacks the write-only
    // LaunchTemplate; the template's properties still decide.
    const observed = { BlockDeviceMappings: [{ DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1 } }] };
    const cc = await new CloudControlProvider().canonicalizeDriftPair(TYPE, observed, aws, declared);
    expect(cc.aws['BlockDeviceMappings']).toEqual(kept);
    expect(cc.baseline).toBe(observed);
    expect(sent(DescribeImagesCommand)).toBe(0);
  });

  it('a failed lookup logs no AMI or snapshot id', async () => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const debug = getLogger().child('x').debug as ReturnType<typeof vi.fn>;
    debug.mockClear();
    const snap = 'snap-0ddddddddddddddddd';
    liveInstance(
      [{ device: '/dev/sdb', dot: true, volume: { VolumeType: 'gp2', Size: 5, Iops: 100, Encrypted: false, SnapshotId: snap } }],
      { ami: Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' }) }
    );
    await templateDrift([{ DeviceName: '/dev/sdb', Ebs: { SnapshotId: snap } }]);
    const lines = debug.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('drift baseline'))).toBe(true);
    expect(lines.filter((l) => l.includes(snap) || l.includes(AMI))).toEqual([]);
  });

  it('a sparse observed capture keeps a DECLARED member compared (template 4000 IOPS, AWS and AMI 3000)', async () => {
    // A volume vanishing during DescribeVolumes left the capture sparse.
    liveInstance([]);
    const declared = { DeviceName: '/dev/xvda', Ebs: { VolumeType: 'gp3', Iops: 4000 } };
    const observed = { BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: true } }] };
    const aws = {
      ImageId: AMI,
      BlockDeviceMappings: [
        { DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: true, VolumeType: 'gp3', VolumeSize: 8, Iops: 3000, Throughput: 125, Encrypted: false, SnapshotId: AMI_SNAPSHOT } },
      ],
    };
    const properties = { ImageId: AMI, BlockDeviceMappings: [declared] };
    const sdk = new EC2Provider();
    const cc = new CloudControlProvider();
    for (const pair of [
      () => sdk.canonicalizeDriftPair(TYPE, observed, aws, properties),
      () => cc.canonicalizeDriftPair(TYPE, observed, aws, properties),
    ]) {
      const out = await pair();
      const [read] = out.aws['BlockDeviceMappings'] as Array<{ Ebs: Record<string, unknown> }>;
      expect(read!.Ebs['Iops']).toBe(3000);
      expect(read!.Ebs['VolumeType']).toBe('gp3');
    }
  });

  it('a size-only data device replaced by a same-size volume from another snapshot is drift', async () => {
    const m = MEASURED.find((x) => x.label === 'new volume declaring only its size')!;
    liveInstance([withVolume(m.live, { SnapshotId: 'snap-0ffffffffffffffff' })]);
    await expect(templateDrift([m.declared])).resolves.toEqual(['BlockDeviceMappings']);
  });

  it('a deregistered AMI keeps a non-empty SnapshotId compared but drops a new volume\'s ""', async () => {
    const fresh = MEASURED.find((x) => x.label === 'gp2, 50 GiB')!;
    const root = MEASURED.find((x) => x.label === 'gp2 root, 8 GiB')!;
    const gone = { ami: Object.assign(new Error('gone'), { name: 'InvalidAMIID.NotFound' }) };
    liveInstance([fresh.live], gone);
    await expect(templateDrift([fresh.declared])).resolves.toEqual([]);
    liveInstance([root.live], gone);
    await expect(templateDrift([root.declared])).resolves.toEqual(['BlockDeviceMappings']);
  });

  it('declared gp2 type and size with only IOPS open make no AMI lookup', async () => {
    liveInstance([]);
    const declared = { DeviceName: '/dev/sdb', Ebs: { VolumeType: 'gp2', VolumeSize: 50 } };
    const observed = {
      BlockDeviceMappings: [
        { DeviceName: '/dev/sdb', Ebs: { VolumeType: 'gp2', VolumeSize: 50, DeleteOnTermination: true, Encrypted: false, SnapshotId: '' } },
      ],
    };
    const aws = {
      ImageId: AMI,
      BlockDeviceMappings: [
        { DeviceName: '/dev/sdb', Ebs: { VolumeType: 'gp2', VolumeSize: 50, DeleteOnTermination: true, Encrypted: false, SnapshotId: '', Iops: 150 } },
      ],
    };
    const out = await new EC2Provider().canonicalizeDriftPair(TYPE, observed, aws, { BlockDeviceMappings: [declared] });
    expect(out.aws['BlockDeviceMappings']).toEqual(observed.BlockDeviceMappings);
    expect(sent(DescribeImagesCommand)).toBe(0);
  });

  it('one provider reads an AMI once across instances, and retries an AMI read that failed', async () => {
    const m = MEASURED.find((x) => x.label === 'root declaring only its size')!;
    const provider = new EC2Provider();
    const properties = { ImageId: AMI, BlockDeviceMappings: [m.declared] };
    const pair = async (): Promise<void> => {
      const aws = (await provider.readCurrentState('i-1', 'Inst', TYPE, properties)) as Record<string, unknown>;
      await provider.canonicalizeDriftPair(TYPE, properties, aws, properties);
    };
    liveInstance([m.live], { ami: Object.assign(new Error('throttled'), { name: 'RequestLimitExceeded' }) });
    await pair();
    liveInstance([m.live]);
    await pair();
    await pair();
    // The failed read, then one successful read serving both later calls.
    expect(sent(DescribeImagesCommand)).toBe(2);
  });

  describe('class: every member the read emits has a completion rule', () => {
    /** Every member DescribeVolumes can hand the read, set. */
    const FULL_VOLUME = {
      VolumeType: 'gp3',
      Size: 8,
      Iops: 3000,
      Throughput: 125,
      Encrypted: true,
      KmsKeyId: KEY,
      SnapshotId: AMI_SNAPSHOT,
    };

    it('the read emits no Ebs member outside INSTANCE_EBS_COMPLETION', async () => {
      liveInstance([{ device: '/dev/xvda', dot: true, volume: FULL_VOLUME }]);
      const read = (await new EC2Provider().readCurrentState('i-1', 'Inst', TYPE, {})) as Record<
        string,
        unknown
      >;
      const [mapping] = read['BlockDeviceMappings'] as Array<{ Ebs: Record<string, unknown> }>;
      const emitted = Object.keys(mapping!.Ebs).sort();
      expect(emitted).toEqual(Object.keys(INSTANCE_EBS_COMPLETION).sort());
    });

    // Generated: each measured shape, fully declared as read, minus any one
    // member the request did not send, compares clean; the fully declared
    // shape with that member set to another value is drift.
    const cases = MEASURED.flatMap((m) => {
      const ebs = (m.declared as { Ebs: Record<string, unknown> }).Ebs;
      return Object.keys(INSTANCE_EBS_COMPLETION)
        .filter((key) => !Object.hasOwn(ebs, key))
        .map((key) => [m.label, key, m] as const);
    });

    it('covers every member at least once', () => {
      const keys = new Set(cases.map(([, key]) => key));
      for (const key of Object.keys(INSTANCE_EBS_COMPLETION)) expect(keys).toContain(key);
    });

    it.each(cases)('%s: undeclared %s compares clean', async (_label, key, m) => {
      liveInstance([m.live]);
      const provider = new EC2Provider();
      const full = (await provider.readCurrentState('i-1', 'Inst', TYPE, {
        BlockDeviceMappings: [m.declared],
      })) as Record<string, unknown>;
      const [read] = full['BlockDeviceMappings'] as Array<{ DeviceName: string; Ebs: Record<string, unknown> }>;
      if (!Object.hasOwn(read!.Ebs, key)) return; // the volume has no such member
      const { [key]: _dropped, ...rest } = read!.Ebs;
      liveInstance([m.live]);
      await expect(templateDrift([{ DeviceName: read!.DeviceName, Ebs: rest }])).resolves.toEqual([]);
    });
  });
  describe('the Cloud Control route completes by the same rule', () => {
    /** A Cloud Control read of an instance (GetResource, us-east-1, 2026-12-16). */
    const ccRead = (sdbDot: boolean): Record<string, unknown> => ({
      ImageId: AMI,
      BlockDeviceMappings: [
        {
          DeviceName: '/dev/xvda',
          Ebs: {
            SnapshotId: AMI_SNAPSHOT,
            VolumeType: 'gp3',
            Encrypted: false,
            Throughput: 125,
            Iops: 3000,
            VolumeSize: 8,
            DeleteOnTermination: true,
          },
        },
        {
          DeviceName: '/dev/sdb',
          Ebs: {
            SnapshotId: '',
            VolumeType: 'gp2',
            Encrypted: false,
            Iops: 100,
            VolumeSize: 1,
            DeleteOnTermination: sdbDot,
          },
        },
      ],
    });
    const template = {
      ImageId: AMI,
      BlockDeviceMappings: [
        { DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8, VolumeType: 'gp3', DeleteOnTermination: true } },
        { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1 } },
      ],
    };

    it('a template baseline compares equal to the projected read, and is never rewritten', async () => {
      liveInstance([]);
      const out = await new CloudControlProvider().canonicalizeDriftPair(TYPE, template, ccRead(true), template);
      expect(out.baseline).toBe(template);
      expect(out.aws['BlockDeviceMappings']).toEqual(template.BlockDeviceMappings);
    });

    it('an undeclared DeleteOnTermination read false stays a difference', async () => {
      liveInstance([]);
      const out = await new CloudControlProvider().canonicalizeDriftPair(TYPE, template, ccRead(false), template);
      expect(out.aws['BlockDeviceMappings']).toEqual([
        template.BlockDeviceMappings[0],
        { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, DeleteOnTermination: false } },
      ]);
    });

    it('the Cloud Control revert patch carries no inferred member', async () => {
      // A declared root flag reverted while /dev/sdb's undeclared flag reads true:
      // the whole-array patch is the baseline's, never an inferred `true` for /dev/sdb.
      const { JsonPatchGenerator } = await import('../../../src/provisioning/json-patch-generator.js');
      liveInstance([]);
      const live = ccRead(true);
      const rootFlipped = {
        ...live,
        BlockDeviceMappings: (live['BlockDeviceMappings'] as Array<{ DeviceName: string; Ebs: Record<string, unknown> }>).map(
          (m) => (m.DeviceName === '/dev/xvda' ? { ...m, Ebs: { ...m.Ebs, DeleteOnTermination: false } } : m)
        ),
      };
      const out = await new CloudControlProvider().canonicalizeDriftPair(TYPE, template, rootFlipped, template);
      const patch = new JsonPatchGenerator().generatePatch(rootFlipped, out.baseline);
      const bdm = patch.find((op) => op.path === '/BlockDeviceMappings');
      expect(bdm?.value).toEqual(template.BlockDeviceMappings);
      const sdb = (bdm!.value as Array<{ DeviceName: string; Ebs: Record<string, unknown> }>).find(
        (m) => m.DeviceName === '/dev/sdb'
      );
      expect(sdb!.Ebs).not.toHaveProperty('DeleteOnTermination');
    });

    it('another type is untouched', async () => {
      const bag = { BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8 } }] };
      const out = await new CloudControlProvider().canonicalizeDriftPair(
        'AWS::EC2::LaunchTemplate',
        bag,
        ccRead(true)
      );
      expect(out.baseline).toBe(bag);
      expect(mockSend).not.toHaveBeenCalled();
    });
  });
});
