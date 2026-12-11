import { describe, it, expect, vi } from 'vite-plus/test';
import { DescribeNetworkAclsCommand } from '@aws-sdk/client-ec2';
import { readEc2ResourceAbsence } from '../../../src/provisioning/providers/ec2/orphan-absence.js';

// go-to-k/cdkd#8016: an older cdkd packed the template's spelling of `Egress`
// (`True`) into the NetworkAclEntry id; the orphan absence read reads it as
// CloudFormation reads the boolean instead of calling the id unreadable.
describe('NetworkAclEntry orphan absence over a "True" egress segment (go-to-k/cdkd#8016)', () => {
  const client = (entries: Array<{ RuleNumber: number; Egress: boolean }>) => ({
    send: vi.fn(async (cmd: unknown) =>
      cmd instanceof DescribeNetworkAclsCommand
        ? { NetworkAcls: [{ NetworkAclId: 'acl-0123456789abcdef0', Entries: entries }] }
        : {}
    ),
    config: { region: () => Promise.resolve('us-east-1') },
  });

  it('reads the egress entry as present', async () => {
    const c = client([{ RuleNumber: 100, Egress: true }]);
    await expect(
      readEc2ResourceAbsence(c as never, 'acl-0123456789abcdef0|100|True', 'AWS::EC2::NetworkAclEntry', 'us-east-1')
    ).resolves.toBe(false);
  });

  it('reads it as absent when only the INGRESS entry of that number exists', async () => {
    const c = client([{ RuleNumber: 100, Egress: false }]);
    await expect(
      readEc2ResourceAbsence(c as never, 'acl-0123456789abcdef0|100|TRUE', 'AWS::EC2::NetworkAclEntry', 'us-east-1')
    ).resolves.toBe(true);
  });

  it('still calls a segment that is no boolean unreadable', async () => {
    const c = client([{ RuleNumber: 100, Egress: true }]);
    await expect(
      readEc2ResourceAbsence(c as never, 'acl-0123456789abcdef0|100|yes', 'AWS::EC2::NetworkAclEntry', 'us-east-1')
    ).resolves.toBeUndefined();
  });
});
