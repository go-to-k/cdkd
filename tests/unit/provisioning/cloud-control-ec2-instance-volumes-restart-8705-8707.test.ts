/**
 * go-to-k/cdkd#8705 and go-to-k/cdkd#8707 at the wire: the real Cloud Control
 * update pipeline on a template-driven update of an `AWS::EC2::Instance`.
 *
 * #8705 (measured on a throwaway Cloud Control t3.micro, us-east-1): the
 * handler's read lists every attached volume under `Volumes`, the root
 * included, and detaches each read entry the sent list lacks, so a template's
 * list without the root failed `Unable to detach root volume`. The sent list
 * keeps the read's undeclared entries.
 *
 * #8707 (measured on the same instance): an `EbsOptimized` removal stopped the
 * instance and failed `No attributes specified`, leaving it stopped. cdkd now
 * starts it again, as CloudFormation's rollback does.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  GetResourceCommand,
  GetResourceRequestStatusCommand,
  UpdateResourceCommand,
} from '@aws-sdk/client-cloudcontrol';
import { DescribeInstancesCommand, StartInstancesCommand } from '@aws-sdk/client-ec2';

const mockCcSend = vi.fn();
const mockEc2Send = vi.fn();
const warnMock = vi.hoisted(() => vi.fn());
const INSTANCE_SCHEMA = {
  properties: {
    ImageId: { type: 'string' },
    InstanceType: { type: 'string' },
    EbsOptimized: { type: 'boolean' },
    Volumes: { type: 'array', items: { $ref: '#/definitions/Volume' } },
  },
  definitions: {
    Volume: { type: 'object', properties: { Device: { type: 'string' }, VolumeId: { type: 'string' } } },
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
  const child = { debug: vi.fn(), info: vi.fn(), warn: warnMock, error: vi.fn(), child: vi.fn(() => child) };
  return { getLogger: () => ({ child: () => child, debug: vi.fn(), info: vi.fn(), warn: warnMock, error: vi.fn() }) };
});
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () => Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));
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
import { replayStackRecordsView, withStackRecords } from '../../../src/deployment/stack-records-scope.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::EC2::Instance';
type Bag = Record<string, unknown>;
type Op = { op: string; path: string; value?: unknown };

const ROOT = { Device: '/dev/xvda', VolumeId: 'vol-root' };
const SDF = { Device: '/dev/sdf', VolumeId: 'vol-f' };
const SDG = { Device: '/dev/sdg', VolumeId: 'vol-g' };

let current: Bag;
/** The handler's verdict for the next update, and the instance states it leaves. */
let handler: { fails?: string; states: string[] };

function patches(): Op[][] {
  return mockCcSend.mock.calls
    .map((c) => c[0])
    .filter((c): c is UpdateResourceCommand => c instanceof UpdateResourceCommand)
    .map((c) => JSON.parse(c.input.PatchDocument!) as Op[]);
}
const starts = () => mockEc2Send.mock.calls.filter((c) => c[0] instanceof StartInstancesCommand);
const describes = () => mockEc2Send.mock.calls.filter((c) => c[0] instanceof DescribeInstancesCommand);

describe('Cloud Control instance updates: undeclared volumes kept (#8705), a failed stop undone (#8707)', () => {
  let provider: CloudControlProvider;
  let state: string;
  beforeEach(() => {
    mockCcSend.mockReset();
    mockEc2Send.mockReset();
    warnMock.mockReset();
    current = { InstanceId: 'i-1', ImageId: 'ami-1', InstanceType: 't3.micro', EbsOptimized: true, Volumes: [SDF, ROOT] };
    handler = { states: [] };
    state = 'running';
    mockCcSend.mockImplementation(async (command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return { ResourceDescription: { Identifier: 'i-1', Properties: JSON.stringify(current) } };
      }
      if (command instanceof UpdateResourceCommand) {
        return { ProgressEvent: { RequestToken: 't-1', OperationStatus: 'IN_PROGRESS' } };
      }
      if (command instanceof GetResourceRequestStatusCommand) {
        if (handler.states.length > 0) state = handler.states.shift()!;
        return handler.fails === undefined
          ? { ProgressEvent: { RequestToken: 't-1', OperationStatus: 'SUCCESS', Identifier: 'i-1' } }
          : {
              ProgressEvent: {
                RequestToken: 't-1',
                OperationStatus: 'FAILED',
                ErrorCode: 'InvalidRequest',
                StatusMessage: handler.fails,
              },
            };
      }
      return {};
    });
    mockEc2Send.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeInstancesCommand) {
        const now = state;
        // A stopping instance settles on the next read; a started one runs.
        if (state === 'stopping') state = 'stopped';
        if (state === 'pending') state = 'running';
        return { Reservations: [{ Instances: [{ InstanceId: 'i-1', State: { Name: now } }] }] };
      }
      if (command instanceof StartInstancesCommand) {
        state = 'pending';
        return {};
      }
      throw new Error('not stubbed');
    });
    provider = new CloudControlProvider();
    vi.spyOn(provider, 'sleep').mockResolvedValue(undefined);
  });

  const deploy = (desired: Bag, previous: Bag) => provider.update('Inst', 'i-1', TYPE, desired, previous);
  const base = { ImageId: 'ami-1', InstanceType: 't3.micro' };

  it('#8705: removing Volumes sends the read root, never a removal of the list', async () => {
    await deploy({ ...base }, { ...base, Volumes: [SDF] });
    const ops = patches();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toEqual([{ op: 'add', path: '/Volumes', value: [ROOT] }]);
  });

  it('#8705: adding Volumes to an instance that declared none keeps the root beside it', async () => {
    current = { ...current, Volumes: [ROOT] };
    await deploy({ ...base, Volumes: [SDG] }, { ...base });
    expect(patches()[0]).toEqual([{ op: 'add', path: '/Volumes', value: [ROOT, SDG] }]);
  });

  it('#8705: an attachment made outside the template stays; a declared one that moved goes', async () => {
    const outside = { Device: '/dev/sdh', VolumeId: 'vol-h' };
    current = { ...current, Volumes: [SDF, outside, ROOT] };
    await deploy({ ...base, Volumes: [{ Device: '/dev/sdf', VolumeId: 'vol-new' }] }, { ...base, Volumes: [SDF] });
    expect(patches()[0]).toEqual([
      { op: 'add', path: '/Volumes', value: [outside, ROOT, { Device: '/dev/sdf', VolumeId: 'vol-new' }] },
    ]);
  });

  it.each([
    ['i-1', [SDF, ROOT]],
    ['i-other', [ROOT]],
  ])('#8920: a dropped volume a surviving VolumeAttachment to %s names', async (InstanceId, sent) => {
    const attachment = {
      resourceType: 'AWS::EC2::VolumeAttachment',
      physicalId: 'vol-f|i-1',
      properties: { InstanceId, VolumeId: 'vol-f', Device: '/dev/sdf' },
      attributes: {},
      dependencies: [],
    } as unknown as ResourceState;
    await withStackRecords(replayStackRecordsView({ Att: attachment }), () =>
      deploy({ ...base }, { ...base, Volumes: [SDF] })
    );
    expect(patches()[0]).toEqual([{ op: 'add', path: '/Volumes', value: sent }]);
  });

  it('#8705: a read that fails refuses before anything is sent', async () => {
    const respond = mockCcSend.getMockImplementation()!;
    mockCcSend.mockImplementation(async (command: unknown) => {
      if (command instanceof GetResourceCommand) {
        throw Object.assign(new Error('User is not authorized'), { name: 'AccessDeniedException' });
      }
      return respond(command);
    });
    await expect(deploy({ ...base }, { ...base, Volumes: [SDF] })).rejects.toThrow(/could not read the current/);
    expect(patches()).toHaveLength(0);
  });

  it('#8705: a drift --revert (live read as the previous side) keeps the root and every undesired attachment', async () => {
    // The fake read does not apply the patch, so the revert's read-back check may
    // fail afterwards; what was SENT is the subject here.
    await provider
      .update('Inst', 'i-1', TYPE, { ...base, Volumes: [{ Device: '/dev/sdf', VolumeId: 'vol-b' }] }, { ...base, Volumes: [SDF, ROOT] }, {
        desiredFromAwsReadback: true,
        expectedRegion: 'us-east-1',
      } as never)
      .catch(() => undefined);
    expect(patches()[0]!.find((o) => o.path === '/Volumes')).toEqual({
      op: 'add',
      path: '/Volumes',
      value: [ROOT, { Device: '/dev/sdf', VolumeId: 'vol-b' }],
    });
  });

  it('#8705: an unchanged list reads nothing for it and sends no Volumes', async () => {
    await deploy({ ...base, InstanceType: 't3.small', Volumes: [SDF] }, { ...base, Volumes: [SDF] });
    expect(patches()[0]!.map((o) => o.path)).toEqual(['/InstanceType']);
  });

  it('#8707: a failed update that stopped a running instance starts it again, then fails', async () => {
    handler = { fails: 'No attributes specified. (Service: Ec2, Status Code: 400)', states: ['stopping'] };
    await expect(deploy({ ...base }, { ...base, EbsOptimized: true })).rejects.toThrow(/No attributes specified/);
    expect(starts()).toHaveLength(1);
    expect(state).toBe('running');
    expect(String(warnMock.mock.calls.at(-1)?.[0])).toMatch(/cdkd started it again, as CloudFormation's rollback does/);
  });

  it('#8707: a failed update that did not stop the instance starts nothing', async () => {
    handler = { fails: 'InstanceType is invalid', states: [] };
    await expect(deploy({ ...base, InstanceType: 'x9.huge' }, { ...base })).rejects.toThrow(/invalid/);
    expect(starts()).toHaveLength(0);
  });

  it('#8707: an instance stopped before the update is left stopped', async () => {
    state = 'stopped';
    handler = { fails: 'No attributes specified.', states: [] };
    await expect(deploy({ ...base }, { ...base, EbsOptimized: true })).rejects.toThrow();
    expect(starts()).toHaveLength(0);
  });

  it('#8707: an update changing no stop member reads no instance state', async () => {
    await deploy({ ...base, Volumes: [SDF], Tags: [{ Key: 'a', Value: 'b' }] }, { ...base, Volumes: [SDF] });
    expect(describes()).toHaveLength(0);
  });

  it('#8707: a successful stopping update starts nothing itself', async () => {
    handler = { states: ['running'] };
    await deploy({ ...base, InstanceType: 't3.small' }, { ...base });
    expect(starts()).toHaveLength(0);
  });

  it('#8707: a start that fails is warned with the command, and the update error is kept', async () => {
    handler = { fails: 'No attributes specified.', states: ['stopped'] };
    mockEc2Send.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeInstancesCommand) {
        return { Reservations: [{ Instances: [{ InstanceId: 'i-1', State: { Name: state } }] }] };
      }
      throw Object.assign(new Error('IncorrectInstanceState'), { name: 'IncorrectInstanceState' });
    });
    await expect(deploy({ ...base }, { ...base, EbsOptimized: true })).rejects.toThrow(/No attributes specified/);
    expect(String(warnMock.mock.calls.at(-1)?.[0])).toMatch(/aws ec2 start-instances --instance-ids i-1/);
  });
});
