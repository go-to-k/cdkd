import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { GetResourceCommand, UpdateResourceCommand } from '@aws-sdk/client-cloudcontrol';

const mockCcSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: () => Promise.resolve([]),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { withCcReadBackDefaultRemovals } from '../../../src/provisioning/cc-read-back-default-paths.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

const VOL = 'AWS::EC2::Volume';
// The read model of a CDK-default `ec2.Volume` (gp2, no iops), measured
// (go-to-k/cdkd#7237): `Iops` is the baseline AWS computed from the size.
const GP2_LIVE = {
  VolumeId: 'vol-1',
  VolumeType: 'gp2',
  Size: 1,
  Iops: 100,
  AvailabilityZone: 'us-east-1a',
  AutoEnableIO: false,
  Encrypted: false,
  MultiAttachEnabled: false,
  Tags: [],
};
const GP2_TEMPLATE = { AvailabilityZone: 'us-east-1a', Size: 2 };
const RESIZE: JsonPatchOp[] = [{ op: 'add', path: '/Size', value: 2 }];
const REMOVE_IOPS: JsonPatchOp = { op: 'remove', path: '/Iops' };
const REMOVE_THROUGHPUT: JsonPatchOp = { op: 'remove', path: '/Throughput' };
// go-to-k/cdkd#8078: the read-back `Tags: []` the template never declares.
const REMOVE_TAGS: JsonPatchOp = { op: 'remove', path: '/Tags' };

describe('withCcReadBackDefaultRemovals: AWS::EC2::Volume (go-to-k/cdkd#7237)', () => {
  it('removes the computed gp2 Iops the template omits from a resize', () => {
    expect(withCcReadBackDefaultRemovals(VOL, RESIZE, GP2_TEMPLATE, GP2_LIVE)).toEqual([
      ...RESIZE,
      REMOVE_IOPS,
    ]);
  });

  it('removes the gp3 Iops and Throughput the template omits (AWS keeps its values)', () => {
    const live = { ...GP2_LIVE, VolumeType: 'gp3', Iops: 3000, Throughput: 125 };
    const desired = { ...GP2_TEMPLATE, VolumeType: 'gp3' };
    expect(withCcReadBackDefaultRemovals(VOL, RESIZE, desired, live)).toEqual([
      ...RESIZE,
      REMOVE_IOPS,
      REMOVE_THROUGHPUT,
    ]);
    // A declared Throughput is the user's.
    expect(
      withCcReadBackDefaultRemovals(VOL, RESIZE, { ...desired, Throughput: 125 }, live)
    ).toEqual([...RESIZE, REMOVE_IOPS]);
  });

  it('removes the gp2 Iops when the template changes the type to gp3', () => {
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/VolumeType', value: 'gp3' }];
    const desired = { AvailabilityZone: 'us-east-1a', Size: 1, VolumeType: 'gp3' };
    expect(withCcReadBackDefaultRemovals(VOL, patch, desired, GP2_LIVE)).toEqual([
      ...patch,
      REMOVE_IOPS,
    ]);
  });

  it('keeps a declared Iops (an io1 volume), whatever the live model holds', () => {
    const live = { ...GP2_LIVE, VolumeType: 'io1', Size: 4, Iops: 100 };
    const desired = { AvailabilityZone: 'us-east-1a', Size: 4, VolumeType: 'io1', Iops: 200 };
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/Iops', value: 200 }];
    expect(withCcReadBackDefaultRemovals(VOL, patch, desired, live)).toBe(patch);
    const resize: JsonPatchOp[] = [{ op: 'add', path: '/Size', value: 8 }];
    expect(withCcReadBackDefaultRemovals(VOL, resize, { ...desired, Size: 8, Iops: 100 }, live)).toBe(
      resize
    );
  });

  it('adds no remove for a live model without Iops', () => {
    const { Iops: _i, ...live } = GP2_LIVE;
    expect(withCcReadBackDefaultRemovals(VOL, RESIZE, GP2_TEMPLATE, live)).toBe(RESIZE);
  });

  it('removes the undeclared gp3 Iops and Throughput when the template changes the type to gp2', () => {
    const live = { ...GP2_LIVE, VolumeType: 'gp3', Iops: 3000, Throughput: 125 };
    const patch: JsonPatchOp[] = [{ op: 'remove', path: '/VolumeType' }];
    const desired = { AvailabilityZone: 'us-east-1a', Size: 1 };
    expect(withCcReadBackDefaultRemovals(VOL, patch, desired, live)).toEqual([
      ...patch,
      REMOVE_IOPS,
      REMOVE_THROUGHPUT,
    ]);
  });
});

// `cdkd drift --revert`: the desired bag is the read-back baseline, so it
// always holds Iops (and, overlaid on the live snapshot, Throughput).
describe('withCcReadBackDefaultRemovals: AWS::EC2::Volume drift --revert (go-to-k/cdkd#7237)', () => {
  // A gp2 volume changed to gp3 out of band (measured: AWS set Iops 3000 and
  // Throughput 125); the revert restores gp2 with the baseline's Iops 100.
  const OOB_GP3_LIVE = { ...GP2_LIVE, VolumeType: 'gp3', Iops: 3000, Throughput: 125 };
  const BASELINE = { ...GP2_LIVE, Throughput: 125 };
  const REVERT_TYPE: JsonPatchOp[] = [
    { op: 'add', path: '/VolumeType', value: 'gp2' },
    { op: 'add', path: '/Iops', value: 100 },
  ];

  it('drops the Iops op and removes Iops and Throughput beside the gp2 it restores', () => {
    expect(withCcReadBackDefaultRemovals(VOL, REVERT_TYPE, BASELINE, OOB_GP3_LIVE, true)).toEqual([
      REVERT_TYPE[0],
      REMOVE_IOPS,
      REMOVE_THROUGHPUT,
    ]);
  });

  it('treats a baseline without VolumeType as gp2 (the CloudFormation default)', () => {
    const { VolumeType: _t, ...baseline } = BASELINE;
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/AutoEnableIO', value: false }];
    expect(withCcReadBackDefaultRemovals(VOL, patch, baseline, GP2_LIVE, true)).toEqual([
      ...patch,
      REMOVE_IOPS,
    ]);
  });

  it('returns the same patch when the refused paths are neither in it nor live', () => {
    const { Iops: _i, ...live } = GP2_LIVE;
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/AutoEnableIO', value: false }];
    expect(withCcReadBackDefaultRemovals(VOL, patch, BASELINE, live, true)).toBe(patch);
  });

  it('sends a gp3 Iops revert (gp3 supports it)', () => {
    const live = { ...OOB_GP3_LIVE, Size: 8, Iops: 4000 };
    const baseline = { ...live, Iops: 3000 };
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/Iops', value: 3000 }];
    expect(withCcReadBackDefaultRemovals(VOL, patch, baseline, live, true)).toBe(patch);
  });

  it('keeps an io1 Iops and drops only the Throughput io1 refuses', () => {
    const live = { ...GP2_LIVE, VolumeType: 'io1', Size: 4, Iops: 100, Throughput: 125 };
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/AutoEnableIO', value: false }];
    expect(withCcReadBackDefaultRemovals(VOL, patch, live, live, true)).toEqual([
      ...patch,
      REMOVE_THROUGHPUT,
    ]);
  });

  it('applies the type rule only to a read-back desired bag', () => {
    // A deploy whose template declares Iops beside gp2 sends it, as
    // CloudFormation would (and AWS refuses it the same way).
    const desired = { ...GP2_TEMPLATE, Iops: 100 };
    expect(withCcReadBackDefaultRemovals(VOL, RESIZE, desired, GP2_LIVE)).toBe(RESIZE);
  });
});

describe('CloudControlProvider.update wiring: AWS::EC2::Volume (go-to-k/cdkd#7237)', () => {
  let sentPatch: JsonPatchOp[] | undefined;

  beforeEach(() => {
    mockCcSend.mockReset();
    sentPatch = undefined;
    mockCcSend.mockImplementation((command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(GP2_LIVE) } });
      }
      if (command instanceof UpdateResourceCommand) {
        sentPatch = JSON.parse(command.input.PatchDocument as string) as JsonPatchOp[];
        return Promise.reject(new Error('stop after UpdateResource'));
      }
      return Promise.reject(new Error(`unexpected command ${String(command)}`));
    });
  });

  it('sends a gp2 resize without the read-back Iops', async () => {
    await new CloudControlProvider()
      .update('Vol', 'vol-1', VOL, GP2_TEMPLATE, { ...GP2_TEMPLATE, Size: 1 })
      .catch(() => undefined);

    expect(mockCcSend.mock.calls.filter(([c]) => c instanceof GetResourceCommand)).toHaveLength(1);
    expect(sentPatch).toEqual([...RESIZE, REMOVE_IOPS, REMOVE_TAGS]);
  });

  it("sends drift --revert's gp2 restore without the baseline's Iops", async () => {
    const live = { ...GP2_LIVE, VolumeType: 'gp3', Iops: 3000, Throughput: 125 };
    mockCcSend.mockImplementation((command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(live) } });
      }
      if (command instanceof UpdateResourceCommand) {
        sentPatch = JSON.parse(command.input.PatchDocument as string) as JsonPatchOp[];
        return Promise.reject(new Error('stop after UpdateResource'));
      }
      return Promise.reject(new Error(`unexpected command ${String(command)}`));
    });
    await new CloudControlProvider()
      .update('Vol', 'vol-1', VOL, { ...live, VolumeType: 'gp2', Iops: 100 }, live, {
        desiredFromAwsReadback: true,
      })
      .catch(() => undefined);

    expect(sentPatch).toEqual([
      { op: 'add', path: '/VolumeType', value: 'gp2' },
      REMOVE_IOPS,
      REMOVE_THROUGHPUT,
      REMOVE_TAGS,
    ]);
  });
});
