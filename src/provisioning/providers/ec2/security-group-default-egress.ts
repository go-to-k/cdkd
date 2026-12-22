/**
 * CFn removes default egress only for a non-empty SecurityGroupEgress. Revoke each separately: one
 * call for both fails without a VPC IPv6 block.
 */
import { RevokeSecurityGroupEgressCommand, type SecurityGroup } from '@aws-sdk/client-ec2';
import { recordOwnWriteRemoval } from '../../own-write-removals.js';
import { sgRemovalRuleKey } from '../../sg-own-write-rules.js';
import { declaresEgressRules, sgCidrKey, sgProtocolKey } from '../../sg-rule-identity.js';
import { isDefaultEgressRule } from './sg-support.js';
import type { EC2Provider } from '../ec2-provider.js';

export type DefaultEgress = 'ipv4' | 'ipv6';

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
const ANY_IPV4 = sgCidrKey('0.0.0.0/0');
const ANY_IPV6 = sgCidrKey('::/0');

/** AWS rejects authorizing this beside the `::/0` default (Duplicate), so revoke the default first. */
export function isAllTrafficIpv6EgressRule(rule: Record<string, unknown>): boolean {
  return (
    rule['CidrIpv6'] !== undefined &&
    sgProtocolKey(rule['IpProtocol']) === ALL_PROTOCOLS &&
    sgCidrKey(rule['CidrIpv6']) === ANY_IPV6
  );
}

export function keepsIpv4DefaultEgress(rules: ReadonlyArray<Record<string, unknown>>): boolean {
  return rules.length === 1 && isDefaultEgressRule(rules[0]!);
}

function isAllTraffic(rule: unknown, family: DefaultEgress): boolean {
  if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) return false;
  const r = rule as Record<string, unknown>;
  if (family === 'ipv6') return isAllTrafficIpv6EgressRule(r);
  return sgProtocolKey(r['IpProtocol']) === ALL_PROTOCOLS && sgCidrKey(r['CidrIp']) === ANY_IPV4;
}

function isIpv6DefaultShaped(rule: unknown): boolean {
  return (
    isAllTraffic(rule, 'ipv6') && ((rule as Record<string, unknown>)['Description'] ?? '') === ''
  );
}

/**
 * AWS puts `::/0` beside an all-traffic IPv4 rule by itself. A template naming an IPv6 range or a
 * prefix list may limit IPv6 egress, so there the rule stays reported.
 */
function leavesIpv6EgressToAws(declared: unknown): boolean {
  if (declared === undefined || declared === null) return true;
  if (!Array.isArray(declared)) return false;
  if (declared.length === 0) return true;
  return (
    declared.some((rule) => isAllTraffic(rule, 'ipv4')) &&
    !declared.some(
      (rule) =>
        rule !== null &&
        typeof rule === 'object' &&
        ['CidrIpv6', 'DestinationPrefixListId'].some(
          (key) => (rule as Record<string, unknown>)[key] !== undefined
        )
    )
  );
}

export function baselineHoldsLegacyIpv6DefaultEgress(
  properties: Record<string, unknown> | undefined,
  baseline: Record<string, unknown> | undefined
): boolean {
  const declared = properties?.['SecurityGroupEgress'];
  const recorded = baseline?.['SecurityGroupEgress'];
  return (
    declaresEgressRules(declared) &&
    !leavesIpv6EgressToAws(declared) &&
    !declared.some((rule) => isAllTraffic(rule, 'ipv6')) &&
    Array.isArray(recorded) &&
    recorded.some(isIpv6DefaultShaped)
  );
}

export function withoutLegacyIpv6DefaultEgress(
  baseline: Record<string, unknown>,
  properties: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!baselineHoldsLegacyIpv6DefaultEgress(properties, baseline)) return baseline;
  const recorded = baseline['SecurityGroupEgress'] as unknown[];
  return { ...baseline, SecurityGroupEgress: recorded.filter((r) => !isIpv6DefaultShaped(r)) };
}

/**
 * AWS adds `::/0` to a group allowing all IPv4 traffic when its VPC gains an IPv6 block. Added to
 * the baseline, not dropped from the live side, so that a revert keeps the rule.
 */
export function withAwsAddedIpv6Egress(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> | undefined
): Record<string, unknown> {
  const recorded = baseline['SecurityGroupEgress'];
  const live = aws['SecurityGroupEgress'];
  if (!Array.isArray(recorded) || !Array.isArray(live)) return baseline;
  if (
    !leavesIpv6EgressToAws(properties?.['SecurityGroupEgress']) ||
    !recorded.some((rule) => isAllTraffic(rule, 'ipv4')) ||
    recorded.some((rule) => isAllTraffic(rule, 'ipv6'))
  ) {
    return baseline;
  }
  const added: unknown = live.find(isIpv6DefaultShaped);
  return added === undefined
    ? baseline
    : { ...baseline, SecurityGroupEgress: [...(recorded as unknown[]), added] };
}

/** `undefined` means no egress list was returned; treat it as "may still hold it". */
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

export async function revokeDefaultEgressFirstDeclared(
  this: EC2Provider,
  groupId: string
): Promise<void> {
  await this.revokeDefaultEgress(groupId, 'ipv4');
  await this.revokeDefaultEgress(groupId, 'ipv6');
}

export const securityGroupDefaultEgressMethods = {
  revokeDefaultEgress,
  revokeDefaultEgressFirstDeclared,
};
