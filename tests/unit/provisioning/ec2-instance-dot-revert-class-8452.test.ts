import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => {
    const client = { send: vi.fn(), config: { region: () => Promise.resolve('us-east-1') } };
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

/**
 * go-to-k/cdkd#8452, the class: a `cdkd drift --revert` of an instance's
 * `Ebs.DeleteOnTermination` against a baseline in ANY device order and with
 * ANY subset of the read's members declared. Over every order of three
 * devices × every declared/live flag combination × rotating member subsets,
 * the plan sends exactly the declared flags that differ from the read, and
 * nothing for an undeclared one; a declared member changed out of band sends
 * nothing at all.
 */

type Bag = Record<string, unknown>;

const DEVICES = ['/dev/xvda', '/dev/sdb', '/dev/sdc'] as const;
const READ: Record<string, Bag> = {
  '/dev/xvda': { VolumeType: 'gp3', VolumeSize: 8, Iops: 3000, Throughput: 125, Encrypted: false, SnapshotId: 'snap-0aaaaaaaaaaaaaaaa' },
  '/dev/sdb': { VolumeType: 'gp2', VolumeSize: 1, Iops: 100, Encrypted: false, SnapshotId: '' },
  '/dev/sdc': { VolumeType: 'io2', VolumeSize: 4, Iops: 200, Encrypted: true, KmsKeyId: 'arn:aws:kms:us-east-1:000000000000:key/k', SnapshotId: '' },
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

function revertPlan(desired: unknown[], read: unknown[]) {
  return (
    provider.planInstanceMemberUpdates(
      'Inst',
      'i-1',
      'AWS::EC2::Instance',
      { BlockDeviceMappings: desired },
      { BlockDeviceMappings: read },
      { desiredFromAwsReadback: true } as never
    ).deleteOnTermination ?? []
  );
}

describe('drift --revert DeleteOnTermination over the order × declaration space (go-to-k/cdkd#8452)', () => {
  it('sends exactly the declared flags that differ, never an undeclared one', () => {
    let cases = 0;
    let flipCases = 0;
    let reordered = 0;
    for (const order of permutations(DEVICES)) {
      for (const declared of product(DECLARED, 3)) {
        for (const live of product(LIVE, 3)) {
          const at = (device: string) => DEVICES.indexOf(device as (typeof DEVICES)[number]);
          const read = DEVICES.map((d, i) => ({ DeviceName: d, Ebs: { DeleteOnTermination: live[i], ...READ[d] } }));
          const desired = order.map((d, pos) => {
            const i = at(d);
            const members = MEMBER_SUBSETS[(cases + pos) % MEMBER_SUBSETS.length]!;
            const ebs: Bag = Object.fromEntries(members.filter((m) => m in READ[d]!).map((m) => [m, READ[d]![m]]));
            if (declared[i] !== undefined) ebs['DeleteOnTermination'] = declared[i];
            return { DeviceName: d, Ebs: ebs };
          });
          const expected = order
            .filter((d) => declared[at(d)] !== undefined && declared[at(d)] !== live[at(d)])
            .map((d) => ({ DeviceName: d, DeleteOnTermination: declared[at(d)] }));
          const flips = revertPlan(desired, read);
          expect(flips, JSON.stringify({ order, declared, live })).toEqual(expected);
          for (const f of flips) expect(declared[at(f.DeviceName)]).toBe(f.DeleteOnTermination);
          cases++;
          if (expected.length > 0) flipCases++;
          if (order.join() !== DEVICES.join() && expected.length > 0) reordered++;
        }
      }
    }
    expect(cases).toBe(6 * 27 * 8);
    expect(flipCases).toBe(912);
    expect(reordered).toBe(760);
  });

  it('a declared member changed out of band sends nothing, in any order', () => {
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
          expect(revertPlan(desired, read), `${order.join()} ${changed} ${member}`).toEqual([]);
          cases++;
        }
      }
    }
    expect(cases).toBe(6 * 3 * 5);
  });
});
