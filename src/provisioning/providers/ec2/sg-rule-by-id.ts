/**
 * ModifySecurityGroupRules keeps a rule's id, so drift and revert decide sibling ownership by
 * `sgr-` id; a sibling recording no id is matched by identity.
 */
import { type SecurityGroup, type SecurityGroupRule } from '@aws-sdk/client-ec2';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { cfnIngressPortValue, recordedSgRuleId, sgProtocolKey } from '../../sg-rule-identity.js';
import { isMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import {
  type RuleIdRecord,
  recordedRuleIdOf,
  sgRuleOwnershipIdentity,
  sgSiblingDecidedById,
} from '../../sg-sibling-rules.js';
import { redactedSiblingSgRuleIds } from '../../sibling-owned-members/redacted-siblings.js';
import { type CfnSgRule, flattenIpPermissions, sgCidrKey } from './sg-support.js';
import type { EC2Provider } from '../ec2-provider.js';

type SgDirection = 'ingress' | 'egress';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const LIST_KEY: Readonly<Record<SgDirection, 'SecurityGroupIngress' | 'SecurityGroupEgress'>> = {
  ingress: 'SecurityGroupIngress',
  egress: 'SecurityGroupEgress',
};

const DENIED = new Set(['UnauthorizedOperation', 'AccessDenied', 'AccessDeniedException']);

export function sgRulesReadFailure(err: unknown): string {
  const name = (err as { name?: unknown } | null)?.name;
  const summary = describeAwsFailure(err).summary;
  return typeof name === 'string' && DENIED.has(name)
    ? `${summary}; this read needs ec2:DescribeSecurityGroupRules`
    : summary;
}

export function cfnSgRuleOfDescribed(rule: SecurityGroupRule): CfnSgRule {
  const egress = rule.IsEgress === true;
  const out: CfnSgRule = {};
  if (rule.IpProtocol !== undefined) out['IpProtocol'] = rule.IpProtocol;
  if (rule.IpProtocol !== '-1') {
    if (rule.FromPort !== undefined) out['FromPort'] = rule.FromPort;
    if (rule.ToPort !== undefined) out['ToPort'] = rule.ToPort;
  }
  if (rule.CidrIpv4 !== undefined) out['CidrIp'] = rule.CidrIpv4;
  if (rule.CidrIpv6 !== undefined) out['CidrIpv6'] = rule.CidrIpv6;
  const peer = rule.ReferencedGroupInfo;
  if (peer?.GroupId !== undefined) {
    out[egress ? 'DestinationSecurityGroupId' : 'SourceSecurityGroupId'] = peer.GroupId;
    if (!egress && peer.UserId !== undefined) out['SourceSecurityGroupOwnerId'] = peer.UserId;
  }
  if (rule.PrefixListId !== undefined) {
    out[egress ? 'DestinationPrefixListId' : 'SourcePrefixListId'] = rule.PrefixListId;
  }
  if (rule.Description !== undefined) out['Description'] = rule.Description;
  return out;
}

export interface SiblingIdOwnership {
  owned: Record<SgDirection, Set<string>>;
  decided: Set<string>;
}

export async function siblingIdOwnedSgRules(
  provider: EC2Provider,
  groupId: string,
  group: Pick<SecurityGroup, 'GroupName' | 'IpPermissions' | 'IpPermissionsEgress'>,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined
): Promise<SiblingIdOwnership | undefined> {
  if (context?.afterOwnWrite === true) return undefined;
  const records = Object.entries(context?.siblings ?? {});
  const byId = new Map<string, string>();
  for (const [lid, sibling] of records) {
    const props = sibling.properties;
    if (!isPlainRecord(props) || props['GroupId'] !== groupId) continue;
    if (!sgSiblingDecidedById(lid, sibling, records, properties)) continue;
    const id = recordedRuleIdOf(sibling);
    if (id !== undefined) byId.set(id, lid);
  }
  const redacted = redactedSiblingSgRuleIds(groupId, group.GroupName, context?.siblings);
  for (const [lid, { id }] of redacted) byId.set(id, lid);
  if (byId.size === 0) return undefined;
  let rules: SecurityGroupRule[] | undefined;
  let failure = 'more pages than cdkd reads';
  try {
    rules = await provider.listGroupRules(groupId);
  } catch (err) {
    failure = sgRulesReadFailure(err);
  }
  if (rules === undefined) {
    provider.logger.warn(
      safeMsg`readCurrentState: the rules of ${groupId} could not be read with their ids (${failure}), so its standalone rules are matched by protocol, ports and peer`
    );
    return undefined;
  }
  const out: SiblingIdOwnership = {
    owned: { ingress: new Set(), egress: new Set() },
    decided: new Set(),
  };
  // With the description, which may be the redacted part.
  const listedAs = (rule: CfnSgRule, direction: SgDirection): string =>
    JSON.stringify([sgRuleOwnershipIdentity(rule, direction), rule['Description'] ?? '']);
  const identitiesIn = (
    permissions: SecurityGroup['IpPermissions'],
    direction: SgDirection
  ): Set<string> =>
    new Set(
      redacted.size === 0
        ? []
        : flattenIpPermissions(permissions ?? [], direction).map((rule) =>
            listedAs(rule, direction)
          )
    );
  const readWithGroup = {
    ingress: identitiesIn(group.IpPermissions, 'ingress'),
    egress: identitiesIn(group.IpPermissionsEgress, 'egress'),
  };
  for (const rule of rules) {
    const id = rule.SecurityGroupRuleId;
    const lid = id === undefined ? undefined : byId.get(id);
    if (rule.GroupId !== groupId || lid === undefined) continue;
    const direction: SgDirection = rule.IsEgress === true ? 'egress' : 'ingress';
    const sibling = context?.siblings?.[lid];
    if (
      sibling?.resourceType !==
      (direction === 'egress' ? 'AWS::EC2::SecurityGroupEgress' : 'AWS::EC2::SecurityGroupIngress')
    )
      continue;
    const described = cfnSgRuleOfDescribed(rule);
    const identity = sgRuleOwnershipIdentity(described, direction);
    if (identity === undefined) continue;
    out.owned[direction].add(identity);
    // The group was read before its rule list: a rule changed in between is not settled by its id.
    if (!redacted.has(lid) || readWithGroup[direction].has(listedAs(described, direction))) {
      out.decided.add(lid);
    }
  }
  const listedIds = new Set(rules.map((rule) => rule.SecurityGroupRuleId));
  for (const [lid, { id, onThisGroup }] of redacted) {
    if (!onThisGroup && !listedIds.has(id)) out.decided.add(lid);
  }
  const unlisted = [...redacted.keys()].filter((lid) => !out.decided.has(lid));
  if (unlisted.length > 0) {
    provider.logger.warn(
      safeMsg`readCurrentState: ${unlisted.join(', ')} records a redacted value and a rule id ${groupId} does not hold, so a rule of ${groupId} that may be its own is not compared or recorded`
    );
  }
  for (const direction of ['ingress', 'egress'] as const) {
    const inline = properties?.[LIST_KEY[direction]];
    if (!Array.isArray(inline)) continue;
    for (const entry of inline) {
      const identity = sgRuleOwnershipIdentity(entry, direction);
      if (identity !== undefined) out.owned[direction].delete(identity);
    }
  }
  return out;
}

export function sgRevokesHeldBySiblings(
  rules: readonly SecurityGroupRule[],
  groupId: string,
  toRevoke: ReadonlyArray<Record<string, unknown>>,
  direction: SgDirection,
  siblingIds: ReadonlySet<string>
): Map<Record<string, unknown>, string> {
  const heldIdentities = new Map<string, string>();
  for (const rule of rules) {
    const id = rule.SecurityGroupRuleId;
    if (id === undefined || !siblingIds.has(id) || rule.GroupId !== groupId) continue;
    if ((rule.IsEgress === true) !== (direction === 'egress')) continue;
    const identity = sgRuleOwnershipIdentity(cfnSgRuleOfDescribed(rule), direction);
    if (identity !== undefined) heldIdentities.set(identity, id);
  }
  const held = new Map<Record<string, unknown>, string>();
  for (const rule of toRevoke) {
    const identity = sgRuleOwnershipIdentity(rule, direction);
    if (identity === undefined) {
      held.set(rule, 'a rule it would revoke cannot be compared with its standalone rules');
    } else {
      const id = heldIdentities.get(identity);
      if (id !== undefined) held.set(rule, `a rule it would revoke is ${id}, a standalone rule's`);
    }
  }
  return held;
}

const INGRESS_IDENTITY_KEYS = [
  'IpProtocol',
  'FromPort',
  'ToPort',
  'CidrIp',
  'CidrIpv6',
  'SourceSecurityGroupId',
  'SourceSecurityGroupName',
  'SourceSecurityGroupOwnerId',
  'SourcePrefixListId',
] as const;

function describedRuleMatchesRecord(
  rule: SecurityGroupRule,
  properties: Record<string, unknown>
): boolean {
  if (sgProtocolKey(rule.IpProtocol) !== sgProtocolKey(properties['IpProtocol'])) return false;
  if ((rule.FromPort ?? -1) !== cfnIngressPortValue(properties['FromPort'])) return false;
  if ((rule.ToPort ?? -1) !== cfnIngressPortValue(properties['ToPort'])) return false;
  const pairs: Array<[unknown, unknown]> = [
    [sgCidrKey(properties['CidrIp'] ?? undefined), sgCidrKey(rule.CidrIpv4)],
    [sgCidrKey(properties['CidrIpv6'] ?? undefined), sgCidrKey(rule.CidrIpv6)],
    [properties['SourceSecurityGroupId'] ?? undefined, rule.ReferencedGroupInfo?.GroupId],
    [properties['SourcePrefixListId'] ?? undefined, rule.PrefixListId],
  ];
  if (pairs.some(([declared, live]) => declared !== live)) return false;
  const owner = properties['SourceSecurityGroupOwnerId'];
  return owner == null || owner === rule.ReferencedGroupInfo?.UserId;
}

/**
 * A redacted rule has no identity to read by, only its id, unless another record holds it too. A
 * mask the record does not mark cannot be compared, so such a rule stays unread.
 */
function redactedRuleDecidedById(
  self: { properties: Record<string, unknown> },
  recordedId: string,
  records: ReadonlyArray<readonly [string, RuleIdRecord]>,
  marked: boolean
): boolean {
  const redacted = INGRESS_IDENTITY_KEYS.map((key) => self.properties[key]).filter(
    isRedactedRecordedValue
  );
  return (
    redacted.length > 0 &&
    (marked || !redacted.some(isMaskLeaf)) &&
    !records.some(([, record]) => recordedRuleIdOf(record) === recordedId)
  );
}

export async function readSgIngressById(
  provider: EC2Provider,
  groupId: string,
  properties: Record<string, unknown>,
  context: ReadCurrentStateContext | undefined
): Promise<CfnSgRule | 'gone' | 'fallback'> {
  if (context?.afterOwnWrite === true) return 'fallback';
  const recordedId = recordedSgRuleId(context?.attributes);
  if (recordedId === undefined) return 'fallback';
  // Must use the same predicate as the group readback, or the two claim different rules.
  const records = Object.entries(context?.siblings ?? {});
  const groupRecord = records.find(
    ([, r]) => r.resourceType === 'AWS::EC2::SecurityGroup' && r.physicalId === groupId
  )?.[1];
  const self = {
    resourceType: 'AWS::EC2::SecurityGroupIngress',
    properties: { ...properties, GroupId: groupId },
    attributes: context?.attributes,
  };
  if (
    !sgSiblingDecidedById(undefined, self, records, groupRecord?.properties) &&
    !redactedRuleDecidedById(
      self,
      recordedId,
      records,
      context?.provenance?.noEchoLeaves !== undefined
    )
  ) {
    return 'fallback';
  }
  // A failed listing throws: matching by identity could read a stranger's rule as this record's.
  const rules = await provider.listGroupRules(groupId);
  if (rules === undefined) return 'fallback';
  const rule = rules.find((r) => r.SecurityGroupRuleId === recordedId);
  if (rule === undefined) return 'fallback';
  if (rule.GroupId !== groupId || rule.IsEgress === true) return 'gone';
  const live = cfnSgRuleOfDescribed(rule);
  if (properties['SourceSecurityGroupOwnerId'] == null) delete live['SourceSecurityGroupOwnerId'];
  if (describedRuleMatchesRecord(rule, properties)) {
    for (const key of INGRESS_IDENTITY_KEYS) {
      if (properties[key] != null) live[key] = properties[key];
    }
    return live;
  }
  // Echo equal values in the record's spelling: the drift comparison is type-strict.
  if (sgProtocolKey(rule.IpProtocol) === sgProtocolKey(properties['IpProtocol'])) {
    if (properties['IpProtocol'] != null) live['IpProtocol'] = properties['IpProtocol'];
  }
  for (const key of ['FromPort', 'ToPort'] as const) {
    const declared = properties[key];
    if (declared != null && cfnIngressPortValue(declared) === cfnIngressPortValue(live[key])) {
      live[key] = declared;
    }
  }
  return live;
}
