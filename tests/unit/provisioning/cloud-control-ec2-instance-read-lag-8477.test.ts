/**
 * go-to-k/cdkd#8477: Cloud Control's `GetResource` of an `AWS::EC2::Instance`
 * reports `BlockDeviceMappings[].Ebs.DeleteOnTermination` minutes behind EC2
 * (measured), so a drift read, and the revert's verification read, take each
 * device's flag from `DescribeInstances`, and keep Cloud Control's when EC2
 * cannot answer for that device.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DescribeInstancesCommand } from '@aws-sdk/client-ec2';
import { GetResourceCommand } from '@aws-sdk/client-cloudcontrol';

const mockCcSend = vi.fn();
const mockEc2Send = vi.fn();
const regions = vi.hoisted(() => ({ cc: 'us-east-1', ec2: 'us-east-1' }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve(regions.cc) } },
    ec2: { send: mockEc2Send, config: { region: () => Promise.resolve(regions.ec2) } },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn(() => child) };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { forgetDetectedInstanceVolumes } from '../../../src/provisioning/providers/ec2/instance-volume-identity.js';

type Bag = Record<string, unknown>;

const ccModel = (): Bag => ({
  InstanceId: 'i-1',
  ImageId: 'ami-0123456789abcdef0',
  BlockDeviceMappings: [
    { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, VolumeType: 'gp3', DeleteOnTermination: true } },
    { DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8, VolumeType: 'gp3', DeleteOnTermination: false } },
  ],
  Volumes: [
    { VolumeId: 'vol-data', Device: '/dev/sdb' },
    { VolumeId: 'vol-root', Device: '/dev/xvda' },
  ],
});

let ec2Mappings: unknown[];

function flags(model: unknown): Record<string, unknown> {
  return Object.fromEntries(
    ((model as Bag)['BlockDeviceMappings'] as Bag[]).map((m) => [m['DeviceName'], (m['Ebs'] as Bag)['DeleteOnTermination']])
  );
}

describe('a Cloud Control instance read takes DeleteOnTermination from EC2 (go-to-k/cdkd#8477)', () => {
  let provider: CloudControlProvider;
  beforeEach(() => {
    mockCcSend.mockReset();
    mockEc2Send.mockReset();
    regions.ec2 = 'us-east-1';
    forgetDetectedInstanceVolumes();
    ec2Mappings = [
      { DeviceName: '/dev/xvda', Ebs: { VolumeId: 'vol-root', DeleteOnTermination: true } },
      { DeviceName: '/dev/sdb', Ebs: { VolumeId: 'vol-data', DeleteOnTermination: false } },
    ];
    mockCcSend.mockImplementation(async (command: unknown) =>
      command instanceof GetResourceCommand ? { ResourceDescription: { Properties: JSON.stringify(ccModel()) } } : {}
    );
    mockEc2Send.mockImplementation(async (command: unknown) =>
      command instanceof DescribeInstancesCommand
        ? { Reservations: [{ Instances: [{ InstanceId: 'i-1', BlockDeviceMappings: ec2Mappings }] }] }
        : {}
    );
    provider = new CloudControlProvider();
  });

  const read = () => provider.readCurrentState('i-1', 'Server', 'AWS::EC2::Instance');

  it("replaces Cloud Control's lagging flags with EC2's, by device", async () => {
    expect(flags(await read())).toEqual({ '/dev/sdb': false, '/dev/xvda': true });
  });

  it("keeps Cloud Control's flag where EC2 names the device twice, not at all, or with no flag", async () => {
    ec2Mappings = [
      { DeviceName: '/dev/xvda', Ebs: { VolumeId: 'vol-root', DeleteOnTermination: true } },
      { DeviceName: '/dev/xvda', Ebs: { VolumeId: 'vol-x', DeleteOnTermination: true } },
    ];
    expect(flags(await read())).toEqual({ '/dev/sdb': true, '/dev/xvda': false });
    ec2Mappings = [{ DeviceName: '/dev/sdb', Ebs: { VolumeId: 'vol-data' } }];
    expect(flags(await read())).toEqual({ '/dev/sdb': true, '/dev/xvda': false });
  });

  it("keeps Cloud Control's flags when EC2 fails, without failing the read", async () => {
    mockEc2Send.mockRejectedValue(Object.assign(new Error('Rate exceeded'), { name: 'RequestLimitExceeded' }));
    expect(flags(await read())).toEqual({ '/dev/sdb': true, '/dev/xvda': false });
  });

  it("asks no EC2 client in another region than Cloud Control's", async () => {
    regions.ec2 = 'us-west-2';
    expect(flags(await read())).toEqual({ '/dev/sdb': true, '/dev/xvda': false });
    expect(mockEc2Send).not.toHaveBeenCalled();
  });

  it('makes no EC2 call for another type', async () => {
    await provider.readCurrentState('q', 'Q', 'AWS::SQS::Queue');
    expect(mockEc2Send).not.toHaveBeenCalled();
  });
});
