/**
 * Identity omits Description and peer owner id (AWS adds the id on readback); an uncomparable
 * sibling rule owns nothing, so it stays reported.
 */
import type { ReadCurrentStateContext } from '../types/resource.js';
import { isRedactedRecordedValue } from './redacted-delete-address.js';
import { scalarText } from './comparable-scalars.js';
import {
  SG_RULE_ID_PATTERN,
  cfnIngressPortValue,
  declaresEgressRules,
  recordedSgRuleId,
  sgCidrKey,
  sgProtocolKey,
} from './sg-rule-identity.js';
import {
  previousMaySurvive,
  type TemplatePolicies,
  type WriterRecord,
} from './iam-sibling-managed-policies.js';

export type SgDirection = 'ingress' | 'egress';
type CfnSgRule = Record<string, unknown>;

export const SG_RULE_TYPE: Readonly<Record<SgDirection, string>> = {
  ingress: 'AWS::EC2::SecurityGroupIngress',
  egress: 'AWS::EC2::SecurityGroupEgress',
};

export const SG_LIST_KEY: Readonly<
  Record<SgDirection, 'SecurityGroupIngress' | 'SecurityGroupEgress'>
> = {
  ingress: 'SecurityGroupIngress',
  egress: 'SecurityGroupEgress',
};

export const SG_PEER_KEYS: Readonly<Record<SgDirection, readonly string[]>> = {
  ingress: [
    'CidrIp',
    'CidrIpv6',
    'SourceSecurityGroupId',
    'SourceSecurityGroupName',
    'SourcePrefixListId',
  ],
  egress: ['CidrIp', 'CidrIpv6', 'DestinationSecurityGroupId', 'DestinationPrefixListId'],
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sgRuleOwnershipIdentity(rule: unknown, direction: SgDirection): string | undefined {
  if (!isPlainRecord(rule)) return undefined;
  const keys = ['IpProtocol', 'FromPort', 'ToPort', ...SG_PEER_KEYS[direction]];
  if (keys.some((key) => isRedactedRecordedValue(rule[key]))) return undefined;
  const protocol = sgProtocolKey(rule['IpProtocol']);
  // AWS drops the ports of an all-traffic rule.
  const port = (value: unknown): number => (protocol === '-1' ? -1 : cfnIngressPortValue(value));
  const from = port(rule['FromPort']);
  const to = port(rule['ToPort']);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return undefined;
  return JSON.stringify([
    protocol,
    from,
    to,
    ...SG_PEER_KEYS[direction].map((key) =>
      key.startsWith('Cidr') ? sgCidrKey(rule[key] ?? null) : scalarText(rule[key] ?? null)
    ),
  ]);
}

export function siblingOwnedSgRuleIdentities(
  groupId: string | undefined,
  direction: SgDirection,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined,
  skip?: (logicalId: string, sibling: RuleIdRecord) => boolean
): Set<string> {
  const owned = new Set<string>();
  if (typeof groupId !== 'string' || groupId === '') return owned;
  for (const [lid, sibling] of Object.entries(context?.siblings ?? {})) {
    if (sibling.resourceType !== SG_RULE_TYPE[direction]) continue;
    if (skip?.(lid, sibling) === true) continue;
    const props = sibling.properties;
    if (!isPlainRecord(props) || props['GroupId'] !== groupId) continue;
    const identity = sgRuleOwnershipIdentity(props, direction);
    if (identity !== undefined) owned.add(identity);
  }
  if (owned.size === 0) return owned;
  const inline = properties?.[SG_LIST_KEY[direction]];
  if (Array.isArray(inline)) {
    for (const entry of inline) {
      const identity = sgRuleOwnershipIdentity(entry, direction);
      if (identity !== undefined) owned.delete(identity);
    }
  }
  return owned;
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

/**
 * Both the group side and the record's own readback must use this one predicate so they never
 * claim different rules.
 */
export function sgSiblingDecidedById(
  selfLogicalId: string | undefined,
  self: RuleIdRecord,
  records: Iterable<readonly [string, RuleIdRecord]>,
  groupProperties: Record<string, unknown> | undefined
): boolean {
  if (!isPlainRecord(self)) return false;
  const direction: SgDirection | undefined =
    self.resourceType === SG_RULE_TYPE.ingress
      ? 'ingress'
      : self.resourceType === SG_RULE_TYPE.egress
        ? 'egress'
        : undefined;
  const props = self.properties;
  const id = recordedRuleIdOf(self);
  if (direction === undefined || !isPlainRecord(props) || id === undefined) return false;
  const groupId = props['GroupId'];
  if (typeof groupId !== 'string' || groupId === '') return false;
  if (INGRESS_IDENTITY_KEYS.some((key) => isRedactedRecordedValue(props[key]))) return false;
  if (props['SourceSecurityGroupName'] != null && props['SourceSecurityGroupId'] == null) {
    return false;
  }
  const identity = sgRuleOwnershipIdentity(props, direction);
  if (identity === undefined) return false;
  for (const [lid, other] of records) {
    if (lid === selfLogicalId || !isPlainRecord(other)) continue;
    if (other.resourceType !== SG_RULE_TYPE[direction]) continue;
    const otherProps = other.properties;
    if (!isPlainRecord(otherProps) || otherProps['GroupId'] !== groupId) continue;
    if (recordedRuleIdOf(other) === id) return false;
    if (sgRuleOwnershipIdentity(otherProps, direction) === identity) return false;
  }
  const inline = groupProperties?.[SG_LIST_KEY[direction]];
  if (
    Array.isArray(inline) &&
    inline.some((e) => sgRuleOwnershipIdentity(e, direction) === identity)
  ) {
    return false;
  }
  return true;
}

export function skipSiblingsDecidedById(
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined
): ((logicalId: string, sibling: RuleIdRecord) => boolean) | undefined {
  if (context?.ccApiRead === true) return undefined;
  const records = Object.entries(context?.siblings ?? {});
  return (lid, sibling) => sgSiblingDecidedById(lid, sibling, records, properties);
}

export interface RuleIdRecord {
  resourceType: string;
  physicalId?: string | undefined;
  properties?: Record<string, unknown> | undefined;
  attributes?: Readonly<Record<string, unknown>> | undefined;
}

export function recordedRuleIdOf(record: RuleIdRecord): string | undefined {
  return (
    recordedSgRuleId(record.attributes) ??
    (typeof record.physicalId === 'string' && SG_RULE_ID_PATTERN.test(record.physicalId)
      ? record.physicalId
      : undefined)
  );
}

/** ModifySecurityGroupRules keeps the `sgr-` id while changing protocol, ports or peer. */
export function siblingRecordedSgRuleIds(
  groupId: string | undefined,
  records: Iterable<readonly [string, RuleIdRecord]> | undefined,
  direction?: SgDirection
): Map<string, string | undefined> {
  const ids = new Map<string, string | undefined>();
  if (typeof groupId !== 'string' || groupId === '' || records === undefined) return ids;
  for (const [, record] of records) {
    if (!isPlainRecord(record)) continue;
    const recordDirection: SgDirection | undefined =
      record.resourceType === SG_RULE_TYPE.ingress
        ? 'ingress'
        : record.resourceType === SG_RULE_TYPE.egress
          ? 'egress'
          : undefined;
    if (recordDirection === undefined) continue;
    if (direction !== undefined && recordDirection !== direction) continue;
    const props = record.properties;
    if (!isPlainRecord(props) || props['GroupId'] !== groupId) continue;
    const id = recordedRuleIdOf(record);
    if (id !== undefined) ids.set(id, sgRuleOwnershipIdentity(props, recordDirection));
  }
  return ids;
}

export function withoutSiblingOwnedSgRules(
  rules: readonly CfnSgRule[],
  owned: ReadonlySet<string>,
  direction: SgDirection
): CfnSgRule[] {
  if (owned.size === 0) return [...rules];
  return rules.filter((rule) => {
    const identity = sgRuleOwnershipIdentity(rule, direction);
    return identity === undefined || !owned.has(identity);
  });
}

export function stripSiblingOwnedSgRules(
  resourceType: string,
  physicalId: string | undefined,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined
): { baseline: Record<string, unknown>; aws: Record<string, unknown> } {
  if (resourceType !== 'AWS::EC2::SecurityGroup') return { baseline, aws };
  let out = { baseline, aws };
  for (const direction of ['ingress', 'egress'] as const) {
    const owned = siblingOwnedSgRuleIdentities(physicalId, direction, properties, context);
    if (owned.size === 0) continue;
    const liveOwned = siblingOwnedSgRuleIdentities(
      physicalId,
      direction,
      properties,
      context,
      skipSiblingsDecidedById(properties, context)
    );
    const key = SG_LIST_KEY[direction];
    const strip = (bag: Record<string, unknown>, drop: ReadonlySet<string>) => {
      const list = bag[key];
      if (!Array.isArray(list) || drop.size === 0) return bag;
      const kept = withoutSiblingOwnedSgRules(list as CfnSgRule[], drop, direction);
      return kept.length === list.length ? bag : { ...bag, [key]: kept };
    };
    out = { baseline: strip(out.baseline, owned), aws: strip(out.aws, liveOwned) };
  }
  return out;
}

function readableGroupIdOf(props: unknown): string | undefined {
  const group = isPlainRecord(props) ? props['GroupId'] : undefined;
  return typeof group === 'string' && group !== '' && !isRedactedRecordedValue(group)
    ? group
    : undefined;
}

function ruleWriteOf(record: WriterRecord): [string, SgDirection, string] | undefined {
  const direction: SgDirection | undefined =
    record.resourceType === SG_RULE_TYPE.ingress
      ? 'ingress'
      : record.resourceType === SG_RULE_TYPE.egress
        ? 'egress'
        : undefined;
  const props = record.properties;
  if (direction === undefined || !isPlainRecord(props)) return undefined;
  const group = readableGroupIdOf(props);
  if (group === undefined) return undefined;
  const identity = sgRuleOwnershipIdentity(props, direction);
  return identity === undefined ? undefined : [group, direction, identity];
}

export type StoppedSiblingSgRules = Record<SgDirection, Set<string>>;

/**
 * Rules a sibling stopped writing must leave the group baseline, or `drift --revert` re-authorizes
 * them. One whose old resource may survive stopped nothing.
 */
export function sgRulesSiblingsStoppedWriting(
  previous: Readonly<Record<string, WriterRecord>>,
  next: Readonly<Record<string, WriterRecord>>,
  oldMaySurvive: (logicalId: string) => boolean = () => false,
  templatePolicies?: TemplatePolicies
): Map<string, StoppedSiblingSgRules> {
  const key = (w: [string, SgDirection, string]): string => JSON.stringify(w);
  const stillWritten = new Set<string>();
  // A rule with no readable identity may still be the stopped one, on the group it names or, when
  // it names none readably, on any.
  const unreadable = new Set<string>();
  const unreadableOn = (direction: SgDirection, group: string | undefined): string =>
    JSON.stringify([direction, group ?? null]);
  for (const record of Object.values(next)) {
    const w = ruleWriteOf(record);
    if (w !== undefined) stillWritten.add(key(w));
    else if (
      record.resourceType === SG_RULE_TYPE.ingress ||
      record.resourceType === SG_RULE_TYPE.egress
    )
      unreadable.add(
        unreadableOn(
          record.resourceType === SG_RULE_TYPE.ingress ? 'ingress' : 'egress',
          readableGroupIdOf(record.properties)
        )
      );
  }
  const stoppedByGroup = new Map<string, StoppedSiblingSgRules>();
  for (const [logicalId, record] of Object.entries(previous)) {
    const w = ruleWriteOf(record);
    if (w === undefined || stillWritten.has(key(w))) continue;
    if (previousMaySurvive(logicalId, record, next, oldMaySurvive, templatePolicies)) continue;
    const [group, direction, identity] = w;
    if ([group, undefined].some((g) => unreadable.has(unreadableOn(direction, g)))) continue;
    let entry = stoppedByGroup.get(group);
    if (entry === undefined) {
      stoppedByGroup.set(group, (entry = { ingress: new Set(), egress: new Set() }));
    }
    entry[direction].add(identity);
  }
  const result = new Map<string, StoppedSiblingSgRules>();
  if (stoppedByGroup.size === 0) return result;
  for (const [logicalId, record] of Object.entries(next)) {
    if (record.resourceType !== 'AWS::EC2::SecurityGroup') continue;
    const stopped =
      typeof record.physicalId === 'string' ? stoppedByGroup.get(record.physicalId) : undefined;
    if (stopped !== undefined) result.set(logicalId, stopped);
  }
  return result;
}

export function withoutStoppedSiblingSgRules(
  bag: Record<string, unknown>,
  stopped: StoppedSiblingSgRules,
  properties: Record<string, unknown> | undefined
): Record<string, unknown> {
  let out = bag;
  for (const direction of ['ingress', 'egress'] as const) {
    const drop = new Set(stopped[direction]);
    const inline = properties?.[SG_LIST_KEY[direction]];
    if (Array.isArray(inline)) {
      for (const entry of inline) {
        const identity = sgRuleOwnershipIdentity(entry, direction);
        if (identity !== undefined) drop.delete(identity);
      }
    }
    if (drop.size === 0) continue;
    const listKey = SG_LIST_KEY[direction];
    const list = out[listKey];
    if (!Array.isArray(list)) continue;
    const kept = withoutSiblingOwnedSgRules(list as CfnSgRule[], drop, direction);
    if (kept.length !== list.length) out = { ...out, [listKey]: kept };
  }
  return out;
}

export function withoutLostUndeclaredSgRules(
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (resourceType !== 'AWS::EC2::SecurityGroup') return baseline;
  let out = baseline;
  for (const direction of ['ingress', 'egress'] as const) {
    const key = SG_LIST_KEY[direction];
    const list = out[key];
    if (!Array.isArray(list)) continue;
    const keep = new Set<string>();
    let unidentified = false;
    for (const source of [properties?.[key], aws[key]]) {
      if (!Array.isArray(source)) continue;
      for (const entry of source) {
        const identity = sgRuleOwnershipIdentity(entry, direction);
        if (identity === undefined) unidentified = true;
        else keep.add(identity);
      }
    }
    if (unidentified) continue;
    if (direction === 'egress' && !declaresEgressRules(properties?.[key])) {
      for (const cidr of ['0.0.0.0/0', '::/0']) {
        const identity = sgRuleOwnershipIdentity(
          {
            IpProtocol: '-1',
            FromPort: -1,
            ToPort: -1,
            [cidr === '::/0' ? 'CidrIpv6' : 'CidrIp']: cidr,
          },
          direction
        );
        if (identity !== undefined) keep.add(identity);
      }
    }
    const kept = (list as CfnSgRule[]).filter((rule) => {
      const identity = sgRuleOwnershipIdentity(rule, direction);
      return identity === undefined || keep.has(identity);
    });
    if (kept.length !== list.length) out = { ...out, [key]: kept };
  }
  return out;
}
