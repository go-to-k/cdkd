import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// A delete may take a not-found answer as "already gone" only when it is about the resource itself.

const { mockSend, logger } = vi.hoisted(() => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
  return { mockSend: vi.fn(), logger };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...logger, child: () => logger }),
}));

import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { GONE_CODES } from '../../../src/provisioning/providers/ec2/gone-answer.js';

const ID = '0aaaaaaaaaaaaaaa1';
const PHYSICAL_ID: Record<string, string> = {
  'AWS::EC2::EIP': `203.0.113.10|eipalloc-${ID}`,
  'AWS::EC2::Instance': `i-${ID}`,
  'AWS::EC2::InternetGateway': `igw-${ID}`,
  'AWS::EC2::NatGateway': `nat-${ID}`,
  'AWS::EC2::NetworkAcl': `acl-${ID}`,
  'AWS::EC2::NetworkAclEntry': `acl-${ID}|100|true`,
  'AWS::EC2::Route': `rtb-${ID}|0.0.0.0/0`,
  'AWS::EC2::RouteTable': `rtb-${ID}`,
  'AWS::EC2::SecurityGroup': `sg-${ID}`,
  'AWS::EC2::SecurityGroupIngress': `sg-${ID}|tcp|443|443`,
  'AWS::EC2::Subnet': `subnet-${ID}`,
  'AWS::EC2::SubnetNetworkAclAssociation': `aclassoc-${ID}`,
  'AWS::EC2::SubnetRouteTableAssociation': `rtbassoc-${ID}`,
  'AWS::EC2::VPC': `vpc-${ID}`,
  'AWS::EC2::VPCGatewayAttachment': `IGW|vpc-${ID}`,
};
const PROPERTIES: Record<string, Record<string, unknown>> = {
  'AWS::EC2::SecurityGroupIngress': {
    GroupId: `sg-${ID}`, IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '10.0.0.0/8',
  },
  'AWS::EC2::VPCGatewayAttachment': { VpcId: `vpc-${ID}`, InternetGatewayId: `igw-${ID}` },
};

const source = readFileSync('src/provisioning/providers/ec2-provider.ts', 'utf8');
const body = source.slice(source.indexOf('  async delete('));
const TYPES = [
  ...body.slice(0, body.indexOf('default:')).matchAll(/case '(AWS::EC2::\w+)'/g),
].map((m) => m[1]!);

let clock = 0;
function remove(type: string, name: string, message: string) {
  mockSend.mockRejectedValue(Object.assign(new Error(message), { name }));
  const provider = new EC2Provider();
  vi.spyOn(provider, 'sleep').mockImplementation(async (ms: number) => {
    clock += ms;
  });
  return provider.delete('Res', PHYSICAL_ID[type]!, type, PROPERTIES[type] ?? {}, {
    expectedRegion: 'us-east-1',
  });
}

beforeEach(() => {
  vi.restoreAllMocks();
  mockSend.mockReset();
  clock = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
});

describe('an EC2 delete answered by a not-found (#9980)', () => {
  it('lists every type the provider deletes', () => {
    expect(TYPES.length).toBeGreaterThan(10);
    expect(Object.keys(GONE_CODES).sort()).toEqual([...TYPES].sort());
    expect(Object.keys(PHYSICAL_ID).sort()).toEqual([...TYPES].sort());
  });

  it.each(TYPES)('%s: the not-found of another resource keeps the record', async (type) => {
    const error = await remove(
      type,
      'InvalidNetworkInterfaceID.NotFound',
      "The networkInterface ID 'eni-0bbbbbbbbbbbbbbb2' does not exist"
    ).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(Error);
    expect(isMarkedNotGone(error)).toBe(true);
  });

  it.each(TYPES.flatMap((type) => GONE_CODES[type]!.map((code) => [type, code] as const)))(
    '%s: %s counts as deleted',
    async (type, code) => {
      await expect(remove(type, code, 'Refused')).resolves.not.toThrow();
    }
  );

  it.each(TYPES.filter((type) => /-[0-9a-f]{17}/.test(PHYSICAL_ID[type]!)))(
    '%s: an unlisted code that names its own id counts as deleted',
    async (type) => {
      const own = /[a-z]+-[0-9a-f]{17}/.exec(PHYSICAL_ID[type]!)![0];
      await expect(
        remove(type, 'InvalidSomething.NotFound', `The ID '${own}' does not exist`)
      ).resolves.not.toThrow();
    }
  );

  // The codes of the EC2 API reference, written out: a row dropped from the table fails here.
  it.each([
    ['AWS::EC2::EIP', 'InvalidAllocationID.NotFound'],
    ['AWS::EC2::Instance', 'InvalidInstanceID.NotFound'],
    ['AWS::EC2::InternetGateway', 'InvalidInternetGatewayID.NotFound'],
    ['AWS::EC2::NatGateway', 'NatGatewayNotFound'],
    ['AWS::EC2::NetworkAcl', 'InvalidNetworkAclID.NotFound'],
    ['AWS::EC2::NetworkAclEntry', 'InvalidNetworkAclEntry.NotFound'],
    ['AWS::EC2::Route', 'InvalidRoute.NotFound'],
    ['AWS::EC2::RouteTable', 'InvalidRouteTableID.NotFound'],
    ['AWS::EC2::SecurityGroup', 'InvalidGroup.NotFound'],
    ['AWS::EC2::SecurityGroup', 'InvalidSecurityGroupID.NotFound'],
    ['AWS::EC2::SecurityGroupIngress', 'InvalidPermission.NotFound'],
    ['AWS::EC2::SecurityGroupIngress', 'InvalidPrefixListID.NotFound'],
    ['AWS::EC2::Subnet', 'InvalidSubnetID.NotFound'],
    ['AWS::EC2::Subnet', 'InvalidSubnetId.NotFound'],
    ['AWS::EC2::SubnetNetworkAclAssociation', 'InvalidAssociationID.NotFound'],
    ['AWS::EC2::SubnetRouteTableAssociation', 'InvalidAssociationID.NotFound'],
    ['AWS::EC2::VPC', 'InvalidVpcID.NotFound'],
    ['AWS::EC2::VPCGatewayAttachment', 'Gateway.NotAttached'],
  ])('%s: the documented %s counts as deleted', async (type, code) => {
    await expect(remove(type, code, 'Refused')).resolves.not.toThrow();
  });

  it.each(TYPES)('%s: a failure that only reads like a not-found keeps the record', async (type) => {
    const error = await remove(
      type,
      'TokenProviderError',
      'The SSO session token was not found or is invalid'
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(isMarkedNotGone(error)).toBe(true);
  });

  it('an address the interface answer mentions is not the one that is missing', async () => {
    await expect(
      remove(
        'AWS::EC2::EIP',
        'InvalidNetworkInterfaceID.NotFound',
        `The networkInterface ID 'eni-0bbbbbbbbbbbbbbb2' for eipalloc-${ID} does not exist`
      )
    ).rejects.toThrow();
  });

  describe('a subnet ACL association', () => {
    const type = 'AWS::EC2::SubnetNetworkAclAssociation';
    const gone = Object.assign(new Error('Refused'), { name: 'InvalidNetworkAclID.NotFound' });
    const removeWith = (answer: (input: Record<string, unknown>, replace: boolean) => unknown) => {
      mockSend.mockImplementation(async (command: object) =>
        answer(
          (command as { input: Record<string, unknown> }).input,
          command.constructor.name === 'ReplaceNetworkAclAssociationCommand'
        )
      );
      return new EC2Provider().delete(
        'Res', PHYSICAL_ID[type]!, type,
        { SubnetId: `subnet-${ID}`, NetworkAclId: `acl-${ID}` },
        { expectedRegion: 'us-east-1' }
      );
    };

    it('keeps its record when the ACL it should move to is gone', async () => {
      const acl = {
        VpcId: `vpc-${ID}`,
        NetworkAclId: 'acl-0ccccccccccccccc3',
        Associations: [{ NetworkAclAssociationId: PHYSICAL_ID[type] }],
      };
      const error = await removeWith((_, replace) => {
        if (replace) throw gone;
        return { NetworkAcls: [acl] };
      }).catch((e: unknown) => e);
      expect(isMarkedNotGone(error)).toBe(true);
    });

    it('is gone when the ACL its record names is gone', async () => {
      await expect(
        removeWith((input) => {
          if (input['NetworkAclIds'] !== undefined) throw gone;
          return { NetworkAcls: [] };
        })
      ).resolves.not.toThrow();
    });
  });

  it('a VPN gateway detach follows the same rule', async () => {
    const detach = (name: string) => {
      mockSend.mockRejectedValue(Object.assign(new Error('Refused'), { name }));
      const provider = new EC2Provider();
      vi.spyOn(provider, 'sleep').mockImplementation(async (ms: number) => {
        clock += ms;
      });
      const properties = { VpcId: `vpc-${ID}`, VpnGatewayId: `vgw-${ID}` };
      return provider.delete(
        'Res', `VGW|vpc-${ID}`, 'AWS::EC2::VPCGatewayAttachment', properties,
        { expectedRegion: 'us-east-1' }
      );
    };
    await expect(detach('InvalidVpnGatewayAttachment.NotFound')).resolves.not.toThrow();
    await expect(detach('InvalidVpnGatewayID.NotFound')).resolves.not.toThrow();
    await expect(detach('InvalidNetworkInterfaceID.NotFound')).rejects.toThrow();
  });
});
