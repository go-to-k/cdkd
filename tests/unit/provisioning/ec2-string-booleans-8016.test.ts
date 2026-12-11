import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateNetworkAclEntryCommand,
  DeleteNetworkAclEntryCommand,
  DescribeNetworkAclsCommand,
  ReplaceNetworkAclEntryCommand,
  CreateVpcCommand,
  ModifyInstanceAttributeCommand,
  ModifyVpcAttributeCommand,
  RunInstancesCommand,
} from '@aws-sdk/client-ec2';

// go-to-k/cdkd#8016: CloudFormation reads a boolean spelled `'True'` /
// `'FALSE'` as the boolean (`coerceCfnBoolean`). The EC2 providers matched
// only `true` / `'true'`: the Instance dropped `'True'` from RunInstances and
// from the update (DisableApiTermination, EbsOptimized, the network-interface
// flags), the VPC read `'True'` as "leave the default" and `'yes'` as
// `false`, and the NACL entry sent the string through. A value
// `coerceCfnBoolean` cannot read is refused before any call.

const { mockSend, warn } = vi.hoisted(() => ({ mockSend: vi.fn(), warn: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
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
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const INSTANCE = 'AWS::EC2::Instance';
const BASE = { ImageId: 'ami-1', InstanceType: 't3.nano' };
const NI = { DeviceIndex: '0', SubnetId: 'subnet-1' };

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => undefined,
    (e: unknown) => e
  );
}

function sent(cls: abstract new (...args: never[]) => object): Array<{ input: Record<string, unknown> }> {
  return mockSend.mock.calls.map((c) => c[0]).filter((c) => c instanceof cls);
}

let provider: EC2Provider;
beforeEach(() => {
  mockSend.mockReset();
  warn.mockReset();
  mockSend.mockResolvedValue({});
  provider = new EC2Provider();
});

describe('EC2 Instance booleans in any case (go-to-k/cdkd#8016)', () => {
  it.each(['True', 'TRUE', 'true', true])('launches with DisableApiTermination / EbsOptimized %j', async (v) => {
    await provider.create('Web', INSTANCE, { ...BASE, DisableApiTermination: v, EbsOptimized: v }).catch(() => undefined);
    const input = sent(RunInstancesCommand)[0]!.input;
    expect(input['DisableApiTermination']).toBe(true);
    expect(input['EbsOptimized']).toBe(true);
  });

  it('launches with every network-interface flag spelled in another case', async () => {
    await provider
      .create('Web', INSTANCE, {
        ...BASE,
        NetworkInterfaces: [
          {
            ...NI,
            AssociatePublicIpAddress: 'True',
            AssociateCarrierIpAddress: 'FALSE',
            DeleteOnTermination: 'True',
            PrivateIpAddresses: [
              { PrivateIpAddress: '10.0.0.5', Primary: 'True' },
              { PrivateIpAddress: '10.0.0.6', Primary: 'False' },
            ],
          },
        ],
      })
      .catch(() => undefined);
    const [ni] = sent(RunInstancesCommand)[0]!.input['NetworkInterfaces'] as Array<Record<string, unknown>>;
    expect(ni).toMatchObject({
      AssociatePublicIpAddress: true,
      AssociateCarrierIpAddress: false,
      DeleteOnTermination: true,
      PrivateIpAddresses: [
        { PrivateIpAddress: '10.0.0.5', Primary: true },
        { PrivateIpAddress: '10.0.0.6', Primary: false },
      ],
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ['DisableApiTermination', { DisableApiTermination: 'yes' }],
    ['EbsOptimized', { EbsOptimized: 'on' }],
    ['NetworkInterfaces[0].AssociatePublicIpAddress', { NetworkInterfaces: [{ ...NI, AssociatePublicIpAddress: 'yes' }] }],
    ['NetworkInterfaces[0].AssociateCarrierIpAddress', { NetworkInterfaces: [{ ...NI, AssociateCarrierIpAddress: 1 }] }],
    ['NetworkInterfaces[0].DeleteOnTermination', { NetworkInterfaces: [{ ...NI, DeleteOnTermination: null }] }],
    [
      'NetworkInterfaces[0].PrivateIpAddresses[0].Primary',
      { NetworkInterfaces: [{ ...NI, PrivateIpAddresses: [{ PrivateIpAddress: '10.0.0.5', Primary: 'no' }] }] },
    ],
  ])('refuses the launch for an unreadable %s before any call', async (path, overlay) => {
    const err = await caught(() => provider.create('Web', INSTANCE, { ...BASE, ...overlay }));
    expect(err).toBeInstanceOf(ProvisioningError);
    expect((err as Error).message).toContain(`${path} must be a boolean`);
    expect(sent(RunInstancesCommand)).toHaveLength(0);
  });

  it('applies a DisableApiTermination spelled "True" on update', async () => {
    await provider.update(
      'Web',
      'i-1',
      INSTANCE,
      { ...BASE, DisableApiTermination: 'True' },
      { ...BASE, DisableApiTermination: false }
    );
    expect(sent(ModifyInstanceAttributeCommand).map((c) => c.input['DisableApiTermination'])).toContainEqual({
      Value: true,
    });
  });

  it('reads a record spelled "True" as unchanged', async () => {
    await provider.update(
      'Web',
      'i-1',
      INSTANCE,
      { ...BASE, DisableApiTermination: true },
      { ...BASE, DisableApiTermination: 'True' }
    );
    expect(sent(ModifyInstanceAttributeCommand)).toHaveLength(0);
  });

  it('refuses an update to an unreadable DisableApiTermination before any call', async () => {
    const err = await caught(() =>
      provider.update(
        'Web',
        'i-1',
        INSTANCE,
        { ...BASE, DisableApiTermination: 'yes' },
        { ...BASE, DisableApiTermination: false }
      )
    );
    expect(err).toBeInstanceOf(ProvisioningError);
    expect(isRefusedBeforeApplying(err, 'Web')).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('warns on a drift --revert readback too (as EbsOptimized does), for the Instance and the VPC', async () => {
    await provider.update(
      'Web',
      'i-1',
      INSTANCE,
      { ...BASE, DisableApiTermination: 'yes' },
      { ...BASE, DisableApiTermination: false },
      { desiredFromAwsReadback: true }
    );
    await provider.update(
      'Net',
      'vpc-1',
      'AWS::EC2::VPC',
      { CidrBlock: '10.0.0.0/16', EnableDnsSupport: 'yes' },
      { CidrBlock: '10.0.0.0/16', EnableDnsSupport: true },
      { desiredFromAwsReadback: true }
    );
    const warned = warn.mock.calls.map((c) => String(c[0]));
    expect(warned.some((w) => /DisableApiTermination must be a boolean/.test(w))).toBe(true);
    expect(warned.some((w) => /EnableDnsSupport must be a boolean/.test(w))).toBe(true);
    expect(sent(ModifyInstanceAttributeCommand)).toHaveLength(0);
  });

  it('warns and leaves termination protection alone on a rollback replay', async () => {
    await provider.update(
      'Web',
      'i-1',
      INSTANCE,
      { ...BASE, DisableApiTermination: 'yes' },
      { ...BASE, DisableApiTermination: false },
      { replayingState: true }
    );
    expect(sent(ModifyInstanceAttributeCommand)).toHaveLength(0);
    expect(warn.mock.calls.some((c) => /DisableApiTermination must be a boolean/.test(String(c[0])))).toBe(
      true
    );
  });
});

describe('EC2 VPC DNS attributes in any case (go-to-k/cdkd#8016)', () => {
  const VPC = 'AWS::EC2::VPC';
  beforeEach(() => {
    mockSend.mockImplementation((cmd: unknown) =>
      Promise.resolve(cmd instanceof CreateVpcCommand ? { Vpc: { VpcId: 'vpc-1' } } : {})
    );
  });

  it('turns hostnames on and support off when spelled "True" / "FALSE"', async () => {
    await provider
      .create('Net', VPC, { CidrBlock: '10.0.0.0/16', EnableDnsHostnames: 'True', EnableDnsSupport: 'FALSE' })
      .catch(() => undefined);
    const modified = sent(ModifyVpcAttributeCommand).map((c) => c.input);
    expect(modified).toContainEqual({ VpcId: 'vpc-1', EnableDnsHostnames: { Value: true } });
    expect(modified).toContainEqual({ VpcId: 'vpc-1', EnableDnsSupport: { Value: false } });
  });

  it('refuses an unreadable DNS attribute before CreateVpc (it used to read "yes" as false)', async () => {
    const err = await caught(() =>
      provider.create('Net', VPC, { CidrBlock: '10.0.0.0/16', EnableDnsSupport: 'yes' })
    );
    expect(err).toBeInstanceOf(ProvisioningError);
    expect((err as Error).message).toContain('EnableDnsSupport must be a boolean');
    expect(sent(CreateVpcCommand)).toHaveLength(0);
  });

  it('refuses an unreadable DNS attribute on update before any call', async () => {
    const err = await caught(() =>
      provider.update(
        'Net',
        'vpc-1',
        VPC,
        { CidrBlock: '10.0.0.0/16', EnableDnsHostnames: 'yes' },
        { CidrBlock: '10.0.0.0/16', EnableDnsHostnames: false }
      )
    );
    expect(err).toBeInstanceOf(ProvisioningError);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('reads "True" on update as the boolean, on both sides', async () => {
    await provider.update(
      'Net',
      'vpc-1',
      VPC,
      { CidrBlock: '10.0.0.0/16', EnableDnsHostnames: 'True' },
      { CidrBlock: '10.0.0.0/16', EnableDnsHostnames: true }
    );
    expect(sent(ModifyVpcAttributeCommand)).toHaveLength(0);
  });
});

describe('EC2 NetworkAclEntry Egress in any case (go-to-k/cdkd#8016)', () => {
  const ENTRY = 'AWS::EC2::NetworkAclEntry';
  const BAG = { NetworkAclId: 'acl-1', RuleNumber: 100, Protocol: -1, RuleAction: 'allow', CidrBlock: '0.0.0.0/0' };

  it('creates an egress entry for "True" and names it as egress', async () => {
    const result = await provider.create('Rule', ENTRY, { ...BAG, Egress: 'True' });
    expect(sent(CreateNetworkAclEntryCommand)[0]!.input['Egress']).toBe(true);
    expect(result.physicalId).toBe('acl-1|100|true');
  });

  it('refuses an unreadable Egress before any call', async () => {
    const err = await caught(() => provider.create('Rule', ENTRY, { ...BAG, Egress: 'outbound' }));
    expect(err).toBeInstanceOf(ProvisioningError);
    expect((err as Error).message).toContain('Egress must be a boolean');
    expect(isMarkedNonRetryable(err)).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();
  });

  // go-to-k/cdkd#8016: an older cdkd packed the template's spelling into the
  // physical id (`acl-1|100|True`); every reader of that segment reads it as
  // CloudFormation reads the boolean.
  describe('a "True" egress segment in the physical id', () => {
    const OLD_ID = 'acl-1|100|True';

    it('deletes the egress entry', async () => {
      await provider.delete('Rule', OLD_ID, ENTRY, BAG);
      expect(sent(DeleteNetworkAclEntryCommand)[0]!.input['Egress']).toBe(true);
    });

    it('replaces the egress entry in place, naming it unchanged', async () => {
      await provider.update(
        'Rule',
        OLD_ID,
        ENTRY,
        { ...BAG, Egress: true, RuleAction: 'deny' },
        { ...BAG, Egress: 'True' }
      );
      expect(sent(ReplaceNetworkAclEntryCommand)[0]!.input['Egress']).toBe(true);
    });

    it('reads the egress entry back', async () => {
      mockSend.mockImplementation((cmd: unknown) =>
        Promise.resolve(
          cmd instanceof DescribeNetworkAclsCommand
            ? {
                NetworkAcls: [
                  {
                    NetworkAclId: 'acl-1',
                    Entries: [
                      { RuleNumber: 100, Egress: false, Protocol: '6', RuleAction: 'deny', CidrBlock: '10.0.0.0/8' },
                      { RuleNumber: 100, Egress: true, Protocol: '-1', RuleAction: 'allow', CidrBlock: '0.0.0.0/0' },
                    ],
                  },
                ],
              }
            : {}
        )
      );
      const state = await provider.readCurrentState!(OLD_ID, 'Rule', ENTRY);
      expect(state).toMatchObject({ Egress: true, RuleAction: 'allow' });
    });

    it('refuses an update whose Egress is null, as the create does', async () => {
      const err = await caught(() =>
        provider.update('Rule', 'acl-1|100|false', ENTRY, { ...BAG, Egress: null }, { ...BAG })
      );
      expect(err).toBeInstanceOf(ProvisioningError);
      expect((err as Error).message).toContain('Egress must be a boolean');
      expect(isMarkedNonRetryable(err)).toBe(true);
      expect(sent(ReplaceNetworkAclEntryCommand)).toHaveLength(0);
    });

    it('skips, never guesses, the delete of an id whose egress segment is no boolean', async () => {
      const result = await provider.delete('Rule', 'acl-1|100|yes', ENTRY, BAG);
      expect(sent(DeleteNetworkAclEntryCommand)).toHaveLength(0);
      expect(result).toMatchObject({ outcome: 'skipped' });
    });
  });
});
