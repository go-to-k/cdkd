import type { StackRecordsView } from '../deployment/stack-records-scope.js';
import type { ReadCurrentStateContext } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { isRedactedRecordedValue } from './redacted-delete-address.js';
import { sgRemovalRuleKey } from './sg-own-write-rules.js';
import { declaresEgressRules, sgCidrKey, sgProtocolKey } from './sg-rule-identity.js';
import { sgRuleOwnershipIdentity } from './sg-sibling-rules.js';

export const SG_TYPE = 'AWS::EC2::SecurityGroup';
export const SG_EGRESS_TYPE = 'AWS::EC2::SecurityGroupEgress';

export type DefaultEgressFamily = 'ipv4' | 'ipv6';
export const DEFAULT_EGRESS_FAMILIES: readonly DefaultEgressFamily[] = ['ipv4', 'ipv6'];

type EgressRecord = Pick<ResourceState, 'resourceType' | 'properties'> & {
  physicalId?: string | undefined;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Unreadable or redacted rules have no key, so they never match another rule. */
export function egressRuleKey(rule: unknown): string | undefined {
  if (!isPlainRecord(rule) || sgRuleOwnershipIdentity(rule, 'egress') === undefined) {
    return undefined;
  }
  return sgRemovalRuleKey(rule, 'egress');
}

export function defaultEgressRule(family: DefaultEgressFamily): Record<string, unknown> {
  return family === 'ipv4'
    ? { IpProtocol: '-1', CidrIp: '0.0.0.0/0' }
    : { IpProtocol: '-1', CidrIpv6: '::/0' };
}

export function defaultEgressFamilyOf(rule: unknown): DefaultEgressFamily | undefined {
  const key = egressRuleKey(rule);
  if (key === undefined) return undefined;
  return DEFAULT_EGRESS_FAMILIES.find((family) => egressRuleKey(defaultEgressRule(family)) === key);
}

/** AWS's own default rule carries no description; one with a description was written by someone. */
export function isAwsDefaultEgress(rule: unknown, family: DefaultEgressFamily): boolean {
  return (
    isPlainRecord(rule) &&
    (rule['Description'] ?? '') === '' &&
    defaultEgressFamilyOf(rule) === family
  );
}

export function stackEgressRuleHolder(
  records: Iterable<readonly [string, EgressRecord]> | undefined,
  selfLogicalId: string,
  groupId: unknown,
  rule: unknown
): string | undefined {
  if (records === undefined || typeof groupId !== 'string' || groupId === '') return undefined;
  const wanted = egressRuleKey(rule);
  if (wanted === undefined) return undefined;
  for (const [logicalId, record] of records) {
    if (logicalId === selfLogicalId) continue;
    const props = record.properties;
    if (!isPlainRecord(props)) continue;
    if (record.resourceType === SG_EGRESS_TYPE) {
      if (props['GroupId'] === groupId && egressRuleKey(props) === wanted) return logicalId;
    } else if (record.resourceType === SG_TYPE && record.physicalId === groupId) {
      const inline = props['SecurityGroupEgress'];
      if (Array.isArray(inline) && inline.some((entry) => egressRuleKey(entry) === wanted)) {
        return logicalId;
      }
    }
  }
  return undefined;
}

/** Compares recorded text as written, so two rules behind one redacted value still match. */
export function sameRecordedEgressHolder(
  records: Iterable<readonly [string, EgressRecord]> | undefined,
  selfLogicalId: string,
  own: Record<string, unknown> | undefined
): string | undefined {
  const groupId = own?.['GroupId'];
  if (records === undefined || typeof groupId !== 'string' || groupId === '') return undefined;
  const text = (rule: unknown): string | undefined =>
    isPlainRecord(rule)
      ? JSON.stringify(RULE_IDENTITY_KEYS.map((key) => String(rule[key] ?? '')))
      : undefined;
  const wanted = text(own);
  for (const [logicalId, record] of records) {
    if (logicalId === selfLogicalId || !isPlainRecord(record.properties)) continue;
    const inline = record.properties['SecurityGroupEgress'];
    const rules =
      record.resourceType === SG_EGRESS_TYPE && record.properties['GroupId'] === groupId
        ? [record.properties]
        : record.resourceType === SG_TYPE && record.physicalId === groupId && Array.isArray(inline)
          ? inline
          : [];
    if (rules.some((rule) => text(rule) === wanted)) return logicalId;
  }
  return undefined;
}

const RULE_IDENTITY_KEYS = [
  'IpProtocol',
  'FromPort',
  'ToPort',
  'CidrIp',
  'CidrIpv6',
  'DestinationPrefixListId',
  'DestinationSecurityGroupId',
] as const;

/** Includes writes still in flight, whose rule may already be in AWS. */
export function* egressHolderCandidates(
  view: StackRecordsView
): Generator<readonly [string, EgressRecord]> {
  yield* view.live();
  yield* view.survivors();
  for (const write of view.inFlight?.() ?? []) {
    yield [
      write.logicalId,
      { resourceType: write.resourceType, properties: write.properties() ?? {} },
    ];
  }
}

/** A rule no key can be read from, whose protocol does not rule out the allow-all. */
function mayBeUnreadableDefault(rule: Record<string, unknown> | undefined): boolean {
  if (egressRuleKey(rule) !== undefined) return false;
  const protocol = rule?.['IpProtocol'];
  const readable =
    (typeof protocol === 'string' || typeof protocol === 'number') &&
    !isRedactedRecordedValue(protocol);
  return !readable || sgProtocolKey(protocol) === sgProtocolKey('-1');
}

/** Drift keys another stack's records with `injectiveKey`, a JSON array; a logical id is not one. */
const isOwnStackKey = (key: string): boolean => !key.startsWith('[');

function separateEgressRules(
  groupId: string | undefined,
  properties: Record<string, unknown> | undefined,
  records: Iterable<readonly [string, EgressRecord]>
): Array<readonly [string, EgressRecord]> {
  if (groupId === undefined || declaresEgressRules(properties?.['SecurityGroupEgress'])) return [];
  const rules = [...records].filter(
    ([, record]) =>
      record.resourceType === SG_EGRESS_TYPE && record.properties?.['GroupId'] === groupId
  );
  // Creating another stack's rule leaves this group's default in place, so only an own one
  // replaces it; any of them may declare it.
  if (!rules.some(([key]) => isOwnStackKey(key))) return [];
  return rules.some(([, record]) => mayBeUnreadableDefault(record.properties)) ? [] : rules;
}

/** The defaults a group's separate egress rules replace and no known record declares. */
export function defaultEgressReplacedBySeparateRules(
  groupId: string | undefined,
  properties: Record<string, unknown> | undefined,
  records: Iterable<readonly [string, EgressRecord]>
): DefaultEgressFamily[] {
  const rules = separateEgressRules(groupId, properties, records);
  if (rules.length === 0) return [];
  return DEFAULT_EGRESS_FAMILIES.filter(
    (family) => stackEgressRuleHolder(rules, '', groupId, defaultEgressRule(family)) === undefined
  );
}

/**
 * Separate rules leave the group's own list empty, so an empty baseline is compared here. Without
 * them it may predate the default's readback, and a revert would strip the default.
 */
export function separateEgressComparedKeys(
  resourceType: string,
  physicalId: string | undefined,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined
): readonly string[] {
  if (resourceType !== SG_TYPE) return [];
  const siblings = Object.entries(context?.siblings ?? {});
  return separateEgressRules(physicalId, properties, siblings).length > 0
    ? ['SecurityGroupEgress']
    : [];
}

export function withoutReplacedDefaultEgress(
  resourceType: string,
  physicalId: string | undefined,
  baseline: Record<string, unknown>,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined
): Record<string, unknown> {
  const recorded = baseline['SecurityGroupEgress'];
  if (resourceType !== SG_TYPE || !Array.isArray(recorded)) return baseline;
  const replaced = defaultEgressReplacedBySeparateRules(
    physicalId,
    properties,
    Object.entries(context?.siblings ?? {})
  );
  const kept = recorded.filter(
    (rule) => !replaced.some((family) => isAwsDefaultEgress(rule, family))
  );
  return kept.length === recorded.length ? baseline : { ...baseline, SecurityGroupEgress: kept };
}

export function isAllTrafficRange(protocol: unknown, cidr: unknown, any: string): boolean {
  return sgProtocolKey(protocol) === sgProtocolKey('-1') && sgCidrKey(cidr) === sgCidrKey(any);
}
