/**
 * go-to-k/cdkd#8283: the post-write capture of an IAM user's and the EC2
 * network types' `Tags` keeps a tag cdkd did not write, and leaves out only
 * the keys this write's `UntagUser` / `DeleteTags` removed: the writer notes
 * them under the id it tagged, the capture takes them under the same one.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DescribeAddressesCommand,
  DescribeSecurityGroupsCommand,
  DescribeVpcsCommand,
} from '@aws-sdk/client-ec2';
import { GetUserCommand } from '@aws-sdk/client-iam';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    iam: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  };
  return { getLogger: () => logger };
});

import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import { ownWriteTagCapture } from '../../../src/provisioning/own-write-tags.js';
import {
  recordOwnWriteRemoval,
  takeOwnWriteRemovals,
} from '../../../src/provisioning/own-write-removals.js';

const tag = (Key: string, Value = 'v'): { Key: string; Value: string } => ({ Key, Value });
const NO_REMOVALS = { removedKeys: new Set<string>() };

describe('ownWriteTagCapture (#8283)', () => {
  it('returns the read as is off the post-write capture', () => {
    expect(ownWriteTagCapture([tag('a')], [tag('b')], undefined)).toEqual([tag('a')]);
  });

  it('keeps an undeclared tag the write did not remove', () => {
    expect(ownWriteTagCapture([tag('oob')], undefined, NO_REMOVALS)).toEqual([tag('oob')]);
  });

  it('leaves out a key the write removed and records nothing when none is left', () => {
    expect(
      ownWriteTagCapture([tag('gone')], undefined, { removedKeys: new Set(['gone']) })
    ).toBeUndefined();
  });

  it('keeps the declared value over a lagging read, and the other read tags', () => {
    expect(ownWriteTagCapture([tag('a', 'old'), tag('oob')], [tag('a', 'new')], NO_REMOVALS)).toEqual(
      [tag('a', 'new'), tag('oob')]
    );
  });

  it('keeps a declared tag the read does not show yet', () => {
    expect(ownWriteTagCapture([], [tag('a')], NO_REMOVALS)).toEqual([tag('a')]);
  });

  it('keeps the read when the declared value is not a tag list', () => {
    expect(ownWriteTagCapture([tag('a')], { 'Fn::GetAtt': ['X', 'Y'] }, NO_REMOVALS)).toEqual([
      tag('a'),
    ]);
  });
});

describe('the removal note round trip (#8283)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockResolvedValue({});
  });

  it('an EC2 VPC: DeleteTags notes the key, the capture leaves it out and keeps the rest', async () => {
    const provider = new EC2Provider();
    await provider.applyTagDiff('vpc-1', 'AWS::EC2::VPC', 'L', [tag('gone')], undefined, (s) => s);
    mockSend.mockImplementation((command: unknown) =>
      Promise.resolve(
        command instanceof DescribeVpcsCommand
          ? { Vpcs: [{ VpcId: 'vpc-1', Tags: [tag('gone'), tag('oob')] }] }
          : {}
      )
    );
    const read = (await provider.readCurrentState('vpc-1', 'L', 'AWS::EC2::VPC', {}, {
      afterOwnWrite: true,
    })) as Record<string, unknown>;
    expect(read['Tags']).toEqual([tag('oob')]);
  });

  it('a VPC re-read after a not-found error still leaves out the removed tag (the note is held)', async () => {
    const provider = new EC2Provider();
    await provider.applyTagDiff('vpc-3', 'AWS::EC2::VPC', 'L', [tag('gone')], undefined, (s) => s);
    let calls = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (!(command instanceof DescribeVpcsCommand)) return Promise.resolve({});
      calls++;
      if (calls === 1) {
        return Promise.reject(Object.assign(new Error('nf'), { name: 'InvalidVpcID.NotFound' }));
      }
      return Promise.resolve({ Vpcs: [{ VpcId: 'vpc-3', Tags: [tag('gone'), tag('oob')] }] });
    });
    const read = (await provider.readCurrentState('vpc-3', 'L', 'AWS::EC2::VPC', {}, {
      afterOwnWrite: true,
    })) as Record<string, unknown>;
    expect(calls).toBeGreaterThan(1);
    expect(read['Tags']).toEqual([tag('oob')]);
  });

  it('an EIP: the note is keyed by the allocation id the tags were written to', async () => {
    const provider = new EC2Provider();
    await provider.applyTagDiff('eipalloc-1', 'AWS::EC2::EIP', 'L', [tag('gone')], undefined, (s) => s);
    mockSend.mockImplementation((command: unknown) =>
      Promise.resolve(
        command instanceof DescribeAddressesCommand
          ? {
              Addresses: [
                { AllocationId: 'eipalloc-1', PublicIp: '1.2.3.4', Domain: 'vpc', Tags: [tag('gone')] },
              ],
            }
          : {}
      )
    );
    const read = (await provider.readCurrentState('1.2.3.4|eipalloc-1', 'L', 'AWS::EC2::EIP', {}, {
      afterOwnWrite: true,
    })) as Record<string, unknown>;
    expect(read).not.toHaveProperty('Tags');
  });

  it('an EC2 tag write first drops a note an earlier, failed update left behind', async () => {
    const provider = new EC2Provider();
    recordOwnWriteRemoval('AWS::EC2::VPC', 'vpc-2', 'Tags', 'stale');
    await provider.applyTagDiff('vpc-2', 'AWS::EC2::VPC', 'L', [], [tag('a')], (s) => s);
    expect(takeOwnWriteRemovals('AWS::EC2::VPC', 'vpc-2')?.get('Tags')).toBeUndefined();
  });

  it('a security group re-read after a not-found error still leaves out the removed tag', async () => {
    const provider = new EC2Provider();
    recordOwnWriteRemoval('AWS::EC2::SecurityGroup', 'sg-1', 'Tags', 'gone');
    let calls = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (!(command instanceof DescribeSecurityGroupsCommand)) return Promise.resolve({});
      calls++;
      if (calls === 1) {
        return Promise.reject(Object.assign(new Error('nf'), { name: 'InvalidGroup.NotFound' }));
      }
      return Promise.resolve({
        SecurityGroups: [
          { GroupId: 'sg-1', GroupName: 'g', Description: 'd', Tags: [tag('gone'), tag('oob')] },
        ],
      });
    });
    const read = (await provider.readCurrentState('sg-1', 'L', 'AWS::EC2::SecurityGroup', {}, {
      afterOwnWrite: true,
    })) as Record<string, unknown>;
    expect(calls).toBeGreaterThan(1);
    expect(read['Tags']).toEqual([tag('oob')]);
  });

  it('an EC2 Instance notes nothing: its tags are read as they are', async () => {
    const provider = new EC2Provider();
    await provider.applyTagDiff('i-1', 'AWS::EC2::Instance', 'L', [tag('gone')], undefined, (s) => s);
    expect(takeOwnWriteRemovals('AWS::EC2::Instance', 'i-1')).toBeUndefined();
  });

  it('an IAM user: TagUser notes only the tags it did not send, which keep the earlier baseline', async () => {
    const provider = new IAMUserGroupProvider();
    (provider as unknown as { ownWriteRereadDelaysMs: number[] }).ownWriteRereadDelaysMs = [];
    const log = { warn: vi.fn(), debug: vi.fn(), value: (s: string) => s };
    const pair = (Key: string, Value: string) => ({ Key, Value });
    const declared = [pair('color', 'blue'), pair('team', 'core')];
    await (
      provider as unknown as {
        applyUserTagDiff: (...args: unknown[]) => Promise<void>;
      }
    ).applyUserTagDiff('bob', 'AWS::IAM::User', 'L', [pair('color', 'red'), pair('team', 'core')], declared, log);
    // The read lags: it shows the color from before.
    mockSend.mockImplementation((command: unknown) =>
      Promise.resolve(
        command instanceof GetUserCommand
          ? { User: { UserName: 'bob', Path: '/', Tags: [pair('color', 'red'), pair('team', 'hand')] } }
          : {}
      )
    );
    const read = (await provider.readCurrentState('bob', 'L', 'AWS::IAM::User', { Tags: declared }, {
      afterOwnWrite: true,
      previousBaseline: { Tags: [pair('color', 'red'), pair('team', 'accepted')] },
    })) as Record<string, unknown>;
    expect(read['Tags']).toEqual([pair('color', 'blue'), pair('team', 'accepted')]);
  });

  it('an IAM user: UntagUser notes the key, the capture leaves it out and keeps the rest', async () => {
    const provider = new IAMUserGroupProvider();
    (provider as unknown as { ownWriteRereadDelaysMs: number[] }).ownWriteRereadDelaysMs = [];
    const log = { warn: vi.fn(), debug: vi.fn(), value: (s: string) => s };
    await (
      provider as unknown as {
        applyUserTagDiff: (...args: unknown[]) => Promise<void>;
      }
    ).applyUserTagDiff('alice', 'AWS::IAM::User', 'L', [tag('gone')], undefined, log);
    mockSend.mockImplementation((command: unknown) =>
      Promise.resolve(
        command instanceof GetUserCommand
          ? { User: { UserName: 'alice', Path: '/', Tags: [tag('gone'), tag('oob')] } }
          : {}
      )
    );
    const read = (await provider.readCurrentState('alice', 'L', 'AWS::IAM::User', {}, {
      afterOwnWrite: true,
    })) as Record<string, unknown>;
    expect(read['Tags']).toEqual([tag('oob')]);
  });
});
