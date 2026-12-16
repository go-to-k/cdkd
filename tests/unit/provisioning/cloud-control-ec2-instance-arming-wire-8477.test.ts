/**
 * go-to-k/cdkd#8477 at the wire: the real Cloud Control update pipeline, the
 * `PatchDocument` it sends. `BlockDeviceMappings` holds write-only members, so
 * the write-only replay re-sends the list whole on every non-empty patch,
 * changed or not; whatever else a revert changes, no `true` flag the drift
 * read cannot prove may reach that list.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DescribeInstancesCommand } from '@aws-sdk/client-ec2';
import {
  GetResourceCommand,
  GetResourceRequestStatusCommand,
  UpdateResourceCommand,
} from '@aws-sdk/client-cloudcontrol';

const mockCcSend = vi.fn();
const mockEc2Send = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => {
  const region = { region: () => Promise.resolve('us-east-1') };
  return {
    getAwsClients: () => ({
      cloudControl: { send: mockCcSend, config: region },
      ec2: { send: mockEc2Send, config: region },
    }),
  };
});
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn(() => child) };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));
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
import { forgetDetectedInstanceVolumes } from '../../../src/provisioning/providers/ec2/instance-volume-identity.js';

const TYPE = 'AWS::EC2::Instance';
const AMI = 'ami-0123456789abcdef0';
type Bag = Record<string, unknown>;

function model(rootFlag: boolean, sdbFlag: boolean, tag = 'a'): Bag {
  return {
    InstanceId: 'i-1',
    ImageId: AMI,
    InstanceType: 't3.micro',
    Tags: [{ Key: 'k', Value: tag }],
    BlockDeviceMappings: [
      { DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8, VolumeType: 'gp3', DeleteOnTermination: rootFlag } },
      { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, VolumeType: 'gp3', DeleteOnTermination: sdbFlag } },
    ],
    Volumes: [
      { VolumeId: 'vol-root', Device: '/dev/xvda' },
      { VolumeId: 'vol-data', Device: '/dev/sdb' },
    ],
  };
}

let liveSdb: string;
let liveRoot: string;
let readModel: Bag;
/** What GetResource answers: the read model, with each update's patch applied. */
let current: Bag;

function patches(): Array<Array<{ op: string; path: string; value?: unknown }>> {
  return mockCcSend.mock.calls
    .map((c) => c[0])
    .filter((c): c is UpdateResourceCommand => c instanceof UpdateResourceCommand)
    .map((c) => JSON.parse(c.input.PatchDocument!) as Array<{ op: string; path: string; value?: unknown }>);
}

/** The flags the sent list carries, by device (`undefined`: none sent). */
function sentFlags(): Record<string, unknown> {
  const patch = patches()[0]!;
  const op = patch.find((o) => o.path === '/BlockDeviceMappings');
  const list = (op?.value ?? []) as Bag[];
  return Object.fromEntries(list.map((m) => [m['DeviceName'], (m['Ebs'] as Bag)['DeleteOnTermination']]));
}

describe('the Cloud Control instance revert patch carries no unproven true (go-to-k/cdkd#8477)', () => {
  let provider: CloudControlProvider;
  beforeEach(async () => {
    mockCcSend.mockReset();
    mockEc2Send.mockReset();
    forgetDetectedInstanceVolumes();
    liveSdb = 'vol-data';
    liveRoot = 'vol-root';
    readModel = model(true, true);
    current = structuredClone(readModel);
    mockCcSend.mockImplementation(async (command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return { ResourceDescription: { Identifier: 'i-1', Properties: JSON.stringify(current) } };
      }
      if (command instanceof UpdateResourceCommand) {
        for (const op of JSON.parse(command.input.PatchDocument!) as Array<{ op: string; path: string; value?: unknown }>) {
          if (op.op === 'add' && op.path.split('/').length === 2) current[op.path.slice(1)] = op.value;
        }
        return { ProgressEvent: { RequestToken: 't-1', OperationStatus: 'IN_PROGRESS' } };
      }
      if (command instanceof GetResourceRequestStatusCommand) {
        return { ProgressEvent: { RequestToken: 't-1', OperationStatus: 'SUCCESS', Identifier: 'i-1' } };
      }
      return {};
    });
    mockEc2Send.mockImplementation(async (command: unknown) =>
      command instanceof DescribeInstancesCommand
        ? {
            Reservations: [
              {
                Instances: [
                  {
                    InstanceId: 'i-1',
                    ImageId: AMI,
                    BlockDeviceMappings: [
                      { DeviceName: '/dev/xvda', Ebs: { VolumeId: liveRoot } },
                      { DeviceName: '/dev/sdb', Ebs: { VolumeId: liveSdb } },
                    ],
                  },
                ],
              },
            ],
          }
        : {}
    );
    provider = new CloudControlProvider();
    vi.spyOn(provider, 'sleep').mockResolvedValue(undefined);
    // The drift read.
    await provider.readCurrentState('i-1', 'Server', TYPE);
  });

  const revert = (desired: Bag) =>
    provider.update('Server', 'i-1', TYPE, desired, readModel, {
      desiredFromAwsReadback: true,
      revertRecordedImageId: AMI,
    });

  it('a Tags-only revert re-sends the list whole: the replay premise', async () => {
    await revert(model(true, true, 'b'));
    expect(patches()).toHaveLength(1);
    expect(patches()[0]!.map((o) => o.path)).toContain('/BlockDeviceMappings');
    expect(sentFlags()).toEqual({ '/dev/xvda': true, '/dev/sdb': true });
  });

  it('a Tags-only revert after a swap at a device listed true sends no true flag', async () => {
    liveSdb = 'vol-new';
    const result = await revert(model(true, true, 'b'));
    expect(sentFlags()).toEqual({ '/dev/xvda': undefined, '/dev/sdb': undefined });
    expect(result.withheld?.map((w) => w.path)).toEqual(['BlockDeviceMappings']);
  });

  it('a root revert after a swap still sends the clear but no true flag', async () => {
    readModel = model(false, true);
    current = structuredClone(readModel);
    forgetDetectedInstanceVolumes();
    await provider.readCurrentState('i-1', 'Server', TYPE);
    liveRoot = 'vol-new';
    await revert(model(true, false));
    expect(sentFlags()).toEqual({ '/dev/xvda': undefined, '/dev/sdb': false });
  });

  it('a swap at a device the list sets false blocks nothing (false keeps the volume)', async () => {
    readModel = model(false, true);
    current = structuredClone(readModel);
    forgetDetectedInstanceVolumes();
    await provider.readCurrentState('i-1', 'Server', TYPE);
    liveSdb = 'vol-new';
    const result = await revert(model(true, false));
    expect(sentFlags()).toEqual({ '/dev/xvda': true, '/dev/sdb': false });
    expect(result.withheld).toBeUndefined();
  });
});
