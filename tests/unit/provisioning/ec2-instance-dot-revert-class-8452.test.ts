import { describe, it, expect, vi } from 'vite-plus/test';

const AMI = 'ami-0123456789abcdef0';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => {
    // DescribeImages: an AL2023-shaped AMI, a gp3 8 GiB root at /dev/xvda.
    const send = vi.fn(() =>
      Promise.resolve({
        Images: [
          {
            ImageId: 'ami-0123456789abcdef0',
            BlockDeviceMappings: [
              { DeviceName: '/dev/xvda', Ebs: { VolumeType: 'gp3', VolumeSize: 8, SnapshotId: 'snap-0aaaaaaaaaaaaaaaa' } },
            ],
          },
        ],
      })
    );
    const client = { send, config: { region: () => Promise.resolve('us-east-1') } };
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
import { revertComparedMappings } from '../../../src/provisioning/providers/ec2/instance-delete-on-termination.js';
import {
  forgetDetectedInstanceVolumes,
  recordDetectedInstanceVolumes,
} from '../../../src/provisioning/providers/ec2/instance-volume-identity.js';

/**
 * go-to-k/cdkd#8452, the class: a `cdkd drift --revert` of an instance's
 * `Ebs.DeleteOnTermination` against a baseline in ANY device order and with
 * ANY subset of the read's members declared, through `update()`'s gate on
 * the read as the drift comparison projects it. Over every order of three
 * devices × every declared/live flag combination × rotating member subsets:
 * while each mapping declares every member the launch did not derive
 * (`REQUIRED`), the plan clears exactly the declared `false` flags that
 * differ from the read, and sets a declared `true` that differs only on
 * identity proof (go-to-k/cdkd#8463: the drift read's volume at each device
 * and the recorded image), in any order and with any declared subset, and
 * never without it; it never sends an undeclared flag; otherwise, and
 * whenever a declared member changed out of band, it sends nothing.
 */

type Bag = Record<string, unknown>;

const DEVICES = ['/dev/xvda', '/dev/sdb', '/dev/sdc'] as const;
const READ: Record<string, Bag> = {
  '/dev/xvda': { VolumeType: 'gp3', VolumeSize: 8, Iops: 3000, Throughput: 125, Encrypted: false, SnapshotId: 'snap-0aaaaaaaaaaaaaaaa' },
  '/dev/sdb': { VolumeType: 'gp2', VolumeSize: 1, Iops: 100, Encrypted: false, SnapshotId: '' },
  '/dev/sdc': { VolumeType: 'gp3', VolumeSize: 2, Iops: 3000, Throughput: 125, Encrypted: true, KmsKeyId: 'arn:aws:kms:us-east-1:000000000000:key/k', SnapshotId: '' },
};
/** The members of each volume with no launch value: a new volume's size, a non-gp2 type. */
const REQUIRED: Record<string, readonly string[]> = {
  '/dev/xvda': [],
  '/dev/sdb': ['VolumeSize'],
  '/dev/sdc': ['VolumeType', 'VolumeSize'],
};
const MEMBER_SUBSETS: ReadonlyArray<readonly string[]> = [
  [],
  ['VolumeSize'],
  ['VolumeType', 'VolumeSize'],
  ['Iops', 'Encrypted', 'SnapshotId'],
  ['VolumeType', 'VolumeSize', 'Iops', 'Encrypted', 'SnapshotId'],
];
const DECLARED = [undefined, true, false] as const;
const LIVE = [true, false] as const;

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest])
  );
}

function product<T>(choices: readonly T[], n: number): T[][] {
  return n === 0 ? [[]] : product(choices, n - 1).flatMap((head) => choices.map((c) => [...head, c]));
}

const provider = new EC2Provider();

/** Record the drift read of `read` (one volume per device) when `proven`, else none. */
function detect(read: unknown[], proven: boolean): void {
  forgetDetectedInstanceVolumes();
  if (!proven) return;
  const instance = {
    ImageId: AMI,
    BlockDeviceMappings: DEVICES.map((d) => ({ DeviceName: d, Ebs: { VolumeId: `vol${d.replace(/\//g, '-')}` } })),
  };
  recordDetectedInstanceVolumes('i-1', instance, read);
}

async function revertPlan(desired: unknown[], read: unknown[], proven = true) {
  detect(read, proven);
  const after = { ImageId: AMI, BlockDeviceMappings: desired };
  const before = { ImageId: AMI, BlockDeviceMappings: read };
  const context = { desiredFromAwsReadback: true, revertRecordedImageId: AMI } as never;
  return (
    provider.planInstanceMemberUpdates(
      'Inst',
      'i-1',
      'AWS::EC2::Instance',
      after,
      before,
      context,
      await revertComparedMappings(provider, 'Inst', after, before, context)
    ).deleteOnTermination ?? []
  );
}

describe('drift --revert DeleteOnTermination over the order × declaration space (go-to-k/cdkd#8452)', () => {
  it('sends exactly the declared flags that differ, never an undeclared one', async () => {
    let cases = 0;
    let flipCases = 0;
    let reordered = 0;
    let incomplete = 0;
    let armed = 0;
    let armedReordered = 0;
    let armedSparse = 0;
    for (const order of permutations(DEVICES)) {
      for (const declared of product(DECLARED, 3)) {
        for (const [live, shape] of product(LIVE, 3).flatMap((l) => [
          [l, 'required'] as const,
          [l, 'rotated'] as const,
          [l, 'full'] as const,
        ])) {
          const at = (device: string) => DEVICES.indexOf(device as (typeof DEVICES)[number]);
          const read = DEVICES.map((d, i) => ({ DeviceName: d, Ebs: { DeleteOnTermination: live[i], ...READ[d] } }));
          const desired = order.map((d, pos) => {
            const i = at(d);
            const rotated = MEMBER_SUBSETS[(cases + pos) % MEMBER_SUBSETS.length]!;
            const members =
              shape === 'full'
                ? Object.keys(READ[d]!)
                : shape === 'required'
                  ? [...new Set([...rotated, ...REQUIRED[d]!])]
                  : rotated;
            const ebs: Bag = Object.fromEntries(members.filter((m) => m in READ[d]!).map((m) => [m, READ[d]![m]]));
            if (declared[i] !== undefined) ebs['DeleteOnTermination'] = declared[i];
            return { DeviceName: d, Ebs: ebs };
          });
          // A volume whose read keeps a member the baseline lacks is not the
          // launched one: the whole mapping list differs beyond the flag.
          const complete = desired.every((m) =>
            REQUIRED[m.DeviceName]!.every((member) => member in m.Ebs)
          );
          const expected = complete
            ? order
                .filter((d) => declared[at(d)] !== undefined && declared[at(d)] !== live[at(d)])
                .map((d) => ({ DeviceName: d, DeleteOnTermination: declared[at(d)] }))
            : [];
          const flips = await revertPlan(desired, read);
          expect(flips, JSON.stringify({ order, declared, live })).toEqual(expected);
          for (const f of flips) expect(declared[at(f.DeviceName)]).toBe(f.DeleteOnTermination);
          // Without the drift read's volume record, setting a flag true
          // (arming the volume for deletion) is never sent; clearing still is.
          expect(await revertPlan(desired, read, false), JSON.stringify({ order, declared, live, proven: false })).toEqual(
            expected.filter((f) => f.DeleteOnTermination === false)
          );
          cases++;
          if (!complete) incomplete++;
          if (expected.length > 0) flipCases++;
          if (order.join() !== DEVICES.join() && expected.length > 0) reordered++;
          if (expected.some((f) => f.DeleteOnTermination)) {
            armed++;
            if (order.join() !== DEVICES.join()) armedReordered++;
            if (shape !== 'full') armedSparse++;
          }
        }
      }
    }
    expect(cases).toBe(6 * 27 * 8 * 3);
    expect(incomplete).toBe(1080);
    expect(flipCases).toBe(1976);
    expect(reordered).toBe(1641);
    // Every case #8452 withheld (1092) plus the 91 it armed on the old proof.
    expect(armed).toBe(1183);
    expect(armedReordered).toBe(983);
    expect(armedSparse).toBe(637);
});

  it('a declared member changed out of band sends nothing, in any order', async () => {
    let cases = 0;
    for (const order of permutations(DEVICES)) {
      for (const changed of DEVICES) {
        for (const member of ['VolumeType', 'VolumeSize', 'Iops', 'Encrypted', 'SnapshotId']) {
          const read = DEVICES.map((d) => ({ DeviceName: d, Ebs: { DeleteOnTermination: false, ...READ[d] } }));
          const desired = order.map((d) => {
            const ebs: Bag = { ...READ[d], DeleteOnTermination: true };
            if (d === changed) ebs[member] = member === 'Encrypted' ? !READ[d]![member] : `${String(READ[d]![member])}x`;
            return { DeviceName: d, Ebs: ebs };
          });
          expect(await revertPlan(desired, read), `${order.join()} ${changed} ${member}`).toEqual([]);
          cases++;
        }
      }
    }
    expect(cases).toBe(6 * 3 * 5);
  });
});
