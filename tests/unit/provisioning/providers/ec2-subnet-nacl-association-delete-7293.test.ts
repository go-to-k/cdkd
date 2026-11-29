import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DescribeNetworkAclsCommand,
  ReplaceNetworkAclAssociationCommand,
} from '@aws-sdk/client-ec2';

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('../../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: {
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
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

import { EC2Provider } from '../../../../src/provisioning/providers/ec2-provider.js';

const TYPE = 'AWS::EC2::SubnetNetworkAclAssociation';

function awsError(name: string, message: string): Error {
  return Object.assign(new Error(message), {
    name,
    $fault: 'client',
    $metadata: { httpStatusCode: 400 },
  });
}

/**
 * go-to-k/cdkd#7293: the association's delete returns the subnet to its VPC's
 * default network ACL, as CloudFormation does. The no-op it replaced left the
 * subnet on the custom ACL, so the ACL's own delete failed with
 * DependencyViolation whenever it ran before the subnet's.
 */
describe('EC2Provider - SubnetNetworkAclAssociation delete (#7293)', () => {
  let provider: EC2Provider;

  beforeEach(() => {
    mockSend.mockReset();
    provider = new EC2Provider();
  });

  it('re-associates the subnet with the VPC default network ACL', async () => {
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeNetworkAclsCommand) {
        const filters = command.input.Filters ?? [];
        if (filters.some((f) => f.Name === 'association.association-id')) {
          return {
            NetworkAcls: [
              {
                NetworkAclId: 'acl-custom',
                VpcId: 'vpc-1',
                IsDefault: false,
                Associations: [
                  { NetworkAclAssociationId: 'aclassoc-1', SubnetId: 'subnet-1' },
                ],
              },
            ],
          };
        }
        return { NetworkAcls: [{ NetworkAclId: 'acl-default', VpcId: 'vpc-1', IsDefault: true }] };
      }
      if (command instanceof ReplaceNetworkAclAssociationCommand) {
        return { NewAssociationId: 'aclassoc-2' };
      }
      throw new Error(`unexpected command ${String(command)}`);
    });

    await expect(provider.delete('Assoc', 'aclassoc-1', TYPE, {})).resolves.toBeUndefined();

    const calls = mockSend.mock.calls.map((c) => c[0] as { input: unknown });
    const lookup = calls[0] as DescribeNetworkAclsCommand;
    expect(lookup.input.Filters).toEqual([
      { Name: 'association.association-id', Values: ['aclassoc-1'] },
    ]);
    const defaults = calls[1] as DescribeNetworkAclsCommand;
    expect(defaults.input.Filters).toEqual([
      { Name: 'vpc-id', Values: ['vpc-1'] },
      { Name: 'default', Values: ['true'] },
    ]);
    const replace = calls[2];
    expect(replace).toBeInstanceOf(ReplaceNetworkAclAssociationCommand);
    expect(replace.input).toEqual({ AssociationId: 'aclassoc-1', NetworkAclId: 'acl-default' });
  });

  it('treats an association neither the describe nor the record can place as already gone', async () => {
    mockSend.mockResolvedValueOnce({ NetworkAcls: [] });

    await expect(provider.delete('Assoc', 'aclassoc-1', TYPE, {})).resolves.toBeUndefined();
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('still returns the subnet when the describe does not show a fresh association yet', async () => {
    mockSend
      .mockResolvedValueOnce({ NetworkAcls: [] })
      .mockResolvedValueOnce({
        NetworkAcls: [{ NetworkAclId: 'acl-custom', VpcId: 'vpc-1', IsDefault: false }],
      })
      .mockResolvedValueOnce({ NetworkAcls: [{ NetworkAclId: 'acl-default', IsDefault: true }] })
      .mockResolvedValueOnce({ NewAssociationId: 'aclassoc-2' });

    await expect(
      provider.delete('Assoc', 'aclassoc-1', TYPE, { NetworkAclId: 'acl-custom', SubnetId: 'subnet-1' })
    ).resolves.toBeUndefined();

    const calls = mockSend.mock.calls.map((c) => c[0] as { input: Record<string, unknown> });
    expect(calls[1].input).toEqual({ NetworkAclIds: ['acl-custom'] });
    expect(calls[3]).toBeInstanceOf(ReplaceNetworkAclAssociationCommand);
    expect(calls[3].input).toEqual({ AssociationId: 'aclassoc-1', NetworkAclId: 'acl-default' });
  });

  it('refuses the already-gone answer when the client is in another region', async () => {
    mockSend.mockResolvedValueOnce({ NetworkAcls: [] });

    await expect(
      provider.delete('Assoc', 'aclassoc-1', TYPE, {}, { expectedRegion: 'eu-west-1' })
    ).rejects.toThrow(/Refusing to treat NotFound as idempotent delete success for Assoc/);
  });

  it('refuses a not-found replace as gone when the client is in another region', async () => {
    mockSend
      .mockResolvedValueOnce({ NetworkAcls: [] })
      .mockResolvedValueOnce({
        NetworkAcls: [{ NetworkAclId: 'acl-custom', VpcId: 'vpc-1', IsDefault: false }],
      })
      .mockResolvedValueOnce({ NetworkAcls: [{ NetworkAclId: 'acl-default', IsDefault: true }] })
      .mockRejectedValueOnce(
        awsError('InvalidAssociationID.NotFound', "The association ID 'aclassoc-1' does not exist")
      );

    await expect(
      provider.delete(
        'Assoc',
        'aclassoc-1',
        TYPE,
        { NetworkAclId: 'acl-custom' },
        { expectedRegion: 'eu-west-1' }
      )
    ).rejects.toThrow(/Refusing to treat NotFound as idempotent delete success for Assoc/);
  });

  it('leaves an association already on the default ACL as it is', async () => {
    mockSend.mockResolvedValueOnce({
      NetworkAcls: [
        {
          NetworkAclId: 'acl-default',
          VpcId: 'vpc-1',
          IsDefault: true,
          Associations: [{ NetworkAclAssociationId: 'aclassoc-1', SubnetId: 'subnet-1' }],
        },
      ],
    });

    await expect(provider.delete('Assoc', 'aclassoc-1', TYPE, {})).resolves.toBeUndefined();
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('treats a replace refused with InvalidAssociationID.NotFound as already gone', async () => {
    mockSend
      .mockResolvedValueOnce({
        NetworkAcls: [
          {
            NetworkAclId: 'acl-custom',
            VpcId: 'vpc-1',
            IsDefault: false,
            Associations: [{ NetworkAclAssociationId: 'aclassoc-1', SubnetId: 'subnet-1' }],
          },
        ],
      })
      .mockResolvedValueOnce({ NetworkAcls: [{ NetworkAclId: 'acl-default', IsDefault: true }] })
      .mockRejectedValueOnce(
        awsError('InvalidAssociationID.NotFound', "The association ID 'aclassoc-1' does not exist")
      );

    await expect(provider.delete('Assoc', 'aclassoc-1', TYPE, {})).resolves.toBeUndefined();
  });

  it('fails, never reports deleted, when the replace is refused', async () => {
    mockSend
      .mockResolvedValueOnce({
        NetworkAcls: [
          {
            NetworkAclId: 'acl-custom',
            VpcId: 'vpc-1',
            IsDefault: false,
            Associations: [{ NetworkAclAssociationId: 'aclassoc-1', SubnetId: 'subnet-1' }],
          },
        ],
      })
      .mockResolvedValueOnce({ NetworkAcls: [{ NetworkAclId: 'acl-default', IsDefault: true }] })
      .mockRejectedValueOnce(awsError('UnauthorizedOperation', 'You are not authorized'));

    const failure = provider.delete('Assoc', 'aclassoc-1', TYPE, {});
    await expect(failure).rejects.toThrow(/Failed to delete SubnetNetworkAclAssociation Assoc/);
    // AWS's own text names the caller (#2319): only the error class is kept.
    await expect(failure).rejects.not.toThrow(/not authorized/);
  });

  it('fails when the VPC has no default ACL to return the subnet to', async () => {
    mockSend
      .mockResolvedValueOnce({
        NetworkAcls: [
          {
            NetworkAclId: 'acl-custom',
            VpcId: 'vpc-1',
            IsDefault: false,
            Associations: [{ NetworkAclAssociationId: 'aclassoc-1', SubnetId: 'subnet-1' }],
          },
        ],
      })
      .mockResolvedValueOnce({ NetworkAcls: [] });

    await expect(provider.delete('Assoc', 'aclassoc-1', TYPE, {})).rejects.toThrow(
      /has no default network ACL/
    );
    expect(mockSend).toHaveBeenCalledTimes(2);
  });
});
