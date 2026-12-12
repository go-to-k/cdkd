import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  CreateVpcCommand,
  DeleteVpcCommand,
  GetIpamPoolAllocationsCommand,
  ModifyVpcAttributeCommand,
  DescribeInstanceAttributeCommand,
  DescribeInstancesCommand,
  DescribeSecurityGroupsCommand,
  DescribeVpcsCommand,
  ModifyInstanceAttributeCommand,
  RunInstancesCommand,
} from '@aws-sdk/client-ec2';

// go-to-k/cdkd#5633 (AWS::EC2::VPC Ipv4IpamPoolId / Ipv4NetmaskLength /
// VpcEncryptionControl) and go-to-k/cdkd#5630 (AWS::EC2::Instance CpuOptions /
// HibernationOptions / InstanceInitiatedShutdownBehavior): what reaches the
// SDK call, what is refused before it, and what readCurrentState reports.

const { mockSend, warn, info } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info,
    warn,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn,
      error: vi.fn(),
    }),
  };
});

vi.mock('@aws-sdk/client-ec2', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return { ...actual, waitUntilInstanceRunning: vi.fn(() => Promise.resolve({})) };
});

import {
  EC2Provider,
  resetEc2CreateRetryStateForTests,
  vpcIpamReleaseWait,
} from '../../../src/provisioning/providers/ec2-provider.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import { attributesAfterUpdate } from '../../../src/deployment/recorded-identity-attributes.js';
import {
  prepareRemovalForUpdate,
  withoutInjectedRemovals,
} from '../../../src/provisioning/update-removal.js';

function sent<T>(ctor: new (...a: never[]) => T): Array<Record<string, unknown>> {
  return mockSend.mock.calls
    .filter((c) => c[0] instanceof ctor)
    .map((c) => (c[0] as { input: Record<string, unknown> }).input);
}

beforeEach(() => {
  mockSend.mockReset();
  warn.mockReset();
  mockSend.mockImplementation((cmd: unknown) => {
    if (cmd instanceof CreateVpcCommand) {
      const input = cmd.input;
      return Promise.resolve({
        Vpc: { VpcId: 'vpc-new', CidrBlock: input.CidrBlock ?? '10.240.0.0/28' },
      });
    }
    if (cmd instanceof DescribeSecurityGroupsCommand) {
      return Promise.resolve({ SecurityGroups: [{ GroupId: 'sg-default' }] });
    }
    if (cmd instanceof DescribeVpcsCommand) {
      return Promise.resolve({ Vpcs: [{ VpcId: 'vpc-new', CidrBlock: '10.240.0.0/28' }] });
    }
    if (cmd instanceof RunInstancesCommand) {
      return Promise.resolve({ Instances: [{ InstanceId: 'i-new' }] });
    }
    if (cmd instanceof DescribeInstancesCommand) {
      return Promise.resolve({
        Reservations: [{ Instances: [{ InstanceId: 'i-new', State: { Name: 'running' } }] }],
      });
    }
    return Promise.resolve({});
  });
});

describe('AWS::EC2::VPC backfill (#5633)', () => {
  it('sends Ipv4IpamPoolId / Ipv4NetmaskLength without a CidrBlock and records the allocated CIDR', async () => {
    const provider = new EC2Provider();
    const result = await provider.create('Vpc', 'AWS::EC2::VPC', {
      Ipv4IpamPoolId: 'ipam-pool-0123',
      Ipv4NetmaskLength: '28',
    });
    const [input] = sent(CreateVpcCommand);
    expect(input).toMatchObject({ Ipv4IpamPoolId: 'ipam-pool-0123', Ipv4NetmaskLength: 28 });
    expect(input).not.toHaveProperty('CidrBlock');
    expect(result.attributes).toMatchObject({ VpcId: 'vpc-new', CidrBlock: '10.240.0.0/28' });
  });

  it('sends the writable VpcEncryptionControl members and leaves the read-only ones out', async () => {
    const provider = new EC2Provider();
    await provider.create('Vpc', 'AWS::EC2::VPC', {
      CidrBlock: '10.0.0.0/16',
      VpcEncryptionControl: {
        Mode: 'enforce',
        InternetGatewayExclusion: 'enable',
        LambdaExclusion: 'disable',
        State: 'available',
        VpcEncryptionControlId: 'vpcec-x',
      },
    });
    const [input] = sent(CreateVpcCommand);
    expect(input['CidrBlock']).toBe('10.0.0.0/16');
    expect(input['VpcEncryptionControl']).toEqual({
      Mode: 'enforce',
      InternetGatewayExclusion: 'enable',
      LambdaExclusion: 'disable',
    });
  });

  it('refuses a VPC with neither CidrBlock nor Ipv4IpamPoolId before any call', async () => {
    const provider = new EC2Provider();
    await expect(provider.create('Vpc', 'AWS::EC2::VPC', {})).rejects.toThrow(
      /CidrBlock or Ipv4IpamPoolId is required/
    );
    expect(mockSend).not.toHaveBeenCalled();
  });

  it.each([
    ['a non-integer Ipv4NetmaskLength', { Ipv4IpamPoolId: 'ipam-pool-1', Ipv4NetmaskLength: 'x' }],
    ['a list Ipv4IpamPoolId', { Ipv4IpamPoolId: ['ipam-pool-1'] }],
    ['a string VpcEncryptionControl', { CidrBlock: '10.0.0.0/16', VpcEncryptionControl: 'enforce' }],
    [
      'a non-string exclusion',
      { CidrBlock: '10.0.0.0/16', VpcEncryptionControl: { Mode: 'monitor', LambdaExclusion: true } },
    ],
  ])('refuses %s before any call, on a replay too', async (_label, properties) => {
    const provider = new EC2Provider();
    for (const context of [undefined, { replayingState: true }]) {
      await expect(provider.create('Vpc', 'AWS::EC2::VPC', properties, context)).rejects.toThrow(
        /The VPC Vpc was not created/
      );
    }
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('keeps every attribute create recorded across an in-place update, an IPAM CidrBlock and the defaults included (#7009)', async () => {
    const provider = new EC2Provider();
    const props = { Ipv4IpamPoolId: 'ipam-pool-1', Ipv4NetmaskLength: '28', EnableDnsHostnames: true };
    const created = await provider.create('Vpc', 'AWS::EC2::VPC', props);
    expect(created.attributes).toMatchObject({
      VpcId: 'vpc-new',
      CidrBlock: '10.240.0.0/28',
      DefaultSecurityGroup: 'sg-default',
    });
    const result = await provider.update('Vpc', 'vpc-new', 'AWS::EC2::VPC', props, {
      ...props,
      EnableDnsHostnames: false,
    });
    expect(attributesAfterUpdate('AWS::EC2::VPC', created.attributes, result)).toEqual(
      created.attributes
    );
  });

  it('an in-place update costs no VPC read, declared CidrBlock or IPAM', async () => {
    const provider = new EC2Provider();
    for (const props of [{ CidrBlock: '10.0.0.0/16' }, { Ipv4IpamPoolId: 'ipam-pool-1' }]) {
      await provider.update(
        'Vpc',
        'vpc-new',
        'AWS::EC2::VPC',
        { ...props, EnableDnsHostnames: true },
        props
      );
    }
    expect(sent(DescribeVpcsCommand)).toHaveLength(0);
  });

  it('reads back the netmask from the CIDR and the encryption control in the CloudFormation shape', async () => {
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof DescribeVpcsCommand) {
        return Promise.resolve({
          Vpcs: [
            {
              VpcId: 'vpc-1',
              CidrBlock: '10.240.0.0/28',
              EncryptionControl: {
                Mode: 'enforce',
                State: 'available',
                ResourceExclusions: {
                  InternetGateway: { State: 'enabled' },
                  Lambda: { State: 'disabled' },
                },
              },
            },
          ],
        });
      }
      return Promise.resolve({});
    });
    const provider = new EC2Provider();
    const read = await provider.readCurrentState('vpc-1', 'Vpc', 'AWS::EC2::VPC', {
      Ipv4IpamPoolId: 'ipam-pool-1',
      Ipv4NetmaskLength: 28,
    });
    expect(read).toMatchObject({
      CidrBlock: '10.240.0.0/28',
      Ipv4NetmaskLength: 28,
      VpcEncryptionControl: {
        Mode: 'enforce',
        InternetGatewayExclusion: 'enable',
        LambdaExclusion: 'disable',
      },
    });
    expect(provider.getDriftUnknownPaths('AWS::EC2::VPC')).toEqual(['Ipv4IpamPoolId']);
    const undeclared = await provider.readCurrentState('vpc-1', 'Vpc', 'AWS::EC2::VPC', {
      CidrBlock: '10.240.0.0/28',
    });
    expect(undeclared).not.toHaveProperty('Ipv4NetmaskLength');
  });
});

describe('AWS::EC2::Instance backfill (#5630)', () => {
  const BASE = { ImageId: 'ami-1', InstanceType: 't3.nano', SubnetId: 'subnet-1' };

  it('sends CpuOptions, HibernationOptions and InstanceInitiatedShutdownBehavior on RunInstances', async () => {
    const provider = new EC2Provider();
    await provider.create('Inst', 'AWS::EC2::Instance', {
      ...BASE,
      CpuOptions: { CoreCount: '1', ThreadsPerCore: 1 },
      HibernationOptions: { Configured: 'true' },
      InstanceInitiatedShutdownBehavior: 'terminate',
    });
    const [input] = sent(RunInstancesCommand);
    expect(input).toMatchObject({
      CpuOptions: { CoreCount: 1, ThreadsPerCore: 1 },
      HibernationOptions: { Configured: true },
      InstanceInitiatedShutdownBehavior: 'terminate',
    });
  });

  it('sends none of them when the template declares none', async () => {
    const provider = new EC2Provider();
    await provider.create('Inst', 'AWS::EC2::Instance', BASE);
    const [input] = sent(RunInstancesCommand);
    expect(input).not.toHaveProperty('CpuOptions');
    expect(input).not.toHaveProperty('HibernationOptions');
    expect(input).not.toHaveProperty('InstanceInitiatedShutdownBehavior');
  });

  it.each([
    ['CpuOptions.CoreCount', { CpuOptions: { CoreCount: 'two' } }],
    ['CpuOptions.ThreadsPerCore', { CpuOptions: { ThreadsPerCore: 0 } }],
    ['HibernationOptions.Configured', { HibernationOptions: { Configured: 'yes' } }],
    ['InstanceInitiatedShutdownBehavior', { InstanceInitiatedShutdownBehavior: ['stop'] }],
  ])('refuses a malformed %s before RunInstances', async (_label, extra) => {
    const provider = new EC2Provider();
    await expect(
      provider.create('Inst', 'AWS::EC2::Instance', { ...BASE, ...extra })
    ).rejects.toThrow(/The instance Inst was not launched/);
    expect(sent(RunInstancesCommand)).toHaveLength(0);
  });

  it('changes InstanceInitiatedShutdownBehavior in place with ModifyInstanceAttribute', async () => {
    const provider = new EC2Provider();
    await provider.update(
      'Inst',
      'i-new',
      'AWS::EC2::Instance',
      { ...BASE, InstanceInitiatedShutdownBehavior: 'stop' },
      { ...BASE, InstanceInitiatedShutdownBehavior: 'terminate' }
    );
    expect(sent(ModifyInstanceAttributeCommand)).toEqual([
      { InstanceId: 'i-new', InstanceInitiatedShutdownBehavior: { Value: 'stop' } },
    ]);
  });

  it('sends nothing for an unchanged InstanceInitiatedShutdownBehavior', async () => {
    const provider = new EC2Provider();
    const props = { ...BASE, InstanceInitiatedShutdownBehavior: 'terminate' };
    await provider.update('Inst', 'i-new', 'AWS::EC2::Instance', props, props);
    expect(sent(ModifyInstanceAttributeCommand)).toHaveLength(0);
  });

  // go-to-k/cdkd#8006: a removal resets to `stop`, EC2's default, on the
  // running instance (CloudFormation fails it; the reset is well defined).
  it('resets a removed InstanceInitiatedShutdownBehavior to stop (direct call)', async () => {
    const provider = new EC2Provider();
    await provider.update('Inst', 'i-new', 'AWS::EC2::Instance', BASE, {
      ...BASE,
      InstanceInitiatedShutdownBehavior: 'terminate',
    });
    expect(sent(ModifyInstanceAttributeCommand)).toEqual([
      { InstanceId: 'i-new', InstanceInitiatedShutdownBehavior: { Value: 'stop' } },
    ]);
  });

  it('resets a removed InstanceInitiatedShutdownBehavior to stop (caller-injected bag) and records no value', async () => {
    const provider = new EC2Provider();
    const previous = { ...BASE, InstanceInitiatedShutdownBehavior: 'terminate' };
    const prep = prepareRemovalForUpdate(provider, 'AWS::EC2::Instance', { ...BASE }, previous);
    expect(prep.injected).toEqual(['InstanceInitiatedShutdownBehavior']);
    const result = await provider.update(
      'Inst',
      'i-new',
      'AWS::EC2::Instance',
      prep.properties,
      previous,
      prep.context
    );
    expect(sent(ModifyInstanceAttributeCommand)).toEqual([
      { InstanceId: 'i-new', InstanceInitiatedShutdownBehavior: { Value: 'stop' } },
    ]);
    const recorded = withoutInjectedRemovals(result, prep.injected).effectiveProperties;
    expect(recorded?.['InstanceInitiatedShutdownBehavior']).toBeUndefined();
  });

  it('sends nothing for a removed InstanceInitiatedShutdownBehavior that was already stop', async () => {
    const provider = new EC2Provider();
    await provider.update('Inst', 'i-new', 'AWS::EC2::Instance', BASE, {
      ...BASE,
      InstanceInitiatedShutdownBehavior: 'stop',
    });
    expect(sent(ModifyInstanceAttributeCommand)).toHaveLength(0);
  });

  it('a rollback replay of the removal resets it to stop too', async () => {
    const provider = new EC2Provider();
    const attempted = { ...BASE, InstanceInitiatedShutdownBehavior: 'terminate' };
    const prep = prepareRemovalForUpdate(provider, 'AWS::EC2::Instance', { ...BASE }, attempted);
    await provider.update('Inst', 'i-new', 'AWS::EC2::Instance', prep.properties, attempted, {
      ...prep.context,
      replayingState: true,
    });
    expect(sent(ModifyInstanceAttributeCommand)).toEqual([
      { InstanceId: 'i-new', InstanceInitiatedShutdownBehavior: { Value: 'stop' } },
    ]);
  });

  it('drift --revert (empty removedProperties) sends nothing for a key the desired bag lacks', async () => {
    const provider = new EC2Provider();
    await provider.update(
      'Inst',
      'i-new',
      'AWS::EC2::Instance',
      BASE,
      { ...BASE, InstanceInitiatedShutdownBehavior: 'terminate' },
      { removedProperties: new Set(), desiredFromAwsReadback: true }
    );
    expect(sent(ModifyInstanceAttributeCommand)).toHaveLength(0);
  });

  it('reads back CpuOptions / HibernationOptions, and the shutdown behavior only when declared', async () => {
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof DescribeInstancesCommand) {
        return Promise.resolve({
          Reservations: [
            {
              Instances: [
                {
                  InstanceId: 'i-1',
                  State: { Name: 'running' },
                  CpuOptions: { CoreCount: 1, ThreadsPerCore: 1, AmdSevSnp: 'disabled' },
                  HibernationOptions: { Configured: true },
                },
              ],
            },
          ],
        });
      }
      if (cmd instanceof DescribeInstanceAttributeCommand) {
        return Promise.resolve(
          cmd.input.Attribute === 'instanceInitiatedShutdownBehavior'
            ? { InstanceInitiatedShutdownBehavior: { Value: 'terminate' } }
            : {}
        );
      }
      return Promise.resolve({});
    });
    const provider = new EC2Provider();
    const shutdownReads = (): number =>
      sent(DescribeInstanceAttributeCommand).filter(
        (i) => i['Attribute'] === 'instanceInitiatedShutdownBehavior'
      ).length;

    const undeclared = await provider.readCurrentState('i-1', 'Inst', 'AWS::EC2::Instance', BASE);
    expect(undeclared).toMatchObject({
      CpuOptions: { CoreCount: 1, ThreadsPerCore: 1 },
      HibernationOptions: { Configured: true },
    });
    expect((undeclared as Record<string, unknown>)['CpuOptions']).not.toHaveProperty('AmdSevSnp');
    expect(undeclared).not.toHaveProperty('InstanceInitiatedShutdownBehavior');
    expect(shutdownReads()).toBe(0);

    const declared = await provider.readCurrentState('i-1', 'Inst', 'AWS::EC2::Instance', {
      ...BASE,
      InstanceInitiatedShutdownBehavior: 'terminate',
    });
    expect(declared).toMatchObject({ InstanceInitiatedShutdownBehavior: 'terminate' });
    expect(shutdownReads()).toBe(1);
  });
});

describe('AWS::EC2::VPC backfill (#5633): review round 1', () => {
  it('import() records the CIDR an IPAM-allocated VPC does not declare', async () => {
    const provider = new EC2Provider();
    const result = await provider.import({
      logicalId: 'Vpc',
      resourceType: 'AWS::EC2::VPC',
      stackName: 'S',
      region: 'us-east-1',
      properties: { Ipv4IpamPoolId: 'ipam-pool-1' },
      knownPhysicalId: 'vpc-new',
    });
    expect(result).toStrictEqual({
      physicalId: 'vpc-new',
      attributes: { VpcId: 'vpc-new', CidrBlock: '10.240.0.0/28' },
    });
  });

  it('reports only the pool\'s own untagged VPCs as orphans of an IPAM CreateVpc', async () => {
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof GetIpamPoolAllocationsCommand) {
        return Promise.resolve({
          IpamPoolAllocations: [
            { ResourceType: 'vpc', ResourceId: 'vpc-inpool' },
            { ResourceType: 'vpc', ResourceId: 'vpc-inpool-tagged' },
            { ResourceType: 'custom', ResourceId: 'vpc-notavpc' },
          ],
        });
      }
      if (cmd instanceof DescribeVpcsCommand) {
        return Promise.resolve({
          Vpcs: [
            { VpcId: 'vpc-inpool', CidrBlock: '10.240.0.0/28', IsDefault: false },
            { VpcId: 'vpc-inpool-tagged', CidrBlock: '10.240.0.16/28', IsDefault: false, Tags: [{ Key: 'x', Value: 'y' }] },
            { VpcId: 'vpc-elsewhere', CidrBlock: '10.240.0.32/28', IsDefault: false },
            { VpcId: 'vpc-notavpc', CidrBlock: '10.240.0.48/28', IsDefault: false },
          ],
        });
      }
      return Promise.resolve({});
    });
    const provider = new EC2Provider() as unknown as {
      reportPossibleOrphanVpcs: (
        logicalId: string,
        match: { ipamPoolId: string },
        sent: unknown[],
        window: { floorMs: number; ceilingMs: number },
        context: undefined
      ) => Promise<void>;
    };
    await provider.reportPossibleOrphanVpcs(
      'Vpc',
      { ipamPoolId: 'ipam-pool-1' },
      [],
      { floorMs: 0, ceilingMs: 1 },
      undefined
    );
    expect(sent(GetIpamPoolAllocationsCommand)).toEqual([
      { IpamPoolId: 'ipam-pool-1', NextToken: undefined },
    ]);
    const line = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(line).toContain('a VPC allocated from IPAM pool ipam-pool-1');
    expect(line).toContain('vpc-inpool');
    expect(line).not.toContain('vpc-inpool-tagged');
    expect(line).not.toContain('vpc-elsewhere');
    expect(line).not.toContain('vpc-notavpc');
  });

  it('says the IPAM orphan search was cut when the pool allocations do not end', async () => {
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof GetIpamPoolAllocationsCommand) {
        return Promise.resolve({ IpamPoolAllocations: [], NextToken: 'more' });
      }
      if (cmd instanceof DescribeVpcsCommand) return Promise.resolve({ Vpcs: [] });
      return Promise.resolve({});
    });
    const provider = new EC2Provider() as unknown as {
      reportPossibleOrphanVpcs: (
        logicalId: string,
        match: { ipamPoolId: string },
        sent: unknown[],
        window: { floorMs: number; ceilingMs: number },
        context: undefined
      ) => Promise<void>;
    };
    await provider.reportPossibleOrphanVpcs(
      'Vpc',
      { ipamPoolId: 'ipam-pool-1' },
      [],
      { floorMs: 0, ceilingMs: 1 },
      undefined
    );
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'The search was incomplete'
    );
  });

  it('treats a null VpcEncryptionControl as absent and refuses a blank Mode', async () => {
    const provider = new EC2Provider();
    await provider.create('Vpc', 'AWS::EC2::VPC', {
      CidrBlock: '10.0.0.0/16',
      VpcEncryptionControl: null,
    });
    expect(sent(CreateVpcCommand)[0]).not.toHaveProperty('VpcEncryptionControl');
    mockSend.mockClear();
    await expect(
      provider.create('Vpc', 'AWS::EC2::VPC', {
        CidrBlock: '10.0.0.0/16',
        VpcEncryptionControl: { Mode: '' },
      })
    ).rejects.toThrow(/VpcEncryptionControl.Mode must not be blank/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('names the state record in a replayed refusal, and not in a template one', async () => {
    const provider = new EC2Provider();
    const bad = { Ipv4IpamPoolId: 'ipam-pool-1', Ipv4NetmaskLength: 'x' };
    const template = await provider.create('Vpc', 'AWS::EC2::VPC', bad).catch((e: unknown) => e);
    const replay = await provider
      .create('Vpc', 'AWS::EC2::VPC', bad, { replayingState: true })
      .catch((e: unknown) => e);
    expect(String(template)).not.toContain('state record being restored');
    expect(String(replay)).toContain('The value comes from the state record being restored');
  });

  it('folds a transitional exclusion state onto the value it is moving to', async () => {
    mockSend.mockImplementation((cmd: unknown) =>
      Promise.resolve(
        cmd instanceof DescribeVpcsCommand
          ? {
              Vpcs: [
                {
                  VpcId: 'vpc-1',
                  CidrBlock: '10.0.0.0/16',
                  EncryptionControl: {
                    Mode: 'enforce',
                    ResourceExclusions: {
                      NatGateway: { State: 'enabling' },
                      VpcPeering: { State: 'disabling' },
                    },
                  },
                },
              ],
            }
          : {}
      )
    );
    const read = await new EC2Provider().readCurrentState('vpc-1', 'Vpc', 'AWS::EC2::VPC');
    expect((read as Record<string, unknown>)['VpcEncryptionControl']).toEqual({
      Mode: 'enforce',
      NatGatewayExclusion: 'enable',
      VpcPeeringExclusion: 'disable',
    });
  });

  it('declares exclusions unreadable on a monitor control only', () => {
    const provider = new EC2Provider();
    expect(
      provider.getDriftUnknownPaths('AWS::EC2::VPC', {
        VpcEncryptionControl: { Mode: 'monitor', LambdaExclusion: 'enable' },
      })
    ).toContain('VpcEncryptionControl.LambdaExclusion');
    expect(
      provider.getDriftUnknownPaths('AWS::EC2::VPC', {
        VpcEncryptionControl: { Mode: 'enforce', LambdaExclusion: 'enable' },
      })
    ).toEqual(['Ipv4IpamPoolId']);
  });
});

describe('AWS::EC2::Instance backfill (#5630): review round 1', () => {
  it('rejects when its InstanceInitiatedShutdownBehavior read fails (#6759)', async () => {
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof DescribeInstancesCommand) {
        return Promise.resolve({
          Reservations: [{ Instances: [{ InstanceId: 'i-1', State: { Name: 'running' } }] }],
        });
      }
      if (
        cmd instanceof DescribeInstanceAttributeCommand &&
        cmd.input.Attribute === 'instanceInitiatedShutdownBehavior'
      ) {
        return Promise.reject(Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' }));
      }
      return Promise.resolve({});
    });
    await expect(
      new EC2Provider().readCurrentState('i-1', 'Inst', 'AWS::EC2::Instance', {
        ImageId: 'ami-1',
        InstanceInitiatedShutdownBehavior: 'terminate',
      })
    ).rejects.toThrow('denied');
  });
});

describe('parent review round (#5633 / #5630)', () => {
  const VPC = { CidrBlock: '10.0.0.0/16' };
  const INST = { ImageId: 'ami-1', InstanceType: 't3.nano', SubnetId: 'subnet-1' };
  const update = (
    type: string,
    id: string,
    desired: Record<string, unknown>,
    previous: Record<string, unknown>,
    context?: Record<string, unknown>
  ) => new EC2Provider().update('L', id, type, desired, previous, context);

  it.each([
    ['VpcEncryptionControl', { VpcEncryptionControl: { Mode: 'enforce' } }, { VpcEncryptionControl: { Mode: 'monitor' } }],
    ['Ipv4NetmaskLength', { Ipv4IpamPoolId: 'p', Ipv4NetmaskLength: 28 }, { Ipv4IpamPoolId: 'p', Ipv4NetmaskLength: 24 }],
    ['Ipv4IpamPoolId', { Ipv4IpamPoolId: 'p2' }, { Ipv4IpamPoolId: 'p1' }],
  ])('refuses a changed VPC %s before any call (only drift --revert reaches update with one)', async (key, desired, previous) => {
    const error = await update('AWS::EC2::VPC', 'vpc-1', { ...VPC, ...desired }, { ...VPC, ...previous }).catch(
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(ResourceUpdateNotSupportedError);
    expect(String(error)).toContain(key);
    expect(mockSend).not.toHaveBeenCalled();
  });

  // The pool-id-less side is a `drift --revert` read-back (the pool id has no
  // readback). On the template path the same one-sided pool id moves the VPC
  // and is refused (go-to-k/cdkd#8092).
  it('does not refuse a VPC whose create-only values only differ in spelling, or a pool id the AWS side cannot carry', async () => {
    const desired = { Ipv4IpamPoolId: 'p', Ipv4NetmaskLength: '28', VpcEncryptionControl: { Mode: 'monitor' } };
    const previous = { Ipv4NetmaskLength: 28, VpcEncryptionControl: { Mode: 'monitor' } };
    await update('AWS::EC2::VPC', 'vpc-1', desired, previous, { desiredFromAwsReadback: true });
    await expect(update('AWS::EC2::VPC', 'vpc-1', desired, previous)).rejects.toThrow(
      /Ipv4IpamPoolId can be set only when the VPC is created/
    );
  });

  it.each([
    ['CpuOptions', { CpuOptions: { CoreCount: 1, ThreadsPerCore: 1 } }, { CpuOptions: { CoreCount: 1, ThreadsPerCore: 2 } }],
    ['HibernationOptions', { HibernationOptions: { Configured: true } }, { HibernationOptions: { Configured: false } }],
  ])('refuses a changed Instance %s before any call', async (key, desired, previous) => {
    const error = await update('AWS::EC2::Instance', 'i-1', { ...INST, ...desired }, { ...INST, ...previous }).catch(
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(ResourceUpdateNotSupportedError);
    expect(String(error)).toContain(key);
    expect(isRefusedBeforeApplying(error, 'L')).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('does not refuse Instance create-only values that only differ in spelling', async () => {
    await update(
      'AWS::EC2::Instance',
      'i-new',
      { ...INST, CpuOptions: { CoreCount: '1', ThreadsPerCore: '1' }, HibernationOptions: { Configured: 'true' } },
      { ...INST, CpuOptions: { CoreCount: 1, ThreadsPerCore: 1 }, HibernationOptions: { Configured: true } }
    );
    expect(sent(ModifyInstanceAttributeCommand)).toHaveLength(0);
  });

  it('refuses a blank Ipv4IpamPoolId beside a CidrBlock', async () => {
    await expect(
      new EC2Provider().create('Vpc', 'AWS::EC2::VPC', { ...VPC, Ipv4IpamPoolId: '' })
    ).rejects.toThrow(/Ipv4IpamPoolId must not be blank/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('names the state record in a replayed VpcEncryptionControl refusal', async () => {
    const error = await new EC2Provider()
      .create('Vpc', 'AWS::EC2::VPC', { ...VPC, VpcEncryptionControl: 'x' }, { replayingState: true })
      .catch((e: unknown) => e);
    expect(String(error)).toContain('The value comes from the state record being restored');
  });

  it.each([33, -1])('refuses Ipv4NetmaskLength %s before any call', async (n) => {
    await expect(
      new EC2Provider().create('Vpc', 'AWS::EC2::VPC', { Ipv4IpamPoolId: 'p', Ipv4NetmaskLength: n })
    ).rejects.toThrow(/Ipv4NetmaskLength must be an integer between 0 and 32/);
  });

  it('sends an empty HibernationOptions block as declared', async () => {
    await new EC2Provider().create('Inst', 'AWS::EC2::Instance', { ...INST, HibernationOptions: {} });
    expect(sent(RunInstancesCommand)[0]).toMatchObject({ HibernationOptions: {} });
  });

  it('refuses an InstanceInitiatedShutdownBehavior update it cannot read as a string', async () => {
    await expect(
      update(
        'AWS::EC2::Instance',
        'i-new',
        { ...INST, InstanceInitiatedShutdownBehavior: ['stop'] },
        { ...INST, InstanceInitiatedShutdownBehavior: 'terminate' }
      )
    ).rejects.toThrow(/InstanceInitiatedShutdownBehavior/);
    expect(sent(ModifyInstanceAttributeCommand)).toHaveLength(0);
  });

  it('refuses a recorded stand-in shutdown behavior forward, and keeps the live one on a replay', async () => {
    const standIn = { ...INST, InstanceInitiatedShutdownBehavior: '{{resolve:ssm:/x}}' };
    const previous = { ...INST, InstanceInitiatedShutdownBehavior: 'terminate' };
    await expect(update('AWS::EC2::Instance', 'i-new', standIn, previous)).rejects.toThrow(
      /recorded stand-in/
    );
    await update('AWS::EC2::Instance', 'i-new', standIn, previous, { replayingState: true });
    expect(sent(ModifyInstanceAttributeCommand)).toHaveLength(0);
    expect(warn.mock.calls.flat().join('\n')).toMatch(/InstanceInitiatedShutdownBehavior at its current AWS value/);
  });

  it('reports the pool\'s VPCs when a CreateVpc from an IPAM pool ended ambiguously', async () => {
    resetEc2CreateRetryStateForTests();
    let first = true;
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof CreateVpcCommand) {
        if (first) {
          first = false;
          return Promise.reject(
            Object.assign(new Error('We encountered an internal error. Please try again.'), {
              name: 'InternalError',
              $fault: 'server',
              $metadata: { httpStatusCode: 500 },
            })
          );
        }
        return Promise.resolve({ Vpc: { VpcId: 'vpc-second', CidrBlock: '10.240.0.16/28' } });
      }
      if (cmd instanceof GetIpamPoolAllocationsCommand) {
        return Promise.resolve({
          IpamPoolAllocations: [{ ResourceType: 'vpc', ResourceId: 'vpc-lost' }],
        });
      }
      if (cmd instanceof DescribeVpcsCommand) {
        return Promise.resolve({
          Vpcs: [{ VpcId: 'vpc-lost', CidrBlock: '10.240.0.0/28', IsDefault: false }],
        });
      }
      return Promise.resolve({});
    });
    const provider = new EC2Provider();
    const props = { Ipv4IpamPoolId: 'ipam-pool-1', Ipv4NetmaskLength: 28 };
    await expect(provider.create('Vpc', 'AWS::EC2::VPC', props)).rejects.toThrow();
    await provider.create('Vpc', 'AWS::EC2::VPC', props);
    expect(sent(GetIpamPoolAllocationsCommand)[0]).toMatchObject({ IpamPoolId: 'ipam-pool-1' });
    const line = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(line).toContain('a VPC allocated from IPAM pool ipam-pool-1');
    expect(line).toContain('vpc-lost');
    resetEc2CreateRetryStateForTests();
  });
});

describe('IPAM VPC delete waits for the pool allocation to be released (#5633)', () => {
  const defaults = { ...vpcIpamReleaseWait };
  beforeEach(() => {
    vpcIpamReleaseWait.pollIntervalMs = 1;
    vpcIpamReleaseWait.maxWaitMs = 50;
  });
  afterEach(() => Object.assign(vpcIpamReleaseWait, defaults));

  const allocationsFor = (answers: Array<string[] | Error>) => {
    let i = 0;
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof GetIpamPoolAllocationsCommand) {
        const answer = answers[Math.min(i++, answers.length - 1)]!;
        if (answer instanceof Error) return Promise.reject(answer);
        return Promise.resolve({
          IpamPoolAllocations: answer.map((id) => ({ ResourceType: 'vpc', ResourceId: id })),
        });
      }
      return Promise.resolve({});
    });
  };
  const IPAM_VPC = { Ipv4IpamPoolId: 'ipam-pool-0abc', Ipv4NetmaskLength: 28 };

  it('returns once the pool no longer lists the deleted VPC', async () => {
    allocationsFor([['vpc-1', 'vpc-other'], ['vpc-1'], ['vpc-other']]);
    await new EC2Provider().delete('Vpc', 'vpc-1', 'AWS::EC2::VPC', IPAM_VPC);
    const names = mockSend.mock.calls.map((c) => (c[0] as object).constructor.name);
    expect(names[0]).toBe(DeleteVpcCommand.name);
    expect(sent(GetIpamPoolAllocationsCommand)).toHaveLength(3);
    expect(sent(GetIpamPoolAllocationsCommand)[0]).toMatchObject({ IpamPoolId: 'ipam-pool-0abc' });
    expect(warn).not.toHaveBeenCalled();
    // The wait is long, so it is announced, naming what it waits for.
    expect(info.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'Waiting for IPAM pool ipam-pool-0abc to release the allocation of deleted VPC vpc-1'
    );
  });

  it('warns and returns when the allocation outlives the cap, naming the consequence', async () => {
    allocationsFor([['vpc-1']]);
    await new EC2Provider().delete('Vpc', 'vpc-1', 'AWS::EC2::VPC', IPAM_VPC);
    const line = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(line).toContain('stopped waiting');
    expect(line).toContain('The CIDR has one or more allocations');
  });

  it('reads past the first page of allocations before calling the VPC released', async () => {
    let call = 0;
    mockSend.mockImplementation((cmd: unknown) => {
      if (!(cmd instanceof GetIpamPoolAllocationsCommand)) return Promise.resolve({});
      call++;
      // Polls 1-2: the VPC sits on the SECOND page. Poll 3: released.
      if (call <= 4) {
        return Promise.resolve(
          cmd.input.NextToken === undefined
            ? { IpamPoolAllocations: [{ ResourceType: 'vpc', ResourceId: 'vpc-other' }], NextToken: 'p2' }
            : { IpamPoolAllocations: [{ ResourceType: 'vpc', ResourceId: 'vpc-1' }] }
        );
      }
      return Promise.resolve({ IpamPoolAllocations: [] });
    });
    await new EC2Provider().delete('Vpc', 'vpc-1', 'AWS::EC2::VPC', IPAM_VPC);
    expect(sent(GetIpamPoolAllocationsCommand).length).toBeGreaterThanOrEqual(5);
    expect(sent(GetIpamPoolAllocationsCommand)[1]).toMatchObject({ NextToken: 'p2' });
  });

  it('keeps waiting when the allocation listing is cut at the page cap', async () => {
    mockSend.mockImplementation((cmd: unknown) =>
      Promise.resolve(
        cmd instanceof GetIpamPoolAllocationsCommand
          ? { IpamPoolAllocations: [{ ResourceType: 'vpc', ResourceId: 'vpc-other' }], NextToken: 'more' }
          : {}
      )
    );
    await new EC2Provider().delete('Vpc', 'vpc-1', 'AWS::EC2::VPC', IPAM_VPC);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('stopped waiting');
  });

  it('counts a pool that is already gone as released', async () => {
    allocationsFor([
      Object.assign(new Error('The IPAM pool does not exist.'), { name: 'InvalidIpamPoolId.NotFound' }),
    ]);
    await new EC2Provider().delete('Vpc', 'vpc-1', 'AWS::EC2::VPC', IPAM_VPC);
    expect(sent(GetIpamPoolAllocationsCommand)).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns and returns when the allocations cannot be listed', async () => {
    allocationsFor([Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' })]);
    await new EC2Provider().delete('Vpc', 'vpc-1', 'AWS::EC2::VPC', IPAM_VPC);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('could not be read');
  });

  it.each([
    ['a CidrBlock VPC', { CidrBlock: '10.0.0.0/16' }],
    ['a redacted pool id', { Ipv4IpamPoolId: '***' }],
    ['no recorded properties', undefined],
  ])('does not wait for %s', async (_label, properties) => {
    allocationsFor([['vpc-1']]);
    info.mockClear();
    await new EC2Provider().delete('Vpc', 'vpc-1', 'AWS::EC2::VPC', properties);
    expect(sent(GetIpamPoolAllocationsCommand)).toHaveLength(0);
    expect(info.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('IPAM pool');
  });
});
