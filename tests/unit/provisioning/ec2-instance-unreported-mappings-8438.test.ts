import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DescribeInstancesCommand, DescribeVolumesCommand } from '@aws-sdk/client-ec2';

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
          { VolumeId: 'vol-root', VolumeType: 'gp3', Size: 8 },
          ...extra.map((e) => ({ VolumeId: e.VolumeId, VolumeType: 'gp3', Size: 1 })),
        ],
      });
    }
    return Promise.resolve({});
  });
}

const ROOT = { DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: true, VolumeType: 'gp3', VolumeSize: 8 } };
const NO_DEVICE = { DeviceName: '/dev/sdb', NoDevice: {} };
const EPHEMERAL = { DeviceName: '/dev/sdc', VirtualName: 'ephemeral0' };

/** Real EC2 read, real comparison, the template as the only baseline. */
async function templateDrift(mappings: unknown[]): Promise<string[]> {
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
  return changes.map((c) => c.path);
}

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

  it('reports an EBS volume attached at a device the template suppresses', async () => {
    liveInstance([{ DeviceName: '/dev/sdb', VolumeId: 'vol-b' }]);
    await expect(templateDrift([ROOT, NO_DEVICE])).resolves.toEqual(['BlockDeviceMappings']);
    liveInstance([{ DeviceName: '/dev/sdb', VolumeId: 'vol-b' }]);
    await expect(templateDrift([NO_DEVICE])).resolves.toEqual(['BlockDeviceMappings']);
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
