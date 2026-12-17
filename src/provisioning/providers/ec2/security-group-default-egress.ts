/**
 * go-to-k/cdkd#8533: AWS's default egress rules of a VPC security group, and
 * their removal when the template declares `SecurityGroupEgress`.
 *
 * AWS gives a new group an all-traffic egress rule to `0.0.0.0/0` and, in a
 * VPC with an IPv6 CIDR block, a second one to `::/0`. A group still holding
 * the IPv4 rule also gains the `::/0` one when its VPC is given an IPv6 block
 * later; a group whose IPv4 rule was revoked does not (measured us-east-1).
 * CloudFormation removes both when the template declares egress, at create
 * and on the update that first declares it, and leaves both on a group that
 * declares none (measured). A `RevokeSecurityGroupEgress` naming both fails
 * whole (`InvalidPermission.NotFound`) in a VPC without an IPv6 block, so each
 * rule is revoked by its own call.
 */
import { RevokeSecurityGroupEgressCommand, type SecurityGroup } from '@aws-sdk/client-ec2';
import { recordOwnWriteRemoval } from '../../own-write-removals.js';
import { sgRemovalRuleKey } from '../../sg-own-write-rules.js';
import { sgCidrKey, sgProtocolKey } from '../../sg-rule-identity.js';
import { isDefaultEgressRule } from './sg-support.js';
import type { EC2Provider } from '../ec2-provider.js';

/** Which of AWS's default egress rules. */
export type DefaultEgress = 'ipv4' | 'ipv6';

/** Each default rule in CFn shape (the own-write removal key) and as the wire permission. */
const DEFAULT_EGRESS: Readonly<
  Record<
    DefaultEgress,
    {
      rule: Record<string, unknown>;
      permission: {
        IpProtocol: string;
        IpRanges?: [{ CidrIp: string }];
        Ipv6Ranges?: [{ CidrIpv6: string }];
      };
    }
  >
> = {
  ipv4: {
    rule: { IpProtocol: '-1', CidrIp: '0.0.0.0/0' },
    permission: { IpProtocol: '-1', IpRanges: [{ CidrIp: '0.0.0.0/0' }] },
  },
  ipv6: {
    rule: { IpProtocol: '-1', CidrIpv6: '::/0' },
    permission: { IpProtocol: '-1', Ipv6Ranges: [{ CidrIpv6: '::/0' }] },
  },
};

const ALL_PROTOCOLS = sgProtocolKey('-1');
const ANY_IPV6 = sgCidrKey('::/0');

/**
 * Whether a declared egress rule is the all-traffic rule to `::/0`, whatever
 * its description: AWS refuses to authorize it beside the IPv6 default
 * (`InvalidPermission.Duplicate`), so that default goes first.
 */
export function isAllTrafficIpv6EgressRule(rule: Record<string, unknown>): boolean {
  return (
    rule['CidrIpv6'] !== undefined &&
    sgProtocolKey(rule['IpProtocol']) === ALL_PROTOCOLS &&
    sgCidrKey(rule['CidrIpv6']) === ANY_IPV6
  );
}

/**
 * Whether a declared egress list keeps AWS's IPv4 default as it is: exactly
 * that rule, with no description, so revoking and re-authorizing it would
 * change nothing.
 */
export function keepsIpv4DefaultEgress(rules: ReadonlyArray<Record<string, unknown>>): boolean {
  return rules.length === 1 && isDefaultEgressRule(rules[0]!);
}

/**
 * Whether a described group still holds AWS's `::/0` all-traffic egress rule:
 * `undefined` when the answer carries no egress list (a failed or empty
 * describe), which the caller treats as "may".
 */
export function holdsIpv6DefaultEgress(
  group: SecurityGroup | undefined | null
): boolean | undefined {
  const egress = group?.IpPermissionsEgress;
  if (!Array.isArray(egress)) return undefined;
  return egress.some(
    (permission) =>
      sgProtocolKey(permission.IpProtocol) === ALL_PROTOCOLS &&
      (permission.Ipv6Ranges ?? []).some((range) => sgCidrKey(range.CidrIpv6) === ANY_IPV6)
  );
}

/**
 * Revoke one of AWS's default egress rules from a group, tolerating its
 * absence, and note the removal (go-to-k/cdkd#6609) so the capture right
 * after never records it as the group's baseline.
 */
export async function revokeDefaultEgress(
  this: EC2Provider,
  groupId: string,
  which: DefaultEgress
): Promise<void> {
  try {
    await this.ec2Client.send(
      new RevokeSecurityGroupEgressCommand({
        GroupId: groupId,
        IpPermissions: [DEFAULT_EGRESS[which].permission],
      })
    );
  } catch (error) {
    if (!this.isNotFoundError(error)) throw error;
  }
  const key = sgRemovalRuleKey(DEFAULT_EGRESS[which].rule, 'egress');
  if (key !== undefined) {
    recordOwnWriteRemoval('AWS::EC2::SecurityGroup', groupId, 'SecurityGroupEgress', key);
  }
}

/**
 * The update that first declares `SecurityGroupEgress` on a group: revoke the
 * default rules the declared list replaces, before the rule diff authorizes
 * it, as CloudFormation does (measured). The IPv4 default stays when the list
 * is exactly that rule; the IPv6 one always goes, as the list never keeps it
 * (a declared `::/0` rule is authorized again by the diff).
 */
export async function revokeDefaultEgressFirstDeclared(
  this: EC2Provider,
  groupId: string,
  declared: ReadonlyArray<Record<string, unknown>>
): Promise<void> {
  if (!keepsIpv4DefaultEgress(declared)) await this.revokeDefaultEgress(groupId, 'ipv4');
  await this.revokeDefaultEgress(groupId, 'ipv6');
}

/** The {@link EC2Provider} methods this module defines. */
export const securityGroupDefaultEgressMethods = {
  revokeDefaultEgress,
  revokeDefaultEgressFirstDeclared,
};
