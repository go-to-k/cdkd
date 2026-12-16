import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DescribeImagesCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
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
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import {
  pairBlockDeviceMappings,
  revertComparedMappings,
  revertMappingsDifferOnlyInDeleteOnTermination,
} from '../../../src/provisioning/providers/ec2/instance-delete-on-termination.js';
import { instanceBlockDeviceMappingsChangeReplaces } from '../../../src/analyzer/replacement-rules/predicates.js';
import type { ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8452: `cdkd drift --revert` of an `AWS::EC2::Instance`
 * `Ebs.DeleteOnTermination` pairs the read and the baseline by device, and
 * compares them in every member but the flag, the read as the drift
 * comparison projects it against the template. Only a declared flag is sent,
 * and nothing for a volume the read shows is not the launched one (an
 * encryption-only swap is a documented residual).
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

/** The AL2023-shaped AMI: a gp3 8 GiB root at /dev/xvda. */
function amiOnly(): void {
  mockSend.mockImplementation((command: unknown) =>
    Promise.resolve(
      command instanceof DescribeImagesCommand
        ? {
            Images: [
              {
                ImageId: AMI,
                BlockDeviceMappings: [
                  { DeviceName: '/dev/xvda', Ebs: { VolumeType: 'gp3', VolumeSize: 8, SnapshotId: 'snap-0aaaaaaaaaaaaaaaa' } },
                ],
              },
            ],
          }
        : {}
    )
  );
}

/** `update()`'s plan: the revert gate reads the read as the drift comparison projects it. */
async function plan(
  provider: EC2Provider,
  desired: unknown[],
  read: unknown[],
  context: unknown = REVERT,
  template?: unknown[] | Record<string, unknown>
) {
  if (template !== undefined) {
    const given = Array.isArray(template) ? { BlockDeviceMappings: template } : template;
    context = { ...(context as object), revertTemplateProperties: given };
  }
  const after = { ImageId: AMI, BlockDeviceMappings: desired };
  const before = { ImageId: AMI, BlockDeviceMappings: read };
  return provider.planInstanceMemberUpdates(
    'Inst',
    'i-1',
    TYPE,
    after,
    before,
    context as never,
    await revertComparedMappings(provider, 'Inst', after, before, context as never)
  ).deleteOnTermination;
}

describe('drift --revert DeleteOnTermination pairing (go-to-k/cdkd#8452)', () => {
  let provider: EC2Provider;
  beforeEach(() => {
    mockSend.mockReset();
    amiOnly();
    provider = new EC2Provider();
  });

  it('clears a flag when the template lists its devices in another order than the read', async () => {
    // Every member the read holds is declared, /dev/sdb before the root.
    const desired = [
      { DeviceName: '/dev/sdb', Ebs: { ...READ_MEMBERS['/dev/sdb'], DeleteOnTermination: false } },
      { DeviceName: '/dev/xvda', Ebs: { ...READ_MEMBERS['/dev/xvda'], DeleteOnTermination: true } },
    ];
    const read = [readMapping('/dev/xvda', true), readMapping('/dev/sdb', true)];
    expect(await plan(provider, desired, read)).toEqual([
      { DeviceName: '/dev/sdb', DeleteOnTermination: false },
    ]);
  });

  it('never sets a flag true without identity proof (go-to-k/cdkd#8463), in any order', async () => {
    const full = (device: string, dot: boolean) => ({ DeviceName: device, Ebs: { ...READ_MEMBERS[device], DeleteOnTermination: dot } });
    // Same order, every member (the proof cdkd used before #8452): withheld
    // too: this revert holds no recorded image and no drift read record.
    warnSpy.mockClear();
    expect(
      await plan(provider, [full('/dev/xvda', true), full('/dev/sdb', true)], [readMapping('/dev/xvda', true), readMapping('/dev/sdb', false)])
    ).toBeUndefined();
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('names no image the instance was launched from');
    // Another order: withheld with a warning naming the device and the next step.
    warnSpy.mockClear();
    expect(
      await plan(provider, [full('/dev/sdb', true), full('/dev/xvda', true)], [readMapping('/dev/xvda', true), readMapping('/dev/sdb', false)])
    ).toBeUndefined();
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('not set to true on /dev/sdb');
    expect(warned).toContain('aws ec2 modify-instance-attribute');
    // A sparse template, same order: withheld (the volume's identity is unproven).
    expect(
      await plan(provider, [{ DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, VolumeType: 'gp2', DeleteOnTermination: true } }], [readMapping('/dev/sdb', false)])
    ).toBeUndefined();
    // Clearing beside a withheld arming still goes out.
    expect(
      await plan(
        provider,
        [
          { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, DeleteOnTermination: false } },
          { DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8, DeleteOnTermination: true } },
        ],
        [readMapping('/dev/xvda', false), readMapping('/dev/sdb', true)]
      )
    ).toEqual([{ DeviceName: '/dev/sdb', DeleteOnTermination: false }]);
  });

  it('update() reports a withheld true (and a partial read) for drift --revert to name', async () => {
    const full = (device: string, dot: boolean) => ({ DeviceName: device, Ebs: { ...READ_MEMBERS[device], DeleteOnTermination: dot } });
    const desired = { ImageId: AMI, BlockDeviceMappings: [full('/dev/sdb', true), full('/dev/xvda', true)] };
    const read = { ImageId: AMI, BlockDeviceMappings: [readMapping('/dev/xvda', true), readMapping('/dev/sdb', false)] };
    const result = await provider.update('Inst', 'i-1', TYPE, desired, read, {
      desiredFromAwsReadback: true,
      changedProperties: new Set(['BlockDeviceMappings']),
    } as never);
    expect(result.withheld).toEqual([
      { path: 'BlockDeviceMappings', reason: expect.stringContaining('not set to true on /dev/sdb') },
    ]);
    const partial = {
      ImageId: AMI,
      BlockDeviceMappings: [
        { DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: true } },
        { DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: true } },
      ],
    };
    const disarm = { ImageId: AMI, BlockDeviceMappings: [full('/dev/sdb', false), full('/dev/xvda', true)] };
    const unread = await provider.update('Inst', 'i-1', TYPE, disarm, partial, {
      desiredFromAwsReadback: true,
      changedProperties: new Set(['BlockDeviceMappings']),
    } as never);
    expect(unread.withheld).toEqual([
      { path: 'BlockDeviceMappings', reason: expect.stringContaining('could not read the volume details') },
    ]);
    // A deploy never reports one.
    const deploy = await provider.update('Inst', 'i-1', TYPE, desired, read, {} as never);
    expect(deploy.withheld).toBeUndefined();
  });

  it('never arms a device the baseline names twice', async () => {
    const full = (dot: boolean) => ({ DeviceName: '/dev/sdb', Ebs: { ...READ_MEMBERS['/dev/sdb'], DeleteOnTermination: dot } });
    expect(await plan(provider, [full(true), full(false)], [readMapping('/dev/sdb', false), readMapping('/dev/sdb', true)])).toEqual([
      { DeviceName: '/dev/sdb', DeleteOnTermination: false },
    ]);
    // Named twice with one arming flip: ambiguous, withheld, and the warning says why.
    warnSpy.mockClear();
    expect(await plan(provider, [full(true), full(false)], [readMapping('/dev/sdb', false), readMapping('/dev/sdb', false)])).toBeUndefined();
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('name a device twice or not at all');
    // Named once in the baseline, twice in the read: nothing pairs, nothing is sent.
    const fullAt = (device: string, dot: boolean) => ({ DeviceName: device, Ebs: { ...READ_MEMBERS[device], DeleteOnTermination: dot } });
    expect(
      await plan(provider, [fullAt('/dev/sdb', true), fullAt('/dev/xvda', true)], [readMapping('/dev/sdb', false), readMapping('/dev/sdb', true)])
    ).toBeUndefined();
  });

  it('disarms a declared false on a sparse template baseline flipped to true out of band', async () => {
    const desired = [
      { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, VolumeType: 'gp2', DeleteOnTermination: false } },
    ];
    const read = [readMapping('/dev/sdb', true)];
    expect(await plan(provider, desired, read)).toEqual([
      { DeviceName: '/dev/sdb', DeleteOnTermination: false },
    ]);
  });

  it('accepts CloudFormation stringly scalars on the declared side', async () => {
    const desired = [
      { DeviceName: '/dev/sdb', Ebs: { VolumeSize: '1', Encrypted: 'false', DeleteOnTermination: 'false' } },
    ];
    expect(await plan(provider, desired, [readMapping('/dev/sdb', true)])).toEqual([
      { DeviceName: '/dev/sdb', DeleteOnTermination: false },
    ]);
  });

  it('never sends a flag the baseline does not declare, whatever the read holds', async () => {
    const desired = [{ DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1 } }];
    expect(await plan(provider, desired, [readMapping('/dev/sdb', false)])).toBeUndefined();
    expect(await plan(provider, desired, [readMapping('/dev/sdb', true)])).toBeUndefined();
  });

  it('sends nothing when a declared member other than the flag differs', async () => {
    const desired = [{ DeviceName: '/dev/sdb', Ebs: { VolumeSize: 5, DeleteOnTermination: false } }];
    expect(await plan(provider, desired, [readMapping('/dev/sdb', true)])).toBeUndefined();
  });

  it('sends nothing when a declared member is absent from the read', async () => {
    const desired = [
      { DeviceName: '/dev/sdb', Ebs: { KmsKeyId: 'alias/aws/ebs', DeleteOnTermination: false } },
    ];
    expect(await plan(provider, desired, [readMapping('/dev/sdb', true)])).toBeUndefined();
  });

  it('sends nothing when a device pairs with none on the other side', async () => {
    // A new volume's size has no launch value, so /dev/sdb declares it.
    const sdb = { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, DeleteOnTermination: false } };
    expect(await plan(provider, [sdb], [readMapping('/dev/sdb', true)])).toEqual([
      { DeviceName: '/dev/sdb', DeleteOnTermination: false },
    ]);
    // A declared EBS device the read lacks.
    expect(await plan(provider, [sdb, { DeviceName: '/dev/sdc', Ebs: { DeleteOnTermination: false } }], [
        readMapping('/dev/sdb', true),
      ])
    ).toBeUndefined();
    // A read device the baseline lacks.
    expect(await plan(provider, [sdb], [readMapping('/dev/sdb', true), readMapping('/dev/sdc', false)])
    ).toBeUndefined();
  });

  it('a declared NoDevice mapping the read never reports needs no partner (go-to-k/cdkd#8438)', async () => {
    const desired = [
      { DeviceName: '/dev/sdd', NoDevice: {} },
      { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, DeleteOnTermination: false } },
    ];
    expect(await plan(provider, desired, [readMapping('/dev/sdb', true)])).toEqual([
      { DeviceName: '/dev/sdb', DeleteOnTermination: false },
    ]);
    // ...but a live volume at its device is a difference.
    expect(await plan(provider, desired, [readMapping('/dev/sdb', true), { DeviceName: '/dev/sdd', Ebs: { ...READ_MEMBERS['/dev/sdb'], DeleteOnTermination: false } }])
    ).toBeUndefined();
  });

  it('compares the mapping members beside Ebs, and Ebs presence, too', async () => {
    const read = [readMapping('/dev/sdb', true)];
    // A declared VirtualName the read does not hold.
    expect(await plan(provider, [{ DeviceName: '/dev/sdb', VirtualName: 'ephemeral0', Ebs: { VolumeSize: 1, DeleteOnTermination: false } }], read)
    ).toBeUndefined();
    // A bare declared device beside a live volume, and the read's flag not declared.
    expect(revertMappingsDifferOnlyInDeleteOnTermination(read, [{ DeviceName: '/dev/sdb' }])).toBe(false);
    // Positional fallback (a repeated name) still compares DeviceName.
    expect(
      revertMappingsDifferOnlyInDeleteOnTermination(
        [readMapping('/dev/sdb', true), readMapping('/dev/sdb', true)],
        [
          { DeviceName: '/dev/sdc', Ebs: { DeleteOnTermination: false } },
          { DeviceName: '/dev/sdc', Ebs: { DeleteOnTermination: false } },
        ]
      )
    ).toBe(false);
  });

  it('sends nothing for a volume replaced out of band (a member the read keeps that the baseline lacks)', async () => {
    // An observed capture holding only the flag (a volume read that failed at
    // capture), and a 100 GiB gp3 volume there now: neither its size nor its
    // type is a launch value, so no flag is sent for it.
    const sparse = [{ DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: false } }];
    const replaced = {
      DeviceName: '/dev/sdb',
      Ebs: { DeleteOnTermination: true, VolumeType: 'gp3', VolumeSize: 100, Iops: 3000, Throughput: 125, Encrypted: false, SnapshotId: '' },
    };
    expect(await plan(provider, sparse, [replaced])).toBeUndefined();
    // A template baseline, the same size and type, but restored from another snapshot.
    const declared = [{ DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, VolumeType: 'gp2', DeleteOnTermination: false } }];
    const restored = { DeviceName: '/dev/sdb', Ebs: { ...READ_MEMBERS['/dev/sdb'], SnapshotId: 'snap-0bbbbbbbbbbbbbbbb', DeleteOnTermination: true } };
    expect(await plan(provider, declared, [restored])).toBeUndefined();
    // The same volume as launched: the flag is sent.
    expect(await plan(provider, declared, [readMapping('/dev/sdb', true)])).toEqual([
      { DeviceName: '/dev/sdb', DeleteOnTermination: false },
    ]);
  });

  it('projects the read against the record template, not a sparse baseline standing in for it', async () => {
    // An observed capture holding only the flag; the template declares a
    // 16 GiB root; an 8 GiB volume (the AMI's size) is there now.
    const sparse = [{ DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: false } }];
    const template = [{ DeviceName: '/dev/xvda', Ebs: { VolumeSize: 16, DeleteOnTermination: false } }];
    const read = [readMapping('/dev/xvda', true)];
    expect(await plan(provider, sparse, read, REVERT, template)).toBeUndefined();
    // The baseline alone would have let the AMI's size through.
    expect(await plan(provider, sparse, read)).toEqual([{ DeviceName: '/dev/xvda', DeleteOnTermination: false }]);
  });

  it('a template declaring only a LaunchTemplate derives no member from the AMI', async () => {
    // The LaunchTemplate's own mappings fed the launch, so the AMI-shaped read
    // is no proof the volume is the launched one.
    const sparse = [{ DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: false } }];
    const read = [readMapping('/dev/xvda', true)];
    const template = { BlockDeviceMappings: undefined, LaunchTemplate: { LaunchTemplateId: 'lt-1', Version: '1' } };
    expect(await plan(provider, sparse, read, REVERT, template)).toBeUndefined();
  });

  it('a read without a volume\'s details (DescribeVolumes NotFound) sends nothing', async () => {
    const sparse = [
      { DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: false } },
      { DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: false } },
    ];
    const template = [
      { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 16, DeleteOnTermination: false } },
      { DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: false } },
    ];
    // The partial shape `readCurrentState` falls back to: the flag only.
    const partial = [
      { DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: false } },
      { DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: true } },
    ];
    warnSpy.mockClear();
    expect(await plan(provider, sparse, partial, REVERT, template)).toBeUndefined();
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('could not read the volume details');
  });

  it('a mapping with no name makes arming ambiguous', async () => {
    const unnamed = { Ebs: { ...READ_MEMBERS['/dev/sdc'], DeleteOnTermination: true } };
    const readUnnamed = { Ebs: { ...READ_MEMBERS['/dev/sdc'], DeleteOnTermination: true } };
    const sdb = { DeviceName: '/dev/sdb', Ebs: { ...READ_MEMBERS['/dev/sdb'], DeleteOnTermination: true } };
    expect(await plan(provider, [sdb, unnamed], [readMapping('/dev/sdb', false), readUnnamed])).toBeUndefined();
  });

  it('an unknown AMI cannot prove an empty SnapshotId is the launch value, so nothing is sent', async () => {
    const declared = [{ DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, VolumeType: 'gp2', DeleteOnTermination: true } }];
    mockSend.mockImplementation(() => Promise.reject(Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' })));
    expect(await plan(provider, declared, [readMapping('/dev/sdb', false)])).toBeUndefined();
    // Disarming needs no proof of origin either way: still gated, still nothing.
    const disarm = [{ DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, VolumeType: 'gp2', DeleteOnTermination: false } }];
    expect(await plan(provider, disarm, [readMapping('/dev/sdb', true)])).toBeUndefined();
  });

  it('falls back to position when a device name repeats', async () => {
    const desired = [
      { DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: true } },
      { DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: false } },
    ];
    const flag = { DeviceName: '/dev/sdb', Ebs: { DeleteOnTermination: false } };
    const read = [flag, { ...flag }];
    expect(pairBlockDeviceMappings(desired, read)).toEqual(read);
    expect(revertMappingsDifferOnlyInDeleteOnTermination(read, desired)).toBe(true);
  });

  it('a deploy (template against template) still pairs by position and replaces on a reorder', async () => {
    const a = { DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8, DeleteOnTermination: true } };
    const b = { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, DeleteOnTermination: false } };
    const bFlipped = { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, DeleteOnTermination: true } };
    expect(instanceBlockDeviceMappingsChangeReplaces([a, b], [bFlipped, a])).toBe(true);
    expect(await plan(provider, [bFlipped, a], [a, b], {})).toBeUndefined();
    expect(await plan(provider, [a, bFlipped], [a, b], {})).toEqual([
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
    expect(await plan(provider, properties.BlockDeviceMappings, aws['BlockDeviceMappings'] as unknown[])).toEqual([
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
