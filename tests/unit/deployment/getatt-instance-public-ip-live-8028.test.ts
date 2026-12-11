import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { isAlwaysLiveAttribute } from '../../../src/deployment/intrinsic-resolver/getatt.js';
import { IntrinsicResolutionRefusalError } from '../../../src/utils/error-handler.js';

// go-to-k/cdkd#8028: an `AWS::EC2::EIPAssociation` (or an `AWS::EC2::EIP` with
// `InstanceId`) replaces an instance's public address AFTER its create, while
// the state record holds the launch-time address. Measured on CloudFormation
// (us-east-1, 2026-12-11): a reader that `DependsOn` the association, a reader
// added by a later update, and every stack Output see the Elastic IP. So
// `PublicIp` / `PublicDnsName` are read live on every resolution, never from
// the record and never from the process-lifetime describe cache.

vi.mock('../../../src/utils/logger.js', () => {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...log, child: () => log }) };
});

const mockEc2Send = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    ec2: { send: mockEc2Send },
  }),
}));

const INSTANCE_ID = 'i-0123456789abcdef0';
const LAUNCH_IP = '98.92.212.174';
const LAUNCH_DNS = 'ec2-98-92-212-174.compute-1.amazonaws.com';
const EIP = '3.226.164.36';
const EIP_DNS = 'ec2-3-226-164-36.compute-1.amazonaws.com';

function described(ip: string | undefined, dns: string) {
  return {
    Reservations: [
      {
        Instances: [
          {
            InstanceId: INSTANCE_ID,
            State: { Name: 'running', Code: 16 },
            PrivateIpAddress: '172.31.1.10',
            PrivateDnsName: 'ip-172-31-1-10.ec2.internal',
            ...(ip !== undefined && { PublicIpAddress: ip }),
            PublicDnsName: dns,
            Placement: { AvailabilityZone: 'us-east-1a' },
          },
        ],
      },
    ],
  };
}

/** The record a create writes: the launch-time public pair. */
function makeContext(): ResolverContext {
  return {
    template: { Resources: { Inst: { Type: 'AWS::EC2::Instance', Properties: {} } } },
    resources: {
      Inst: {
        physicalId: INSTANCE_ID,
        resourceType: 'AWS::EC2::Instance',
        properties: {},
        attributes: {
          InstanceId: INSTANCE_ID,
          PrivateIp: '172.31.1.10',
          PublicIp: LAUNCH_IP,
          PrivateDnsName: 'ip-172-31-1-10.ec2.internal',
          PublicDnsName: LAUNCH_DNS,
          AvailabilityZone: 'us-east-1a',
        },
        dependencies: [],
      },
    },
  };
}

const getAtt = (attr: string) => ({ 'Fn::GetAtt': ['Inst', attr] });

describe('Fn::GetAtt PublicIp / PublicDnsName on AWS::EC2::Instance is always live (go-to-k/cdkd#8028)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
    mockEc2Send.mockReset();
  });

  it('is always live for the public pair only', () => {
    expect(isAlwaysLiveAttribute('AWS::EC2::Instance', 'PublicIp')).toBe(true);
    expect(isAlwaysLiveAttribute('AWS::EC2::Instance', 'PublicDnsName')).toBe(true);
    for (const attr of ['PrivateIp', 'PrivateDnsName', 'AvailabilityZone', 'InstanceId']) {
      expect(isAlwaysLiveAttribute('AWS::EC2::Instance', attr)).toBe(false);
    }
  });

  it('serves the Elastic IP an association attached after the create, over the recorded launch-time pair', async () => {
    mockEc2Send.mockResolvedValue(described(EIP, EIP_DNS));
    expect(await resolver.resolve(getAtt('PublicIp'), makeContext())).toBe(EIP);
    expect(await resolver.resolve(getAtt('PublicDnsName'), makeContext())).toBe(EIP_DNS);
    const cmd = mockEc2Send.mock.calls[0]![0] as {
      constructor: { name: string };
      input: unknown;
    };
    expect(cmd.constructor.name).toBe('DescribeInstancesCommand');
    expect(cmd.input).toEqual({ InstanceIds: [INSTANCE_ID] });
  });

  it('re-reads on every resolution (no memoized launch-time value), and moves with the address', async () => {
    mockEc2Send.mockResolvedValueOnce(described(LAUNCH_IP, LAUNCH_DNS));
    expect(await resolver.resolve(getAtt('PublicIp'), makeContext())).toBe(LAUNCH_IP);
    mockEc2Send.mockResolvedValueOnce(described(EIP, EIP_DNS));
    expect(await resolver.resolve(getAtt('PublicIp'), makeContext())).toBe(EIP);
    // An association removed: a settled instance with no public address is
    // the known '' CloudFormation reports, also not memoized.
    mockEc2Send.mockResolvedValueOnce(described(undefined, ''));
    expect(await resolver.resolve(getAtt('PublicIp'), makeContext())).toBe('');
    mockEc2Send.mockResolvedValueOnce(described(EIP, EIP_DNS));
    expect(await resolver.resolve(getAtt('PublicIp'), makeContext())).toBe(EIP);
    expect(mockEc2Send).toHaveBeenCalledTimes(4);
  });

  it.each(['stopped', 'stopping', 'shutting-down', 'terminated'])(
    'serves the recorded address (never "") while a %s instance reports none',
    async (state) => {
      const stopped = described(undefined, '');
      stopped.Reservations[0]!.Instances[0]!.State = { Name: state, Code: 80 };
      mockEc2Send.mockResolvedValue(stopped);
      expect(await resolver.resolve(getAtt('PublicIp'), makeContext())).toBe(LAUNCH_IP);
      expect(await resolver.resolve(getAtt('PublicDnsName'), makeContext())).toBe(LAUNCH_DNS);
      // An Elastic IP stays on a stopped instance, and the live value wins.
      const withEip = described(EIP, EIP_DNS);
      withEip.Reservations[0]!.Instances[0]!.State = { Name: state, Code: 80 };
      mockEc2Send.mockResolvedValue(withEip);
      expect(await resolver.resolve(getAtt('PublicIp'), makeContext())).toBe(EIP);
      // With no recorded member, the known '' as before.
      mockEc2Send.mockResolvedValue(stopped);
      const bare = makeContext();
      delete bare.resources['Inst']!.attributes!['PublicIp'];
      expect(await resolver.resolve(getAtt('PublicIp'), bare)).toBe('');
    }
  );

  it('refuses a PENDING instance with no address, never serving the recorded one', async () => {
    const pending = described(undefined, '');
    pending.Reservations[0]!.Instances[0]!.State = { Name: 'pending', Code: 0 };
    mockEc2Send.mockResolvedValue(pending);
    for (const attr of ['PublicIp', 'PublicDnsName']) {
      await expect(resolver.resolve(getAtt(attr), makeContext())).rejects.toBeInstanceOf(
        IntrinsicResolutionRefusalError
      );
    }
  });

  it('answers "" for a RUNNING instance with no public address, over a recorded one', async () => {
    mockEc2Send.mockResolvedValue(described(undefined, ''));
    expect(await resolver.resolve(getAtt('PublicIp'), makeContext())).toBe('');
    expect(await resolver.resolve(getAtt('PublicDnsName'), makeContext())).toBe('');
  });

  it('keeps serving the immutable members from the record, with no read', async () => {
    expect(await resolver.resolve(getAtt('PrivateIp'), makeContext())).toBe('172.31.1.10');
    expect(await resolver.resolve(getAtt('AvailabilityZone'), makeContext())).toBe('us-east-1a');
    expect(mockEc2Send).not.toHaveBeenCalled();
  });

  it('refuses when the live read fails, never falling back to the recorded launch-time address', async () => {
    mockEc2Send.mockRejectedValue(
      Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' })
    );
    await expect(resolver.resolve(getAtt('PublicIp'), makeContext())).rejects.toBeInstanceOf(
      IntrinsicResolutionRefusalError
    );
    await expect(resolver.resolve(getAtt('PublicDnsName'), makeContext())).rejects.toBeInstanceOf(
      IntrinsicResolutionRefusalError
    );
  });
});
