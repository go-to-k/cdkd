import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DescribeImagesCommand,
  DescribeInstancesCommand,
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
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import {
  pairBlockDeviceMappings,
  revertMappingsDifferOnlyInDeleteOnTermination,
} from '../../../src/provisioning/providers/ec2/instance-delete-on-termination.js';
import { instanceBlockDeviceMappingsChangeReplaces } from '../../../src/analyzer/replacement-rules/predicates.js';
import type { ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8452: `cdkd drift --revert` of an `AWS::EC2::Instance`
 * `Ebs.DeleteOnTermination` pairs the read and the baseline by device, and
 * compares only the members the baseline declares. Nothing it does not
 * declare is ever sent.
 */

const TYPE = 'AWS::EC2::Instance';
const AMI = 'ami-0123456789abcdef0';
const REVERT = { desiredFromAwsReadback: true } as never;

type Bag = Record<string, unknown>;

/** Full volume reads, as `readCurrentState` builds them from DescribeVolumes. */
const READ_MEMBERS: Record<string, Bag> = {
  '/dev/xvda': {
    VolumeType: 'gp3',
    VolumeSize: 8,
    Iops: 3000,
    Throughput: 125,
    Encrypted: false,
    SnapshotId: 'snap-0aaaaaaaaaaaaaaaa',
  },
  '/dev/sdb': { VolumeType: 'gp2', VolumeSize: 1, Iops: 100, Encrypted: false, SnapshotId: '' },
  '/dev/sdc': { VolumeType: 'gp2', VolumeSize: 2, Iops: 100, Encrypted: false, SnapshotId: '' },
};

function readMapping(device: string, dot: boolean): Bag {
  return { DeviceName: device, Ebs: { DeleteOnTermination: dot, ...READ_MEMBERS[device] } };
}

function plan(provider: EC2Provider, desired: unknown[], read: unknown[], context: unknown = REVERT) {
  return provider.planInstanceMemberUpdates(
    'Inst',
    'i-1',
    TYPE,
    { ImageId: AMI, BlockDeviceMappings: desired },
    { ImageId: AMI, BlockDeviceMappings: read },
    context as never
  ).deleteOnTermination;
}

describe('drift --revert DeleteOnTermination pairing (go-to-k/cdkd#8452)', () => {
  let provider: EC2Provider;
  beforeEach(() => {
    mockSend.mockReset();
    provider = new EC2Provider();
  });

  it('reverts a flag when the template lists its devices in another order than the read', () => {
    // Every member the read holds is declared, /dev/sdb before the root.
    const desired = [
      { DeviceName: '/dev/sdb', Ebs: { ...READ_MEMBERS['/dev/sdb'], DeleteOnTermination: true } },
      { DeviceName: '/dev/xvda', Ebs: { ...READ_MEMBERS['/dev/xvda'], DeleteOnTermination: true } },
    ];
    const read = [readMapping('/dev/xvda', true), readMapping('/dev/sdb', false)];
    expect(plan(provider, desired, read)).toEqual([
      { DeviceName: '/dev/sdb', DeleteOnTermination: true },
    ]);
  });

  it('disarms a declared false on a sparse template baseline flipped to true out of band', () => {
    const desired = [
      { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, VolumeType: 'gp2', DeleteOnTermination: false } },
    ];
    const read = [readMapping('/dev/sdb', true)];
    expect(plan(provider, desired, read)).toEqual([
      { DeviceName: '/dev/sdb', DeleteOnTermination: false },
    ]);
  });

  it('accepts CloudFormation stringly scalars on the declared side', () => {
    const desired = [
      { DeviceName: '/dev/sdb', Ebs: { VolumeSize: '1', Encrypted: 'false', DeleteOnTermination: 'false' } },
    ];
    expect(plan(provider, desired, [readMapping('/dev/sdb', true)])).toEqual([
      { DeviceName: '/dev/sdb', DeleteOnTermination: false },
    ]);
  });

  it('never sends a flag the baseline does not declare, whatever the read holds', () => {
    const desired = [{ DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1 } }];
    expect(plan(provider, desired, [readMapping('/dev/sdb', false)])).toBeUndefined();
    expect(plan(provider, desired, [readMapping('/dev/sdb', true)])).toBeUndefined();
  });

  it('sends nothing when a declared member other than the flag differs', () => {
    const desired = [{ DeviceName: '/dev/sdb', Ebs: { VolumeSize: 5, DeleteOnTermination: true } }];
    expect(plan(provider, desired, [readMapping('/dev/sdb', false)])).toBeUndefined();
  });

  it('sends nothing when a declared member is absent from the read', () => {
    const desired = [
      { DeviceName: '/dev/sdb', Ebs: { KmsKeyId: 'alias/aws/ebs', DeleteOnTermination: true } },
    ];
    expect(plan(provider, desired, [readMapping('/dev/sdb', false)])).toBeUndefined();
  });

  it('sends nothing when a device pairs with none on the other side', () => {
    const sdb = { DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: true } };
    // A declared EBS device the read lacks.
    expect(
      plan(provider, [sdb, { DeviceName: '/dev/sdc', Ebs: { DeleteOnTermination: true } }], [
        readMapping('/dev/sdb', false),
      ])
    ).toBeUndefined();
    // A read device the baseline lacks.
    expect(
      plan(provider, [sdb], [readMapping('/dev/sdb', false), readMapping('/dev/sdc', true)])
    ).toBeUndefined();
  });

  it('a declared NoDevice mapping the read never reports needs no partner (go-to-k/cdkd#8438)', () => {
    const desired = [
      { DeviceName: '/dev/sdd', NoDevice: {} },
      { DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: true } },
    ];
    expect(plan(provider, desired, [readMapping('/dev/sdb', false)])).toEqual([
      { DeviceName: '/dev/sdb', DeleteOnTermination: true },
    ]);
    // ...but a live volume at its device is a difference.
    expect(
      plan(provider, desired, [readMapping('/dev/sdb', false), { DeviceName: '/dev/sdd', Ebs: { DeleteOnTermination: true } }])
    ).toBeUndefined();
  });

  it('compares the mapping members beside Ebs, and Ebs presence, too', () => {
    const read = [readMapping('/dev/sdb', false)];
    // A declared VirtualName the read does not hold.
    expect(
      plan(provider, [{ DeviceName: '/dev/sdb', VirtualName: 'ephemeral0', Ebs: { DeleteOnTermination: true } }], read)
    ).toBeUndefined();
    // A bare declared device beside a live volume, and the read's flag not declared.
    expect(revertMappingsDifferOnlyInDeleteOnTermination(read, [{ DeviceName: '/dev/sdb' }])).toBe(false);
    // Positional fallback (a repeated name) still compares DeviceName.
    expect(
      revertMappingsDifferOnlyInDeleteOnTermination(
        [readMapping('/dev/sdb', false), readMapping('/dev/sdb', false)],
        [
          { DeviceName: '/dev/sdc', Ebs: { DeleteOnTermination: true } },
          { DeviceName: '/dev/sdc', Ebs: { DeleteOnTermination: true } },
        ]
      )
    ).toBe(false);
  });

  it('falls back to position when a device name repeats', () => {
    const desired = [
      { DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: true } },
      { DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: false } },
    ];
    const read = [readMapping('/dev/sdb', false), readMapping('/dev/sdb', false)];
    expect(pairBlockDeviceMappings(desired, read)).toEqual(read);
    expect(revertMappingsDifferOnlyInDeleteOnTermination(read, desired)).toBe(true);
  });

  it('a deploy (template against template) still pairs by position and replaces on a reorder', () => {
    const a = { DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8, DeleteOnTermination: true } };
    const b = { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, DeleteOnTermination: false } };
    const bFlipped = { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, DeleteOnTermination: true } };
    expect(instanceBlockDeviceMappingsChangeReplaces([a, b], [bFlipped, a])).toBe(true);
    expect(plan(provider, [bFlipped, a], [a, b], {})).toBeUndefined();
    expect(plan(provider, [a, bFlipped], [a, b], {})).toEqual([
      { DeviceName: '/dev/sdb', DeleteOnTermination: true },
    ]);
  });

  it('end to end: the instance read in AWS order drifts on the flag only, and the revert plans it', async () => {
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
                    { DeviceName: '/dev/xvda', Ebs: { VolumeId: 'vol-a', DeleteOnTermination: true } },
                    { DeviceName: '/dev/sdb', Ebs: { VolumeId: 'vol-b', DeleteOnTermination: true } },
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
            { VolumeId: 'vol-a', ...READ_MEMBERS['/dev/xvda'], Size: 8 },
            { VolumeId: 'vol-b', ...READ_MEMBERS['/dev/sdb'], Size: 1 },
          ],
        });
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
    // Template order: /dev/sdb first; it declares false, flipped to true out of band.
    const properties = {
      ImageId: AMI,
      BlockDeviceMappings: [
        { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, VolumeType: 'gp2', DeleteOnTermination: false } },
        { DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8, VolumeType: 'gp3', DeleteOnTermination: true } },
      ],
    };
    const resource = { resourceType: TYPE, physicalId: 'i-1', properties, attributes: {} } as unknown as ResourceState;
    const aws = (await provider.readCurrentState('i-1', 'Inst', TYPE, properties)) as Bag;
    const changes = await computeDriftChanges({
      resource,
      logicalId: 'Inst',
      provider,
      comparisonBaseline: properties,
      aws,
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(changes.map((c) => c.path)).toEqual(['BlockDeviceMappings']);
    expect(plan(provider, properties.BlockDeviceMappings, aws['BlockDeviceMappings'] as unknown[])).toEqual([
      { DeviceName: '/dev/sdb', DeleteOnTermination: false },
    ]);
    // Once the flag is back, the out-of-order template compares clean.
    const reverted = {
      ...aws,
      BlockDeviceMappings: (aws['BlockDeviceMappings'] as Bag[]).map((m) =>
        m['DeviceName'] === '/dev/sdb' ? { ...m, Ebs: { ...(m['Ebs'] as Bag), DeleteOnTermination: false } } : m
      ),
    };
    const after = await computeDriftChanges({
      resource,
      logicalId: 'Inst',
      provider,
      comparisonBaseline: properties,
      aws: reverted,
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(after).toEqual([]);
  });
});
