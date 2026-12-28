/**
 * Keep this a leaf with no SDK client import: `cdkd drift` reads rule identity without loading the
 * EC2 provider.
 */
import { canonicalizeIpProtocolValue } from '../utils/ip-protocol.js';
import { canonicalizeIpv4Cidr } from '../utils/ipv4-cidr.js';
import { canonicalizeIpv6Cidr } from '../utils/ipv6-cidr.js';
import { scalarText } from './comparable-scalars.js';

/**
 * AWS reports the protocol as a string; keying must normalize old numeric records, and non-scalars
 * must not collapse to '[object Object]'.
 */
export function sgProtocolKey(value: unknown): unknown {
  // AWS reports protocol numbers 1/6/17/58 as icmp/tcp/udp/icmpv6 and lower-cases names.
  return canonicalizeIpProtocolValue(value ?? '-1');
}

/**
 * EC2 clears host bits and canonicalizes IPv6; a spelling EC2 rejects as malformed must stay as
 * written.
 */
export function sgCidrKey(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const ipv4 = /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}\/(0|[1-9]\d?)$/.test(value)
    ? canonicalizeIpv4Cidr(value)
    : undefined;
  if (ipv4 !== undefined) return ipv4;
  const slash = value.lastIndexOf('/');
  if (value.includes(':') && /^(0|[1-9]\d{0,2})$/.test(value.slice(slash + 1))) {
    return canonicalizeIpv6Cidr(value) ?? value;
  }
  return value;
}

/**
 * Not bare Number(): it maps blank and [] to 0 and true to 1, which would match another rule.
 * Absent or blank means -1 (all ports).
 */
export function cfnIngressPortValue(value: unknown): number {
  if (value === undefined || value === null) return -1;
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return -1;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

/**
 * Keep anchored: a composite `sgr-…|tcp|443|443` import id would reach AWS as malformed and abort
 * the whole import.
 */
export const SG_RULE_ID_PATTERN = /^sgr-[0-9a-f]+$/;

export function recordedSgRuleId(
  attributes: Readonly<Record<string, unknown>> | undefined
): string | undefined {
  const recorded = attributes?.['Id'];
  return typeof recorded === 'string' && SG_RULE_ID_PATTERN.test(recorded) ? recorded : undefined;
}

export const INGRESS_SOURCE_KEYS = [
  'CidrIp',
  'CidrIpv6',
  'SourcePrefixListId',
  'SourceSecurityGroupId',
] as const;

/** SourceSecurityGroupName yields no key: it names a group another rule may name by id. */
export function ingressRuleSourceKey(
  properties: Readonly<Record<string, unknown>> | undefined
): string | undefined {
  if (properties === undefined || properties['SourceSecurityGroupName'] !== undefined) {
    return undefined;
  }
  const present = INGRESS_SOURCE_KEYS.filter((key) => properties[key] !== undefined);
  if (present.length !== 1) return undefined;
  const key = present[0]!;
  const value = scalarText(properties[key]);
  if (typeof value !== 'string' || value === '') return undefined;
  const keyed = key === 'CidrIp' || key === 'CidrIpv6' ? sgCidrKey(value) : value;
  return typeof keyed === 'string' ? `${key}=${keyed}` : undefined;
}

/**
 * CloudFormation treats `SecurityGroupEgress: []` like omitted (default allow-all egress stays),
 * so never test with Array.isArray.
 */
export function declaresEgressRules(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length > 0;
}
