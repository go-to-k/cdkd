/**
 * go-to-k/cdkd#8482, go-to-k/cdkd#8484 at the wire: the real Cloud Control
 * update pipeline on a template-driven update of an `AWS::EC2::Instance`, the
 * `PatchDocument` it sends. Measured on the handler: a list differing from its
 * read writes every listed device's `DeleteOnTermination` (none where a device
 * declares none), and a list lacking a member its read holds is `NotUpdatable`.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  GetResourceCommand,
  GetResourceRequestStatusCommand,
  UpdateResourceCommand,
} from '@aws-sdk/client-cloudcontrol';

const mockCcSend = vi.fn();
const mockEc2Send = vi.fn();
// DescribeType for the undeclared-empty-member pass (#8078): the members it walks, trimmed.
const INSTANCE_SCHEMA = {
  properties: {
    ImageId: { type: 'string' },
    Tags: { type: 'array', items: { type: 'object', properties: { Key: { type: 'string' }, Value: { type: 'string' } } } },
    BlockDeviceMappings: { type: 'array', items: { $ref: '#/definitions/BlockDeviceMapping' } },
  },
  definitions: {
    BlockDeviceMapping: { type: 'object', properties: { DeviceName: { type: 'string' }, Ebs: { $ref: '#/definitions/Ebs' } } },
    Ebs: { type: 'object', properties: { SnapshotId: { type: 'string' }, VolumeType: { type: 'string' } } },
  },
  createOnlyProperties: ['/properties/ImageId'],
  readOnlyProperties: ['/properties/InstanceId'],
};
const mockCfnSend = vi.fn(async () => ({ Schema: JSON.stringify(INSTANCE_SCHEMA) }));

vi.mock('../../../src/utils/aws-clients.js', () => {
  const region = { region: () => Promise.resolve('us-east-1') };
  return {
    getAwsClients: () => ({
      cloudControl: { send: mockCcSend, config: region },
      ec2: { send: mockEc2Send, config: region },
      cloudFormation: { send: mockCfnSend },
    }),
  };
});
vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn(() => child) };
  return { getLogger: () => ({ child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) };
});
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () => Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));
// The committed snapshots stand in for DescribeType.
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    getTopLevelWriteOnlyProperties: vi.fn(async (type: string) => actual.getSnapshotTopLevelWriteOnlyProperties(type)),
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) => actual.getSnapshotTopLevelWriteOnlyProperties(type)),
    tryGetLiveTopLevelWriteOnlyProperties: vi.fn(async (type: string) => actual.getSnapshotTopLevelWriteOnlyProperties(type)),
  };
});
vi.mock('../../../src/provisioning/read-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getReadOnlyPropertyPaths: vi.fn(async () => ['InstanceId', 'PrivateIp', 'PublicDnsName', 'PublicIp', 'PrivateDnsName', 'VpcId', 'State']),
  getTopLevelDeployAttributeNames: vi.fn(async () => undefined),
}));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  cachedCreateOnlyPropertyPaths: vi.fn(() => Promise.resolve([['ImageId']])),
  getCreateOnlyPropertyPaths: vi.fn(async () => [['ImageId']]),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';

const TYPE = 'AWS::EC2::Instance';
type Bag = Record<string, unknown>;
type Op = { op: string; path: string; value?: unknown };

/** A template bag: the root `true` unless given, /dev/sdb as given. */
function template(sdb: unknown, tag = 'a', root: unknown = true): Bag {
  const ebs = (size: number, flag: unknown): Bag =>
    flag === undefined ? { VolumeSize: size, VolumeType: 'gp3' } : { VolumeSize: size, VolumeType: 'gp3', DeleteOnTermination: flag };
  return {
    ImageId: 'ami-1',
    InstanceType: 't4g.nano',
    Tags: [{ Key: 'Phase', Value: tag }],
    BlockDeviceMappings: [
      { DeviceName: '/dev/xvda', Ebs: ebs(8, root) },
      { DeviceName: '/dev/sdb', Ebs: ebs(1, sdb) },
    ],
  };
}

/** Cloud Control's read, as measured: its own device order, the members AWS filled in. */
function readModel(root: boolean, sdb: boolean): Bag {
  return {
    InstanceId: 'i-1',
    ImageId: 'ami-1',
    InstanceType: 't4g.nano',
    Tags: [{ Key: 'Phase', Value: 'a' }],
    BlockDeviceMappings: [
      {
        DeviceName: '/dev/sdb',
        Ebs: { SnapshotId: '', VolumeType: 'gp3', Encrypted: false, Throughput: 125, Iops: 3000, VolumeSize: 1, DeleteOnTermination: sdb },
      },
      {
        DeviceName: '/dev/xvda',
        Ebs: { SnapshotId: 'snap-1', VolumeType: 'gp3', Encrypted: false, Throughput: 125, Iops: 3000, VolumeSize: 8, DeleteOnTermination: root },
      },
    ],
  };
}

let current: Bag;

function patches(): Op[][] {
  return mockCcSend.mock.calls
    .map((c) => c[0])
    .filter((c): c is UpdateResourceCommand => c instanceof UpdateResourceCommand)
    .map((c) => JSON.parse(c.input.PatchDocument!) as Op[]);
}

const mappingsOp = (patch: Op[]): Op | undefined => patch.find((o) => o.path.startsWith('/BlockDeviceMappings'));

describe('a Cloud Control instance deploy sends only the DeleteOnTermination the template changed (go-to-k/cdkd#8482, #8484)', () => {
  let provider: CloudControlProvider;
  beforeEach(() => {
    mockCcSend.mockReset();
    mockEc2Send.mockReset();
    // The root's flag was cleared out of band.
    current = readModel(false, true);
    mockCcSend.mockImplementation(async (command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return { ResourceDescription: { Identifier: 'i-1', Properties: JSON.stringify(current) } };
      }
      if (command instanceof UpdateResourceCommand) {
        for (const op of JSON.parse(command.input.PatchDocument!) as Op[]) {
          if (op.op === 'add' && op.path.split('/').length === 2) current[op.path.slice(1)] = op.value;
        }
        return { ProgressEvent: { RequestToken: 't-1', OperationStatus: 'IN_PROGRESS' } };
      }
      if (command instanceof GetResourceRequestStatusCommand) {
        return { ProgressEvent: { RequestToken: 't-1', OperationStatus: 'SUCCESS', Identifier: 'i-1' } };
      }
      return {};
    });
    // A DescribeInstances overlay may run on reads; it fails, so Cloud Control's value stays.
    mockEc2Send.mockRejectedValue(new Error('not stubbed'));
    provider = new CloudControlProvider();
    vi.spyOn(provider, 'sleep').mockResolvedValue(undefined);
  });

  const deploy = (desired: Bag, previous: Bag, context?: Bag) =>
    provider.update('Armed', 'i-1', TYPE, desired, previous, context as never);

  it('#8482: a Tags-only deploy leaves BlockDeviceMappings off the patch', async () => {
    await deploy(template(true, 'b'), template(true, 'a'));
    expect(patches()).toHaveLength(1);
    // No list, and no removal of the blank volume's read-back `SnapshotId: ""`
    // either: the handler refused that as NotUpdatable (measured).
    expect(patches()[0]!.map((o) => o.path)).toEqual(['/Tags']);
    expect(mockCfnSend).toHaveBeenCalled();
  });

  it('#8482: a list that differs only in spelling ("8", "true") sends nothing', async () => {
    const previous = template(true);
    const desired = structuredClone(previous);
    (desired['BlockDeviceMappings'] as Bag[])[0]!['Ebs'] = { VolumeSize: '8', VolumeType: 'gp3', DeleteOnTermination: 'true' };
    const result = await deploy(desired, previous);
    expect(patches()).toHaveLength(0);
    expect(result.sentNothing).toBe(true);
  });

  it('#8484: a flag-only deploy sends the read list, the flag set on the changed device only', async () => {
    await deploy(template(false), template(true));
    expect(patches()).toHaveLength(1);
    const op = mappingsOp(patches()[0]!)!;
    expect(op).toEqual({
      op: 'add',
      path: '/BlockDeviceMappings',
      value: [
        {
          DeviceName: '/dev/sdb',
          Ebs: { SnapshotId: '', VolumeType: 'gp3', Encrypted: false, Throughput: 125, Iops: 3000, VolumeSize: 1, DeleteOnTermination: false },
        },
        // The root's cleared flag is not re-armed: no flag, no write.
        { DeviceName: '/dev/xvda', Ebs: { SnapshotId: 'snap-1', VolumeType: 'gp3', Encrypted: false, Throughput: 125, Iops: 3000, VolumeSize: 8 } },
      ],
    });
  });

  it('a flag change beside a Tags change sends both, the root still without a flag', async () => {
    await deploy(template(false, 'b'), template(true, 'a'));
    const patch = patches()[0]!;
    expect(patch.map((o) => o.path).sort()).toEqual(['/BlockDeviceMappings', '/Tags']);
    const list = mappingsOp(patch)!.value as Bag[];
    expect(list.map((m) => (m['Ebs'] as Bag)['DeleteOnTermination'])).toEqual([false, undefined]);
  });

  it('arming a device the template sets true sends true there only', async () => {
    current = readModel(false, false);
    await deploy(template(true, 'a', false), template(false, 'a', false));
    const list = mappingsOp(patches()[0]!)!.value as Bag[];
    expect(Object.fromEntries(list.map((m) => [m['DeviceName'], (m['Ebs'] as Bag)['DeleteOnTermination']]))).toEqual({
      '/dev/sdb': true,
      '/dev/xvda': undefined,
    });
  });

  it('a removed DeleteOnTermination is refused before any update, as on the SDK route (#7905)', async () => {
    await expect(deploy(template(undefined), template(true))).rejects.toThrow(/was removed from the template/);
    expect(patches()).toHaveLength(0);
  });

  it('a changed device the read does not list is refused before any update', async () => {
    current = readModel(false, true);
    (current['BlockDeviceMappings'] as Bag[]).splice(0, 1);
    await expect(deploy(template(false), template(true))).rejects.toThrow(/lists no single EBS mapping for \/dev\/sdb/);
    expect(patches()).toHaveLength(0);
  });

  it('a rollback replay restores the recorded flag from the same read list', async () => {
    await deploy(template(true), template(false), { replayingState: true });
    const list = mappingsOp(patches()[0]!)!.value as Bag[];
    expect(list.map((m) => (m['Ebs'] as Bag)['DeleteOnTermination'])).toEqual([true, undefined]);
  });

  it('a change beyond DeleteOnTermination keeps the template list (the handler decides)', async () => {
    const desired = template(true);
    ((desired['BlockDeviceMappings'] as Bag[])[1]!['Ebs'] as Bag)['VolumeSize'] = 2;
    await deploy(desired, template(true));
    expect(mappingsOp(patches()[0]!)!.value).toEqual(desired['BlockDeviceMappings']);
  });

  it('drift --revert is left to the arming gate (#8477): its list still goes out', async () => {
    // Both flags false: the arming gate strips nothing, so each element equals the live one.
    current = readModel(false, false);
    const read = readModel(false, false);
    const desired = { ...readModel(false, false), Tags: [{ Key: 'Phase', Value: 'b' }] };
    await provider.update('Armed', 'i-1', TYPE, desired, read, { desiredFromAwsReadback: true } as never);
    expect(mappingsOp(patches()[0]!)).toBeDefined();
    // The blank volume's read-back `SnapshotId: ""` stays in the list: the
    // #8078 pass removes nothing under it (removing one is NotUpdatable).
    expect(patches()[0]!.filter((o) => o.op === 'remove')).toEqual([]);
    const sdb = (mappingsOp(patches()[0]!)!.value as Bag[]).find((m) => m['DeviceName'] === '/dev/sdb')!;
    expect((sdb['Ebs'] as Bag)['SnapshotId']).toBe('');
  });
});
