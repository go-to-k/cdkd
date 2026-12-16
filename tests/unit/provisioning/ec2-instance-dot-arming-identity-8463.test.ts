import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DescribeImagesCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  ModifyInstanceAttributeCommand,
} from '@aws-sdk/client-ec2';

const mockSend = vi.fn();
const warnSpy = vi.hoisted(() => vi.fn());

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
    warn: warnSpy,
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
import {
  detectedVolumesFor,
  forgetDetectedInstanceVolumes,
  recordDetectedInstanceVolumes,
  recordedInstanceImageId,
} from '../../../src/provisioning/providers/ec2/instance-volume-identity.js';

/**
 * go-to-k/cdkd#8463: `cdkd drift --revert` sets an instance volume's
 * `DeleteOnTermination` to `true` (which deletes the volume when the instance
 * terminates) only on identity proof: the volume the drift read found at the
 * device, still attached there when re-read immediately before the write (on
 * every attempt), on the image the record says the instance was launched
 * from. That re-enables arming on a template in another order or declaring
 * fewer members (#8452 withheld it), and closes the window where a volume
 * swapped while the confirmation prompt waits was armed by device name.
 */

const TYPE = 'AWS::EC2::Instance';
const AMI = 'ami-0123456789abcdef0';
const OTHER_AMI = 'ami-0fedcba9876543210';

type Bag = Record<string, unknown>;

const VOLUMES: Record<string, Bag> = {
  'vol-root': { VolumeType: 'gp3', Size: 8, Iops: 3000, Throughput: 125, Encrypted: false, SnapshotId: 'snap-0aaaaaaaaaaaaaaaa' },
  'vol-data': { VolumeType: 'gp2', Size: 1, Iops: 100, Encrypted: false, SnapshotId: '' },
  'vol-swap': { VolumeType: 'gp2', Size: 1, Iops: 100, Encrypted: false, SnapshotId: '' },
  'vol-root2': { VolumeType: 'gp3', Size: 8, Iops: 3000, Throughput: 125, Encrypted: false, SnapshotId: 'snap-0aaaaaaaaaaaaaaaa' },
  // Differs from vol-root only in members the comparison drops (fixed at creation).
  'vol-enc': {
    VolumeType: 'gp3',
    Size: 8,
    Iops: 3000,
    Throughput: 125,
    Encrypted: true,
    KmsKeyId: 'arn:aws:kms:us-east-1:000000000000:key/k',
    SnapshotId: 'snap-0aaaaaaaaaaaaaaaa',
  },
};

/** What AWS holds now: the image, and the volume at each device with its flag. */
interface Live {
  image: string;
  at: Record<string, { volume: string; dot: boolean }>;
}

let live: Live;
/** Each DescribeInstances answers the next queued state (`null`: no instance), then `live`. */
let queued: Array<Live | null>;
let modifyFails: number;

function instanceOf(state: Live): Bag {
  return {
    InstanceId: 'i-1',
    ImageId: state.image,
    State: { Name: 'running' },
    RootDeviceType: 'ebs',
    BlockDeviceMappings: Object.entries(state.at).map(([DeviceName, v]) => ({
      DeviceName,
      Ebs: { VolumeId: v.volume, DeleteOnTermination: v.dot },
    })),
  };
}

function install(): void {
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof DescribeInstancesCommand) {
      const state = queued.length > 0 ? queued.shift()! : live;
      return Promise.resolve({ Reservations: state === null ? [] : [{ Instances: [instanceOf(state)] }] });
    }
    if (command instanceof DescribeVolumesCommand) {
      const ids = (command.input.VolumeIds ?? []) as string[];
      return Promise.resolve({ Volumes: ids.map((id) => ({ VolumeId: id, ...VOLUMES[id] })) });
    }
    if (command instanceof DescribeImagesCommand) {
      const id = (command.input.ImageIds ?? [])[0];
      return Promise.resolve({
        Images: [
          {
            ImageId: id,
            BlockDeviceMappings: [
              { DeviceName: '/dev/xvda', Ebs: { VolumeType: 'gp3', VolumeSize: 8, SnapshotId: 'snap-0aaaaaaaaaaaaaaaa' } },
            ],
          },
        ],
      });
    }
    if (command instanceof ModifyInstanceAttributeCommand && modifyFails > 0) {
      modifyFails--;
      return Promise.reject(Object.assign(new Error('Rate exceeded'), { name: 'RequestLimitExceeded' }));
    }
    return Promise.resolve({});
  });
}

/** The template CDK's `blockDevices` writes: /dev/sdb first, size and type only. */
function template(sdb: boolean, root: boolean): Bag {
  return {
    ImageId: AMI,
    BlockDeviceMappings: [
      { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, VolumeType: 'gp2', DeleteOnTermination: sdb } },
      { DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8, VolumeType: 'gp3', DeleteOnTermination: root } },
    ],
  };
}

/** `cdkd drift`'s read, then `drift --revert`'s `update()` of that read. */
async function revert(provider: EC2Provider, desired: Bag, recordedImage: string | null = AMI) {
  const read = (await provider.readCurrentState('i-1', 'Inst', TYPE, desired)) as Bag;
  return provider.update('Inst', 'i-1', TYPE, desired, read, {
    desiredFromAwsReadback: true,
    changedProperties: new Set(['BlockDeviceMappings']),
    revertTemplateProperties: { BlockDeviceMappings: desired['BlockDeviceMappings'] },
    revertRecordedImageId: recordedImage ?? undefined,
  } as never);
}

function modifies(): Array<Array<{ DeviceName: string; Ebs: { DeleteOnTermination: boolean } }>> {
  return mockSend.mock.calls
    .map((c) => c[0])
    .filter((c): c is ModifyInstanceAttributeCommand => c instanceof ModifyInstanceAttributeCommand)
    .map((c) => c.input.BlockDeviceMappings as never)
    .filter((m) => m !== undefined);
}

const warned = (): string => warnSpy.mock.calls.map((c) => String(c[0])).join('\n');

describe('drift --revert arms DeleteOnTermination only on volume identity (go-to-k/cdkd#8463)', () => {
  let provider: EC2Provider;
  beforeEach(() => {
    mockSend.mockReset();
    warnSpy.mockClear();
    forgetDetectedInstanceVolumes();
    queued = [];
    modifyFails = 0;
    live = {
      image: AMI,
      at: { '/dev/xvda': { volume: 'vol-root', dot: false }, '/dev/sdb': { volume: 'vol-data', dot: true } },
    };
    install();
    provider = new EC2Provider();
  });

  it('sets a true on a template in another order, declaring fewer members, when the volume is the one the drift read found', async () => {
    const result = await revert(provider, template(false, true));
    expect(modifies()).toEqual([
      [
        { DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: false } },
        { DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: true } },
      ],
    ]);
    expect(result.withheld).toBeUndefined();
  });

  it('a volume swapped at the device while the prompt waits is not armed; the clear beside it still goes out', async () => {
    // The drift read sees vol-root; the write-time read finds another volume there.
    queued = [live, { ...live, at: { ...live.at, '/dev/xvda': { volume: 'vol-root2', dot: false } } }];
    const result = await revert(provider, template(false, true));
    expect(modifies()).toEqual([[{ DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: false } }]]);
    expect(result.withheld).toEqual([
      { path: 'BlockDeviceMappings', reason: expect.stringContaining('/dev/xvda now holds vol-root2, not vol-root') },
    ]);
    expect(warned()).toContain('not set to true on /dev/xvda');
  });

  it('a volume detached from the device before the write is not armed', async () => {
    queued = [live, { ...live, at: { '/dev/sdb': live.at['/dev/sdb']! } }];
    const result = await revert(provider, template(true, true));
    expect(modifies()).toEqual([]);
    expect(result.withheld?.[0]?.reason).toContain('/dev/xvda now holds no volume, not vol-root');
  });

  it('an image changed before the write (a root replaced from another AMI) arms nothing', async () => {
    queued = [live, { ...live, image: OTHER_AMI }];
    const result = await revert(provider, template(true, true));
    expect(modifies()).toEqual([]);
    expect(result.withheld?.[0]?.reason).toContain(`now reports image ${OTHER_AMI}, not ${AMI}`);
  });

  it('a root replaced from another AMI before the drift read is not armed: its image is not the recorded one', async () => {
    live = { ...live, image: OTHER_AMI, at: { ...live.at, '/dev/xvda': { volume: 'vol-root2', dot: false } } };
    const result = await revert(provider, template(true, true));
    expect(modifies()).toEqual([]);
    expect(result.withheld?.[0]?.reason).toContain(`reports image ${OTHER_AMI}, not the recorded ${AMI}`);
  });

  it('a record naming no image proves nothing', async () => {
    const result = await revert(provider, template(true, true), null);
    expect(modifies()).toEqual([]);
    expect(result.withheld?.[0]?.reason).toContain('names no image the instance was launched from');
  });

  it('re-checks on every attempt: a retried update whose re-read finds another volume arms nothing', async () => {
    const desired = template(true, true);
    const read = (await provider.readCurrentState('i-1', 'Inst', TYPE, desired)) as Bag;
    const context = {
      desiredFromAwsReadback: true,
      changedProperties: new Set(['BlockDeviceMappings']),
      revertTemplateProperties: { BlockDeviceMappings: desired['BlockDeviceMappings'] },
      revertRecordedImageId: AMI,
    } as never;
    modifyFails = 1;
    await expect(provider.update('Inst', 'i-1', TYPE, desired, read, context)).rejects.toThrow();
    // The retry: the volume was swapped since the first attempt's check.
    live = { ...live, at: { ...live.at, '/dev/xvda': { volume: 'vol-root2', dot: false } } };
    mockSend.mockClear();
    const second = await provider.update('Inst', 'i-1', TYPE, desired, read, context);
    expect(modifies()).toEqual([]);
    expect(second.withheld?.[0]?.reason).toContain('/dev/xvda now holds vol-root2');
  });

  it('a drift read record of another read proves nothing about this one', async () => {
    const desired = template(true, true);
    const read = (await provider.readCurrentState('i-1', 'Inst', TYPE, desired)) as Bag;
    // The bag update() gets is not the read cdkd recorded (another size at /dev/sdb).
    const other = {
      ...read,
      BlockDeviceMappings: (read['BlockDeviceMappings'] as Bag[]).map((m) =>
        m['DeviceName'] === '/dev/sdb' ? { ...m, Ebs: { ...(m['Ebs'] as Bag), Iops: 101 } } : m
      ),
    };
    expect(detectedVolumesFor('i-1', read['BlockDeviceMappings'])).toBeDefined();
    expect(detectedVolumesFor('i-1', other['BlockDeviceMappings'])).toBeUndefined();
    const result = await provider.update('Inst', 'i-1', TYPE, desired, read, {
      desiredFromAwsReadback: true,
      changedProperties: new Set(['BlockDeviceMappings']),
      revertTemplateProperties: { BlockDeviceMappings: desired['BlockDeviceMappings'] },
      revertRecordedImageId: AMI,
    } as never);
    expect(modifies()).toEqual([
      [{ DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: true } }],
    ]);
    forgetDetectedInstanceVolumes();
    mockSend.mockClear();
    const unrecorded = await provider.update('Inst', 'i-1', TYPE, desired, read, {
      desiredFromAwsReadback: true,
      changedProperties: new Set(['BlockDeviceMappings']),
      revertTemplateProperties: { BlockDeviceMappings: desired['BlockDeviceMappings'] },
      revertRecordedImageId: AMI,
    } as never);
    expect(result.withheld).toBeUndefined();
    expect(modifies()).toEqual([]);
    expect(unrecorded.withheld?.[0]?.reason).toContain('no record of which volume');
  });

  it('a device still holding its volume is armed beside one whose volume was swapped', async () => {
    live = {
      image: AMI,
      at: { '/dev/xvda': { volume: 'vol-root', dot: false }, '/dev/sdb': { volume: 'vol-data', dot: false } },
    };
    queued = [live, { ...live, at: { ...live.at, '/dev/sdb': { volume: 'vol-swap', dot: false } } }];
    const result = await revert(provider, template(true, true));
    expect(modifies()).toEqual([[{ DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: true } }]]);
    expect(result.withheld?.[0]?.reason).toContain('not set to true on /dev/sdb');
    expect(result.withheld?.[0]?.reason).toContain('/dev/sdb now holds vol-swap, not vol-data');
  });

  it('an instance the write-time read does not return arms nothing', async () => {
    queued = [live, null];
    const result = await revert(provider, template(true, true));
    expect(modifies()).toEqual([]);
    expect(result.withheld?.[0]?.reason).toContain('DescribeInstances did not return the instance');
  });

  it('a drift read that found no volume at the device proves nothing there', async () => {
    const desired = template(true, true);
    const read = (await provider.readCurrentState('i-1', 'Inst', TYPE, desired)) as Bag;
    // The same mappings, recorded from a read listing no volume at /dev/xvda.
    forgetDetectedInstanceVolumes();
    recordDetectedInstanceVolumes(
      'i-1',
      { ImageId: AMI, BlockDeviceMappings: [{ DeviceName: '/dev/sdb', Ebs: { VolumeId: 'vol-data' } }] },
      read['BlockDeviceMappings']
    );
    const result = await provider.update('Inst', 'i-1', TYPE, desired, read, {
      desiredFromAwsReadback: true,
      changedProperties: new Set(['BlockDeviceMappings']),
      revertTemplateProperties: { BlockDeviceMappings: desired['BlockDeviceMappings'] },
      revertRecordedImageId: AMI,
    } as never);
    expect(modifies()).toEqual([]);
    expect(result.withheld?.[0]?.reason).toContain('found no single volume at /dev/xvda');
  });

  it('a record of the same mappings on another image proves nothing', async () => {
    const desired = template(true, true);
    const read = (await provider.readCurrentState('i-1', 'Inst', TYPE, desired)) as Bag;
    forgetDetectedInstanceVolumes();
    recordDetectedInstanceVolumes(
      'i-1',
      {
        ImageId: OTHER_AMI,
        BlockDeviceMappings: [
          { DeviceName: '/dev/xvda', Ebs: { VolumeId: 'vol-root' } },
          { DeviceName: '/dev/sdb', Ebs: { VolumeId: 'vol-data' } },
        ],
      },
      read['BlockDeviceMappings']
    );
    const result = await provider.update('Inst', 'i-1', TYPE, desired, read, {
      desiredFromAwsReadback: true,
      changedProperties: new Set(['BlockDeviceMappings']),
      revertTemplateProperties: { BlockDeviceMappings: desired['BlockDeviceMappings'] },
      revertRecordedImageId: AMI,
    } as never);
    expect(modifies()).toEqual([]);
    expect(result.withheld?.[0]?.reason).toContain('no record of which volume');
  });

  it('a later read of the instance never vouches for a volume swapped after the drift read', async () => {
    const desired = template(true, true);
    const read = (await provider.readCurrentState('i-1', 'Inst', TYPE, desired)) as Bag;
    // Swapped for an identical volume while the prompt waits, then read again
    // in the same process (the settle step re-reads unsettled names).
    live = { ...live, at: { ...live.at, '/dev/xvda': { volume: 'vol-root2', dot: false } } };
    await provider.readCurrentState('i-1', 'Inst', TYPE, desired);
    const result = await provider.update('Inst', 'i-1', TYPE, desired, read, {
      desiredFromAwsReadback: true,
      changedProperties: new Set(['BlockDeviceMappings']),
      revertTemplateProperties: { BlockDeviceMappings: desired['BlockDeviceMappings'] },
      revertRecordedImageId: AMI,
    } as never);
    expect(modifies()).toEqual([]);
    expect(result.withheld?.[0]?.reason).toContain('found no single volume at /dev/xvda');
    // Reads that agree still prove it.
    forgetDetectedInstanceVolumes();
    const again = (await provider.readCurrentState('i-1', 'Inst', TYPE, desired)) as Bag;
    await provider.readCurrentState('i-1', 'Inst', TYPE, desired);
    expect(detectedVolumesFor('i-1', again['BlockDeviceMappings'])?.volumes.get('/dev/xvda')).toEqual(['vol-root2']);
  });

  it('a later read with other mappings never proves the volume it found (an unsettled BlockDeviceMappings re-read)', async () => {
    const desired = template(true, true);
    // The drift read the user confirms: vol-root at /dev/xvda.
    await provider.readCurrentState('i-1', 'Inst', TYPE, desired);
    // During the prompt vol-root is swapped for vol-enc, differing only in
    // Encrypted / KmsKeyId; the settle step re-reads and hands update() the
    // re-read's mappings, which only that re-read returned.
    live = { ...live, at: { ...live.at, '/dev/xvda': { volume: 'vol-enc', dot: false } } };
    const reread = (await provider.readCurrentState('i-1', 'Inst', TYPE, desired)) as Bag;
    const result = await provider.update('Inst', 'i-1', TYPE, desired, reread, {
      desiredFromAwsReadback: true,
      changedProperties: new Set(['BlockDeviceMappings']),
      revertTemplateProperties: { BlockDeviceMappings: desired['BlockDeviceMappings'] },
      revertRecordedImageId: AMI,
    } as never);
    expect(modifies()).toEqual([]);
    expect(result.withheld?.[0]?.reason).toContain('found no single volume at /dev/xvda');
    // The device whose volume every read agrees on is still proved.
    expect(detectedVolumesFor('i-1', reread['BlockDeviceMappings'])?.volumes.get('/dev/sdb')).toEqual(['vol-data']);
    expect(detectedVolumesFor('i-1', reread['BlockDeviceMappings'])?.volumes.has('/dev/xvda')).toBe(false);
  });

  it('a later read on another image proves nothing, whatever its mappings', async () => {
    const desired = template(true, true);
    const read = (await provider.readCurrentState('i-1', 'Inst', TYPE, desired)) as Bag;
    live = { ...live, image: OTHER_AMI };
    await provider.readCurrentState('i-1', 'Inst', TYPE, desired);
    expect(detectedVolumesFor('i-1', read['BlockDeviceMappings'])).toBeUndefined();
  });

  it('an instance read more often than the record keeps is never proved again', async () => {
    const desired = template(true, true);
    const read = (await provider.readCurrentState('i-1', 'Inst', TYPE, desired)) as Bag;
    expect(detectedVolumesFor('i-1', read['BlockDeviceMappings'])).toBeDefined();
    // 32 reads are kept; the 33rd drops them all rather than the drift read.
    for (let i = 0; i < 32; i++) await provider.readCurrentState('i-1', 'Inst', TYPE, desired);
    expect(detectedVolumesFor('i-1', read['BlockDeviceMappings'])).toBeUndefined();
    await provider.readCurrentState('i-1', 'Inst', TYPE, desired);
    expect(detectedVolumesFor('i-1', read['BlockDeviceMappings'])).toBeUndefined();
  });

  it('a deploy sends its flips as before, with no identity read', async () => {
    const before = template(true, false);
    const after = template(true, true);
    await provider.update('Inst', 'i-1', TYPE, after, before, {} as never);
    expect(modifies()).toEqual([[{ DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: true } }]]);
    expect(mockSend.mock.calls.some((c) => c[0] instanceof DescribeInstancesCommand && mockSend.mock.calls.indexOf(c) < mockSend.mock.calls.findIndex((d) => d[0] instanceof ModifyInstanceAttributeCommand))).toBe(false);
  });
});

describe('recordedInstanceImageId (go-to-k/cdkd#8463)', () => {
  it.each([
    [{ ImageId: AMI }, { ImageId: AMI }, AMI],
    [{ ImageId: AMI }, undefined, AMI],
    [{}, { ImageId: AMI }, AMI],
    // The deploy-time read wins: a template may keep an unresolved reference.
    [{ ImageId: '{{resolve:ssm:/aws/service/ami}}' }, { ImageId: AMI }, AMI],
    [{ ImageId: OTHER_AMI }, { ImageId: AMI }, AMI],
    [{ ImageId: AMI }, { ImageId: '' }, AMI],
    [{}, {}, undefined],
    [{ ImageId: { Ref: 'P' } }, undefined, undefined],
  ])('%j / %j -> %s', (properties, observed, expected) => {
    expect(recordedInstanceImageId(properties as Bag, observed as Bag | undefined)).toBe(expected);
  });
});
