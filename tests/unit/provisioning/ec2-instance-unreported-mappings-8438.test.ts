import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DescribeImagesCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
} from '@aws-sdk/client-ec2';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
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
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::EC2::Instance';

/**
 * go-to-k/cdkd#8438: DescribeInstances lists EBS mappings only, so a declared
 * `NoDevice` / instance-store `VirtualName` mapping has no entry in the read.
 * Answer per COMMAND; `extra` adds live EBS devices beside the root volume.
 */
function liveInstance(extra: Array<{ DeviceName: string; VolumeId: string }> = []): void {
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof DescribeInstancesCommand) {
      return Promise.resolve({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-1',
                State: { Name: 'running' },
                BlockDeviceMappings: [
                  { DeviceName: '/dev/xvda', Ebs: { VolumeId: 'vol-root', DeleteOnTermination: true } },
                  ...extra.map((e) => ({
                    DeviceName: e.DeviceName,
                    Ebs: { VolumeId: e.VolumeId, DeleteOnTermination: false },
                  })),
                ],
              },
            ],
          },
        ],
      });
    }
    if (command instanceof DescribeVolumesCommand) {
      return Promise.resolve({
        Volumes: [
          // What DescribeVolumes returns for a gp3 root volume from an AMI.
          { VolumeId: 'vol-root', ...ROOT_VOLUME },
          ...extra.map((e) => ({ VolumeId: e.VolumeId, VolumeType: 'gp3', Size: 1 })),
        ],
      });
    }
    if (command instanceof DescribeImagesCommand) {
      // The AMI's own root mapping (go-to-k/cdkd#8444 derives from it).
      return Promise.resolve({
        Images: [
          {
            ImageId: 'ami-1',
            BlockDeviceMappings: [
              { DeviceName: '/dev/xvda', Ebs: { ...ROOT.Ebs, DeleteOnTermination: true } },
            ],
          },
        ],
      });
    }
    return Promise.resolve({});
  });
}

const ROOT_VOLUME = {
  VolumeType: 'gp3',
  Size: 8,
  Iops: 3000,
  Throughput: 125,
  Encrypted: false,
  SnapshotId: 'snap-0123456789abcdef0',
};
/** A root mapping declaring every member the read holds. */
const ROOT = {
  DeviceName: '/dev/xvda',
  Ebs: {
    DeleteOnTermination: true,
    VolumeType: 'gp3',
    VolumeSize: 8,
    Iops: 3000,
    Throughput: 125,
    Encrypted: false,
    SnapshotId: 'snap-0123456789abcdef0',
  },
};
/** The root mapping as CDK's `blockDevices` writes it. */
const CDK_ROOT = { DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: true, VolumeType: 'gp3', VolumeSize: 8 } };
const NO_DEVICE = { DeviceName: '/dev/sdb', NoDevice: {} };
const EPHEMERAL = { DeviceName: '/dev/sdc', VirtualName: 'ephemeral0' };

/** Real EC2 read, real comparison, the template as the only baseline. */
async function templateDrift(mappings: unknown[]): Promise<string[]> {
  return (await templateChanges(mappings)).map((c) => c.path);
}

async function templateChanges(
  mappings: unknown[]
): Promise<Array<{ path: string; stateValue: unknown; awsValue: unknown }>> {
  const provider = new EC2Provider();
  const properties = { ImageId: 'ami-1', BlockDeviceMappings: mappings };
  const aws = (await provider.readCurrentState('i-1', 'Inst', TYPE, properties)) as Record<string, unknown>;
  const changes = await computeDriftChanges({
    resource: { resourceType: TYPE, physicalId: 'i-1', properties, attributes: {} } as unknown as ResourceState,
    logicalId: 'Inst',
    provider,
    comparisonBaseline: properties,
    aws: { ImageId: 'ami-1', ...aws },
    resolvePrincipalUniqueId: async () => undefined,
  });
  return changes;
}

const deviceNames = (value: unknown): string[] =>
  Array.isArray(value) ? value.map((m) => (m as { DeviceName?: string }).DeviceName ?? '') : [];

describe('EC2 Instance mappings DescribeInstances never reports (go-to-k/cdkd#8438)', () => {
  beforeEach(() => {
    mockSend.mockReset();
  });

  it.each([
    ['a NoDevice mapping', [ROOT, NO_DEVICE]],
    ['an instance-store mapping', [ROOT, EPHEMERAL]],
    ['both, listed first', [NO_DEVICE, EPHEMERAL, ROOT]],
  ])('a template declaring %s beside the root volume compares clean', async (_l, mappings) => {
    liveInstance();
    await expect(templateDrift(mappings)).resolves.toEqual([]);
  });

  it('a template declaring only unreported mappings compares clean', async () => {
    liveInstance();
    await expect(templateDrift([NO_DEVICE])).resolves.toEqual([]);
  });

  it('still reports the root volume changed beside a NoDevice mapping', async () => {
    liveInstance();
    await expect(
      templateDrift([{ ...ROOT, Ebs: { ...ROOT.Ebs, VolumeSize: 16 } }, NO_DEVICE])
    ).resolves.toEqual(['BlockDeviceMappings']);
  });

  it('reports an EBS volume attached at a device the template suppresses, the suppression kept', async () => {
    for (const mappings of [[ROOT, NO_DEVICE], [NO_DEVICE]]) {
      liveInstance([{ DeviceName: '/dev/sdb', VolumeId: 'vol-b' }]);
      const [change, ...rest] = await templateChanges(mappings);
      expect(rest).toEqual([]);
      expect(change!.path).toBe('BlockDeviceMappings');
      // The baseline still names the suppressed device the read now holds.
      expect(deviceNames(change!.stateValue)).toContain('/dev/sdb');
      expect(deviceNames(change!.awsValue)).toContain('/dev/sdb');
    }
  });

  it('reports an EBS volume an --accept recorded at a suppressed device and later detached', async () => {
    liveInstance();
    const provider = new EC2Provider();
    const properties = { ImageId: 'ami-1', BlockDeviceMappings: [ROOT, NO_DEVICE] };
    const sdb = { DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: false, VolumeType: 'gp3', VolumeSize: 1 } };
    const observed = { ImageId: 'ami-1', BlockDeviceMappings: [ROOT, sdb] };
    const aws = (await provider.readCurrentState('i-1', 'Inst', TYPE, properties)) as Record<string, unknown>;
    const changes = await computeDriftChanges({
      resource: {
        resourceType: TYPE,
        physicalId: 'i-1',
        properties,
        observedProperties: observed,
        attributes: {},
      } as unknown as ResourceState,
      logicalId: 'Inst',
      provider,
      comparisonBaseline: observed,
      aws: { ImageId: 'ami-1', ...aws },
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(changes.map((c) => c.path)).toEqual(['BlockDeviceMappings']);
    expect(deviceNames(changes[0]!.stateValue)).toContain('/dev/sdb');
  });

  it("with CDK's root mapping beside unreported devices, compares clean", async () => {
    // The root's undeclared volume members are completed (go-to-k/cdkd#8444).
    liveInstance();
    await expect(templateDrift([CDK_ROOT, NO_DEVICE, EPHEMERAL])).resolves.toEqual([]);
  });

  it('keeps an EBS mapping whose device is gone from the read, so its removal is drift', async () => {
    liveInstance();
    const sdd = { DeviceName: '/dev/sdd', Ebs: { VolumeSize: 1 } };
    await expect(templateDrift([ROOT, sdd, NO_DEVICE])).resolves.toEqual(['BlockDeviceMappings']);
  });

  it('drops an old read-back baseline of an only-unreported template to the declared devices', async () => {
    // Captured before the read narrowed such a bag: it holds the root volume.
    const provider = new EC2Provider();
    const out = await provider.canonicalizeDriftPair(
      TYPE,
      { BlockDeviceMappings: [ROOT] },
      { BlockDeviceMappings: [] },
      { BlockDeviceMappings: [NO_DEVICE] }
    );
    expect(out.baseline).toEqual({ BlockDeviceMappings: [] });
    expect(out.aws).toEqual({ BlockDeviceMappings: [] });
  });

  it('narrows the read of an only-unreported template to its declared devices', async () => {
    liveInstance([{ DeviceName: '/dev/sdf', VolumeId: 'vol-f' }]);
    const read = (await new EC2Provider().readCurrentState('i-1', 'Inst', TYPE, {
      BlockDeviceMappings: [NO_DEVICE, EPHEMERAL],
    })) as Record<string, unknown>;
    expect(read['BlockDeviceMappings']).toEqual([]);
  });

  it('a bare DeviceName mapping is not taken for an unreported one', async () => {
    liveInstance();
    const read = (await new EC2Provider().readCurrentState('i-1', 'Inst', TYPE, {
      BlockDeviceMappings: [{ DeviceName: 'xvda' }],
    })) as Record<string, unknown>;
    expect(read['BlockDeviceMappings']).toEqual([ROOT]);
  });
});
