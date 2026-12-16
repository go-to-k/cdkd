/**
 * go-to-k/cdkd#8477: a Cloud Control routed `AWS::EC2::Instance`'s
 * `cdkd drift --revert` arms `BlockDeviceMappings[].Ebs.DeleteOnTermination`
 * only on the volume the drift read found, re-checked against EC2 before each
 * update attempt. Measured: the handler writes EVERY listed device's flag
 * whenever the list changes, so every device the sent list sets `true` needs
 * the proof, changed or not, and an unproven one withholds the whole list.
 *
 * The inner update (`cloud-control/update.ts`) is stubbed: what these cases
 * assert is the bag the gate hands it and the result's `withheld`.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DescribeInstancesCommand } from '@aws-sdk/client-ec2';
import { GetResourceCommand } from '@aws-sdk/client-cloudcontrol';

const mockCcSend = vi.fn();
const mockEc2Send = vi.fn();
const regions = vi.hoisted(() => ({ cc: 'us-east-1', ec2: 'us-east-1' }));
const warnSpy = vi.hoisted(() => vi.fn());
const innerUpdate = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve(regions.cc) } },
    ec2: { send: mockEc2Send, config: { region: () => Promise.resolve(regions.ec2) } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: warnSpy, error: vi.fn() };
  },
}));

vi.mock('../../../src/provisioning/cloud-control/update.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  applyUpdateInIdLogScope: innerUpdate,
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { forgetDetectedInstanceVolumes } from '../../../src/provisioning/providers/ec2/instance-volume-identity.js';
import type { UpdateContext } from '../../../src/types/resource.js';

const TYPE = 'AWS::EC2::Instance';
const AMI = 'ami-0123456789abcdef0';
const OTHER_AMI = 'ami-0fedcba9876543210';

type Bag = Record<string, unknown>;

function mapping(device: string, size: number, deleteOnTermination: unknown): Bag {
  const ebs: Bag = { SnapshotId: '', VolumeType: 'gp3', Encrypted: false, Iops: 3000, VolumeSize: size };
  if (deleteOnTermination !== undefined) ebs['DeleteOnTermination'] = deleteOnTermination;
  return { DeviceName: device, Ebs: ebs };
}

/** A Cloud Control model as `GetResource` returns it (measured shape). */
function model(flags: { sdb: unknown; xvda: unknown }, volumes = { sdb: 'vol-data', xvda: 'vol-root' }, image = AMI): Bag {
  return {
    InstanceId: 'i-1',
    ImageId: image,
    BlockDeviceMappings: [mapping('/dev/sdb', 1, flags.sdb), mapping('/dev/xvda', 8, flags.xvda)],
    Volumes: [
      { VolumeId: volumes.sdb, Device: '/dev/sdb' },
      { VolumeId: volumes.xvda, Device: '/dev/xvda' },
    ],
  };
}

/** What each `DescribeInstances` (the write-time re-read) answers, in order; the last repeats. */
let live: Array<{ xvda: string; sdb: string; image?: string } | 'missing'>;

function installEc2(): void {
  mockEc2Send.mockImplementation(async (command: unknown) => {
    if (!(command instanceof DescribeInstancesCommand)) return {};
    const now = live.length > 1 ? live.shift()! : live[0]!;
    if (now === 'missing') return { Reservations: [] };
    return {
      Reservations: [
        {
          Instances: [
            {
              InstanceId: 'i-1',
              ImageId: now.image ?? AMI,
              BlockDeviceMappings: [
                { DeviceName: '/dev/xvda', Ebs: { VolumeId: now.xvda } },
                { DeviceName: '/dev/sdb', Ebs: { VolumeId: now.sdb } },
              ],
            },
          ],
        },
      ],
    };
  });
}

const REVERT: UpdateContext = { desiredFromAwsReadback: true, revertRecordedImageId: AMI };

let provider: CloudControlProvider;

/** The drift read: `readCurrentState` through Cloud Control, which records the volumes. */
async function driftRead(read: Bag): Promise<void> {
  mockCcSend.mockImplementation(async (command: unknown) => {
    if (command instanceof GetResourceCommand) {
      return { ResourceDescription: { Properties: JSON.stringify(read) } };
    }
    return {};
  });
  // The read's own DescribeInstances (its live DeleteOnTermination flags) is
  // not the write-time re-read these cases count: its answer and count reset.
  const queued = [...live];
  await provider.readCurrentState('i-1', 'Server', TYPE);
  live = queued;
  mockEc2Send.mockClear();
}

async function revert(desired: Bag, previous: Bag, context: UpdateContext = REVERT) {
  return provider.update('Server', 'i-1', TYPE, desired, previous, context);
}

function handedBdm(call = 0): unknown {
  // applyUpdateInIdLogScope(logicalId, physicalId, type, properties, previous, context, idLog)
  return (innerUpdate.mock.calls[call]![3] as Bag)['BlockDeviceMappings'];
}

function describeCalls(): number {
  return mockEc2Send.mock.calls.filter((c) => c[0] instanceof DescribeInstancesCommand).length;
}

describe('Cloud Control drift --revert arms DeleteOnTermination only on a proven volume (go-to-k/cdkd#8477)', () => {
  beforeEach(() => {
    mockCcSend.mockReset();
    mockEc2Send.mockReset();
    warnSpy.mockClear();
    innerUpdate.mockReset();
    innerUpdate.mockImplementation(async () => ({ physicalId: 'i-1', wasReplaced: false }));
    regions.cc = 'us-east-1';
    regions.ec2 = 'us-east-1';
    forgetDetectedInstanceVolumes();
    live = [{ xvda: 'vol-root', sdb: 'vol-data' }];
    installEc2();
    provider = new CloudControlProvider();
  });

  it('sends the root set back to true on the volume the drift read found, still there', async () => {
    const read = model({ sdb: true, xvda: false });
    await driftRead(read);
    const desired = model({ sdb: true, xvda: true });
    const result = await revert(desired, read);
    expect(handedBdm()).toEqual(desired['BlockDeviceMappings']);
    expect(result.withheld).toBeUndefined();
    expect(describeCalls()).toBe(1);
  });

  it('sends no true flag when the root was swapped while the prompt waited', async () => {
    const read = model({ sdb: true, xvda: false });
    await driftRead(read);
    live = [{ xvda: 'vol-new', sdb: 'vol-data' }];
    const result = await revert(model({ sdb: true, xvda: true }), read);
    expect(handedBdm()).toEqual(model({ sdb: undefined, xvda: undefined })['BlockDeviceMappings']);
    expect(result.withheld).toEqual([{ path: 'BlockDeviceMappings', reason: expect.stringContaining('/dev/xvda now holds vol-new, not vol-root') }]);
    expect(result.withheld![0]!.reason).toContain('sent it with no DeleteOnTermination on those devices');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Server (AWS::EC2::Instance): BlockDeviceMappings Ebs.DeleteOnTermination was not set to true'));
  });

  it('withholds a clear of another device when an unchanged true device now holds another volume (the handler re-sends it)', async () => {
    const read = model({ sdb: true, xvda: true });
    await driftRead(read);
    live = [{ xvda: 'vol-new', sdb: 'vol-data' }];
    const result = await revert(model({ sdb: false, xvda: true }), read);
    // The clear still goes out; the root's re-sent true does not.
    expect(handedBdm()).toEqual(model({ sdb: false, xvda: undefined })['BlockDeviceMappings']);
    expect(result.withheld?.[0]?.reason).toContain('/dev/xvda');
  });

  it('sends a clear of another device beside a proven unchanged true device', async () => {
    const read = model({ sdb: true, xvda: true });
    await driftRead(read);
    const desired = model({ sdb: false, xvda: true });
    const result = await revert(desired, read);
    expect(handedBdm()).toEqual(desired['BlockDeviceMappings']);
    expect(result.withheld).toBeUndefined();
  });

  it('sends a list arming no device with no EC2 call', async () => {
    const read = model({ sdb: true, xvda: false });
    const desired = model({ sdb: false, xvda: false });
    const result = await revert(desired, read);
    expect(handedBdm()).toEqual(desired['BlockDeviceMappings']);
    expect(result.withheld).toBeUndefined();
    expect(describeCalls()).toBe(0);
  });

  it('does not count a device whose Ebs declares no flag as armed (measured: no write for it)', async () => {
    const read = model({ sdb: true, xvda: false });
    const desired = model({ sdb: false, xvda: undefined });
    await revert(desired, read);
    expect(handedBdm()).toEqual(desired['BlockDeviceMappings']);
    expect(describeCalls()).toBe(0);
  });

  it('counts a flag that reads as neither boolean as armed', async () => {
    const read = model({ sdb: false, xvda: false });
    const result = await revert(model({ sdb: false, xvda: 'maybe' }), read);
    expect(handedBdm()).toEqual(model({ sdb: false, xvda: undefined })['BlockDeviceMappings']);
    expect(result.withheld?.[0]?.reason).toContain('cdkd holds no record');
  });

  it('re-checks an unchanged list too: the update re-sends it whole (write-only members)', async () => {
    const read = model({ sdb: true, xvda: true });
    await driftRead(read);
    const desired = { ...read, Tags: [{ Key: 'k', Value: 'v' }] };
    const result = await revert(desired, read);
    expect(handedBdm()).toEqual(read['BlockDeviceMappings']);
    expect(result.withheld).toBeUndefined();
    expect(describeCalls()).toBe(1);
  });

  it('sends no true flag in an unchanged list whose device was swapped while the prompt waited', async () => {
    const read = model({ sdb: true, xvda: true });
    await driftRead(read);
    live = [{ xvda: 'vol-root', sdb: 'vol-new' }];
    const result = await revert({ ...read, Tags: [{ Key: 'k', Value: 'v' }] }, read);
    expect(handedBdm()).toEqual(model({ sdb: undefined, xvda: undefined })['BlockDeviceMappings']);
    expect(result.withheld?.[0]?.reason).toContain('/dev/sdb now holds vol-new');
  });

  it('withholds with no record of the drift read', async () => {
    const read = model({ sdb: true, xvda: false });
    const result = await revert(model({ sdb: true, xvda: true }), read);
    expect(handedBdm()).toEqual(model({ sdb: undefined, xvda: undefined })['BlockDeviceMappings']);
    expect(result.withheld?.[0]?.reason).toContain('cdkd holds no record of which volume the drift read found');
    expect(describeCalls()).toBe(0);
  });

  it('withholds when the record names no launched image', async () => {
    const read = model({ sdb: true, xvda: false });
    await driftRead(read);
    const result = await revert(model({ sdb: true, xvda: true }), read, { desiredFromAwsReadback: true });
    expect(result.withheld?.[0]?.reason).toContain('the record names no image');
  });

  it('withholds when the read reports another image than the recorded one', async () => {
    const read = model({ sdb: true, xvda: false }, undefined, OTHER_AMI);
    await driftRead(read);
    const result = await revert(model({ sdb: true, xvda: true }, undefined, OTHER_AMI), read);
    expect(result.withheld?.[0]?.reason).toContain(`reports image ${OTHER_AMI}`);
  });

  it('withholds when the instance reports another image at the write', async () => {
    const read = model({ sdb: true, xvda: false });
    await driftRead(read);
    live = [{ xvda: 'vol-root', sdb: 'vol-data', image: OTHER_AMI }];
    const result = await revert(model({ sdb: true, xvda: true }), read);
    expect(handedBdm()).toEqual(model({ sdb: undefined, xvda: undefined })['BlockDeviceMappings']);
    expect(result.withheld?.[0]?.reason).toContain(`now reports image ${OTHER_AMI}`);
  });

  it('withholds when the write-time read does not return the instance', async () => {
    const read = model({ sdb: true, xvda: false });
    await driftRead(read);
    live = ['missing'];
    const result = await revert(model({ sdb: true, xvda: true }), read);
    expect(result.withheld?.[0]?.reason).toContain('DescribeInstances did not return the instance');
  });

  it('withholds when a later read of the instance found another volume (the drift read binds)', async () => {
    const read = model({ sdb: true, xvda: false });
    await driftRead(read);
    await driftRead(model({ sdb: true, xvda: false }, { sdb: 'vol-data', xvda: 'vol-new' }));
    live = [{ xvda: 'vol-new', sdb: 'vol-data' }];
    const result = await revert(model({ sdb: true, xvda: true }), read);
    expect(result.withheld?.[0]?.reason).toContain('/dev/xvda');
    expect(describeCalls()).toBe(0);
  });

  it('withholds a list naming a device twice', async () => {
    const read = model({ sdb: true, xvda: false });
    await driftRead(read);
    const desired = model({ sdb: true, xvda: true });
    (desired['BlockDeviceMappings'] as Bag[])[0]!['DeviceName'] = '/dev/xvda';
    const result = await revert(desired, read);
    expect(result.withheld?.[0]?.reason).toContain('name a device twice');
  });

  it('re-checks on every attempt: a retried update after a swap withholds', async () => {
    const read = model({ sdb: true, xvda: false });
    await driftRead(read);
    live = [{ xvda: 'vol-root', sdb: 'vol-data' }, { xvda: 'vol-new', sdb: 'vol-data' }];
    const desired = model({ sdb: true, xvda: true });
    expect((await revert(desired, read)).withheld).toBeUndefined();
    const second = await revert(desired, read);
    expect(handedBdm(1)).toEqual(model({ sdb: undefined, xvda: undefined })['BlockDeviceMappings']);
    expect(second.withheld?.[0]?.reason).toContain('vol-new');
    expect(describeCalls()).toBe(2);
  });

  it('withholds when the EC2 client targets another region than Cloud Control', async () => {
    const read = model({ sdb: true, xvda: false });
    await driftRead(read);
    regions.ec2 = 'us-west-2';
    const result = await revert(model({ sdb: true, xvda: true }), read);
    expect(result.withheld?.[0]?.reason).toContain('no EC2 client in the Cloud Control region');
    expect(describeCalls()).toBe(0);
  });

  it('refuses a revert recorded in another region before the arming re-read', async () => {
    const read = model({ sdb: true, xvda: false });
    await driftRead(read);
    await expect(
      revert(model({ sdb: true, xvda: true }), read, { ...REVERT, expectedRegion: 'us-west-2' })
    ).rejects.toThrow();
    expect(describeCalls()).toBe(0);
    expect(innerUpdate).not.toHaveBeenCalled();
  });

  it('leaves a deploy (no readback) and another type untouched', async () => {
    const read = model({ sdb: true, xvda: false });
    const desired = model({ sdb: true, xvda: true });
    await revert(desired, read, {});
    await provider.update('Q', 'q-1', 'AWS::SQS::Queue', desired, read, REVERT);
    expect(handedBdm(0)).toEqual(desired['BlockDeviceMappings']);
    expect(handedBdm(1)).toEqual(desired['BlockDeviceMappings']);
    expect(describeCalls()).toBe(0);
  });

  it('keeps a withheld path the inner update reported beside its own', async () => {
    innerUpdate.mockImplementation(async () => ({ physicalId: 'i-1', wasReplaced: false, withheld: [{ path: 'Other', reason: 'r' }] }));
    const read = model({ sdb: true, xvda: false });
    const result = await revert(model({ sdb: true, xvda: true }), read);
    expect(result.withheld?.map((w) => w.path)).toEqual(['Other', 'BlockDeviceMappings']);
  });
});
