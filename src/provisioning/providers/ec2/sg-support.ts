import { type IpPermission, type SecurityGroupRule } from '@aws-sdk/client-ec2';
import { configStringRefusal, requireConfigString } from '../../config-shape.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markRefusedBeforeApplying } from '../../../deployment/prior-attempt-scope.js';
import { canonicalizeIpProtocolValue } from '../../../utils/ip-protocol.js';
import type { ResourceState } from '../../../types/state.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { markNonRetryable, THROTTLING_ERROR_NAMES } from '../../../deployment/retryable-errors.js';
import { scalarText } from '../../comparable-scalars.js';
import {
  SG_RULE_ID_PATTERN,
  cfnIngressPortValue,
  recordedSgRuleId,
  sgCidrKey,
  sgProtocolKey,
} from '../../sg-rule-identity.js';
export { sgCidrKey } from '../../sg-rule-identity.js';

export { SG_RULE_ID_PATTERN, cfnIngressPortValue, recordedSgRuleId, sgProtocolKey };

const SG_INGRESS_IP_PROTOCOL_DEFAULT = '-1';

const SG_INGRESS_IP_PROTOCOL_PATH = 'AWS::EC2::SecurityGroupIngress IpProtocol';

// cfn-verdict: ec2-sg-ingress-ip-protocol (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * Refused on every path, rollback replay included: the only default is -1 (all traffic). A NUMBER
 * is accepted (unquoted YAML -1).
 */
export function refuseIngressWithoutProtocol(
  properties: Record<string, unknown>,
  logicalId: string,
  resourceType: string,
  physicalId?: string
): void {
  const absent = properties['IpProtocol'] === undefined;
  if (
    !absent &&
    configStringRefusal(properties, 'IpProtocol', SG_INGRESS_IP_PROTOCOL_DEFAULT, resourceType, {
      coerceNumber: true,
    }) === undefined
  ) {
    return;
  }
  // cfn-verdict: ec2-sg-ingress-ip-protocol (dated in scripts/cfn-verdicts.ts, #8006)
  throw markNonRetryable(
    markRefusedBeforeApplying(
      new ProvisioningError(
        `SecurityGroupIngress ${logicalId} ` +
          (absent
            ? 'declares no IpProtocol'
            : 'declares an IpProtocol that is not a protocol name or number') +
          `, and cdkd does not send the default -1 (all protocols on every port), which ` +
          `would open the security group to all traffic from the rule's source. Nothing ` +
          `was authorized or revoked. AWS::EC2::SecurityGroupIngress requires IpProtocol ` +
          `(CloudFormation refuses a template without it): declare it in the template and ` +
          `re-deploy. A rollback restoring a cdkd record without one (written by ` +
          `'cdkd import' or an earlier cdkd) refuses the same way.`,
        resourceType,
        logicalId,
        physicalId
      )
    )
  );
}

function unusableIpProtocol(rule: Record<string, unknown>): boolean {
  return (
    rule['IpProtocol'] === undefined ||
    configStringRefusal(rule, 'IpProtocol', SG_INGRESS_IP_PROTOCOL_DEFAULT, 'rule', {
      coerceNumber: true,
    }) !== undefined
  );
}

// cfn-verdict: ec2-sg-inline-ip-protocol (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * Check only rules this write sends (same key and description as previous sends nothing); never
 * check revokes or deletes, which open nothing.
 */
export function refuseInlineRulesWithoutProtocol(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown> | undefined,
  keyOf: (rule: Record<string, unknown>, direction: 'ingress' | 'egress') => string,
  logicalId: string,
  resourceType: string,
  physicalId?: string
): void {
  const rules = (bag: Record<string, unknown> | undefined, key: string) => {
    const list = bag?.[key];
    return Array.isArray(list)
      ? list.filter(
          (r): r is Record<string, unknown> =>
            typeof r === 'object' && r !== null && !Array.isArray(r)
        )
      : [];
  };
  for (const [key, direction] of [
    ['SecurityGroupIngress', 'ingress'],
    ['SecurityGroupEgress', 'egress'],
  ] as const) {
    const ruleIdentity = (r: Record<string, unknown>): string =>
      JSON.stringify([keyOf(r, direction), r['Description'] ?? null]);
    const unchanged = new Set(rules(previousProperties, key).map(ruleIdentity));
    const sent = rules(properties, key).filter((r) => !unchanged.has(ruleIdentity(r)));
    if (!sent.some(unusableIpProtocol)) continue;
    // cfn-verdict: ec2-sg-inline-ip-protocol (dated in scripts/cfn-verdicts.ts, #8006)
    throw markNonRetryable(
      markRefusedBeforeApplying(
        new ProvisioningError(
          `SecurityGroup ${logicalId} declares a ${key} rule with no usable IpProtocol, and ` +
            `cdkd does not send the default -1 (all protocols on every port), which would ` +
            `open the security group to all traffic. EC2 refuses such a rule in a VPC, so ` +
            `CloudFormation fails the same template. Nothing was changed; declare IpProtocol ` +
            `on every ${key} rule.`,
          resourceType,
          logicalId,
          physicalId
        )
      )
    );
  }
}

export const SG_READBACK_NOT_FOUND_ATTEMPTS = 5;
export const SG_READBACK_RETRY_DELAY_MS = 1000;
export const securityGroupReadbackDelays: { sleep?: (ms: number) => Promise<void> } = {};

export const MAX_SG_RULE_PAGES = 20;

export const SG_RULE_PAGE_SIZE = 1000;

/**
 * Create, update and diff canonicalizer must all resolve IpProtocol through this; the
 * canonicalizer's onUnusable is a no-op (a diff never throws or warns).
 */
export function narrowIngressIpProtocol(
  properties: Record<string, unknown>,
  onUnusable?: (message: string) => void
): { ipProtocol: string; narrowed: Record<string, unknown> } {
  const declared = properties['IpProtocol'];
  const ipProtocol = requireConfigString(
    declared,
    SG_INGRESS_IP_PROTOCOL_DEFAULT,
    SG_INGRESS_IP_PROTOCOL_PATH,
    { coerceNumber: true, ...(onUnusable && { onUnusable }) }
  );

  // An absent key stays absent: adding the default would make drift start comparing it.
  if (declared === undefined || declared === ipProtocol) {
    return { ipProtocol, narrowed: properties };
  }
  return { ipProtocol, narrowed: { ...properties, IpProtocol: ipProtocol } };
}

/** Diff side only: narrowIngressIpProtocol also feeds the wire. */
export function canonicalizeSgRuleProtocol(rule: Record<string, unknown>): Record<string, unknown> {
  if (!('IpProtocol' in rule)) return rule;
  const next = canonicalizeIpProtocolValue(rule['IpProtocol']);
  if (next === rule['IpProtocol']) return rule;
  return { ...rule, IpProtocol: next };
}

export function canonicalizeSgInlineRuleProtocols(
  properties: Record<string, unknown>
): Record<string, unknown> {
  let out = properties;
  for (const key of ['SecurityGroupIngress', 'SecurityGroupEgress'] as const) {
    const list = out[key];
    if (!Array.isArray(list)) continue;
    let changed = false;
    const mapped = list.map((el) => {
      if (el === null || typeof el !== 'object' || Array.isArray(el)) return el;
      const next = canonicalizeSgRuleProtocol(el as Record<string, unknown>);
      if (next !== el) changed = true;
      return next;
    });
    if (changed) out = { ...out, [key]: mapped };
  }
  return out;
}

type SgDirection = 'ingress' | 'egress';
export type CfnSgRule = Record<string, unknown>;

export function flattenIpPermissions(perms: IpPermission[], direction: SgDirection): CfnSgRule[] {
  const out: CfnSgRule[] = [];
  for (const p of perms) {
    const base: CfnSgRule = {};
    if (p.IpProtocol !== undefined) base['IpProtocol'] = p.IpProtocol;
    if (p.FromPort !== undefined) base['FromPort'] = p.FromPort;
    if (p.ToPort !== undefined) base['ToPort'] = p.ToPort;

    for (const ip of p.IpRanges ?? []) {
      const rule: CfnSgRule = { ...base };
      if (ip.CidrIp !== undefined) rule['CidrIp'] = ip.CidrIp;
      if (ip.Description !== undefined) rule['Description'] = ip.Description;
      out.push(rule);
    }
    for (const ipv6 of p.Ipv6Ranges ?? []) {
      const rule: CfnSgRule = { ...base };
      if (ipv6.CidrIpv6 !== undefined) rule['CidrIpv6'] = ipv6.CidrIpv6;
      if (ipv6.Description !== undefined) rule['Description'] = ipv6.Description;
      out.push(rule);
    }
    for (const grp of p.UserIdGroupPairs ?? []) {
      const rule: CfnSgRule = { ...base };
      if (direction === 'ingress') {
        if (grp.GroupId !== undefined) rule['SourceSecurityGroupId'] = grp.GroupId;
        if (grp.UserId !== undefined) rule['SourceSecurityGroupOwnerId'] = grp.UserId;
      } else {
        if (grp.GroupId !== undefined) rule['DestinationSecurityGroupId'] = grp.GroupId;
      }
      if (grp.Description !== undefined) rule['Description'] = grp.Description;
      out.push(rule);
    }
    for (const pl of p.PrefixListIds ?? []) {
      const rule: CfnSgRule = { ...base };
      if (direction === 'ingress') {
        if (pl.PrefixListId !== undefined) rule['SourcePrefixListId'] = pl.PrefixListId;
      } else {
        if (pl.PrefixListId !== undefined) rule['DestinationPrefixListId'] = pl.PrefixListId;
      }
      if (pl.Description !== undefined) rule['Description'] = pl.Description;
      out.push(rule);
    }

    if (
      (p.IpRanges?.length ?? 0) === 0 &&
      (p.Ipv6Ranges?.length ?? 0) === 0 &&
      (p.UserIdGroupPairs?.length ?? 0) === 0 &&
      (p.PrefixListIds?.length ?? 0) === 0
    ) {
      out.push({ ...base });
    }
  }
  return out;
}

export function ingressRuleIdentity(groupId: unknown, properties: Record<string, unknown>): string {
  const source = (key: string): unknown => scalarText(properties[key] ?? null);
  return JSON.stringify({
    g: scalarText(groupId ?? null),
    p: sgProtocolKey(properties['IpProtocol']),
    f: cfnIngressPortValue(properties['FromPort']),
    t: cfnIngressPortValue(properties['ToPort']),
    c4: sgCidrKey(source('CidrIp')),
    c6: sgCidrKey(source('CidrIpv6')),
    sg: source('SourceSecurityGroupId'),
    sgName: source('SourceSecurityGroupName'),
    sgOwner: source('SourceSecurityGroupOwnerId'),
    pl: source('SourcePrefixListId'),
  });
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
 * Fails closed: unreadable ports or a redacted or unresolved value match nothing, since two such
 * records can compare equal yet name different rules.
 */
export function comparableIngressIdentity(group: unknown, rule: unknown): string | undefined {
  if (
    !isPlainRecord(rule) ||
    typeof group !== 'string' ||
    group === '' ||
    isRedactedRecordedValue(group) ||
    !INGRESS_IDENTITY_KEYS.every((key) => !isRedactedRecordedValue(rule[key])) ||
    !Number.isFinite(cfnIngressPortValue(rule['FromPort'])) ||
    !Number.isFinite(cfnIngressPortValue(rule['ToPort']))
  ) {
    return undefined;
  }
  return ingressRuleIdentity(group, rule);
}

export function survivingRecordOfRuleId(
  records: Iterable<readonly [string, ResourceState]> | undefined,
  selfLogicalId: string,
  ruleId: string
): string | undefined {
  for (const [lid, record] of records ?? []) {
    if (lid === selfLogicalId || record.resourceType !== 'AWS::EC2::SecurityGroupIngress') continue;
    if (recordedSgRuleId(record.attributes) === ruleId) return lid;
  }
  return undefined;
}

/**
 * live: a holder recording an id counts only if it equals the live id, so an unknown live id never
 * matches. own: the ids must be equal when both record one.
 */
type HolderRuleIdCheck = { live: string | undefined } | { own: string | undefined };

type IngressHolderRecord = Pick<ResourceState, 'resourceType' | 'properties' | 'attributes'> & {
  physicalId?: string | undefined;
};

export function stackIngressRuleHolder(
  records: Iterable<readonly [string, IngressHolderRecord]> | undefined,
  selfLogicalId: string,
  groupId: string | undefined,
  rule: Record<string, unknown>,
  idCheck?: HolderRuleIdCheck
): string | undefined {
  if (records === undefined) return undefined;
  const wanted = comparableIngressIdentity(groupId, rule);
  if (wanted === undefined) return undefined;
  for (const [lid, record] of records) {
    if (lid === selfLogicalId) continue;
    const props = record.properties;
    if (record.resourceType === 'AWS::EC2::SecurityGroupIngress') {
      if (!isPlainRecord(props) || comparableIngressIdentity(props['GroupId'], props) !== wanted) {
        continue;
      }
      const ruleId = recordedSgRuleId(record.attributes);
      if (ruleId !== undefined && idCheck !== undefined) {
        if ('live' in idCheck && ruleId !== idCheck.live) continue;
        if ('own' in idCheck && idCheck.own !== undefined && ruleId !== idCheck.own) continue;
      }
      return lid;
    }
    if (record.resourceType === 'AWS::EC2::SecurityGroup' && record.physicalId === groupId) {
      const inline = isPlainRecord(props) ? props['SecurityGroupIngress'] : undefined;
      if (
        Array.isArray(inline) &&
        inline.some((entry) => comparableIngressIdentity(groupId, entry) === wanted)
      ) {
        return lid;
      }
    }
  }
  return undefined;
}

export function sharedIngressRuleDescriptions(
  records: Iterable<readonly [string, IngressHolderRecord]>,
  groupId: string,
  rule: Record<string, unknown>,
  ruleId: string
): unknown[] | undefined {
  const wanted = comparableIngressIdentity(groupId, rule);
  const descriptions: unknown[] = [];
  for (const [, record] of records) {
    const props = record.properties;
    if (record.resourceType === 'AWS::EC2::SecurityGroupIngress') {
      const sameId = recordedSgRuleId(record.attributes) === ruleId;
      const sameIdentity =
        wanted !== undefined &&
        isPlainRecord(props) &&
        comparableIngressIdentity(props['GroupId'], props) === wanted;
      if (!sameId && !sameIdentity) continue;
      if (!sameId || !isPlainRecord(props) || scalarText(props['GroupId']) !== groupId) {
        return undefined;
      }
      if (isRedactedRecordedValue(props['Description'])) return undefined;
      descriptions.push(scalarText(props['Description']));
    } else if (
      record.resourceType === 'AWS::EC2::SecurityGroup' &&
      stackIngressRuleHolder([['', record]], 'self', groupId, rule) !== undefined
    ) {
      return undefined;
    }
  }
  return descriptions;
}

export function tagListsMatch(
  live: ReadonlyArray<unknown>,
  declared: ReadonlyArray<unknown>
): boolean {
  const pairs = (list: ReadonlyArray<unknown>): string[] | undefined =>
    list.every((entry) => isPlainRecord(entry) && typeof entry['Key'] === 'string')
      ? list
          .map((entry) => {
            const tag = entry as Record<string, unknown>;
            return JSON.stringify([tag['Key'], tag['Value'] ?? '']);
          })
          .sort()
      : undefined;
  const a = pairs(live);
  const b = pairs(declared);
  return a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function descriptionKey(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export const AUTHORIZE_SOCKET_RESENDS = 2;
export const AUTHORIZE_SOCKET_RESEND_DELAY_MS = 500;

const NEVER_CONNECTED_SOCKET_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

const RESENDABLE_SOCKET_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EADDRNOTAVAIL',
]);

function errorCode(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code;
}

export function isConnectTimeout(error: unknown): boolean {
  const e = error as { name?: unknown; code?: unknown; message?: unknown } | null;
  return (
    e?.name === 'TimeoutError' &&
    e.code === undefined &&
    typeof e.message === 'string' &&
    e.message.includes('did not establish a connection')
  );
}

function neverReachedAws(error: unknown): boolean {
  if (isConnectTimeout(error)) return true;
  const code = errorCode(error);
  if (typeof code === 'string' && NEVER_CONNECTED_SOCKET_CODES.has(code)) return true;
  return (error as { name?: unknown } | null)?.name === 'CredentialsProviderError';
}

export function isResendableSocketFailure(error: unknown): boolean {
  if (isConnectTimeout(error)) return false;
  const code = errorCode(error);
  if (typeof code === 'string' && RESENDABLE_SOCKET_CODES.has(code)) return true;
  return (error as { name?: unknown } | null)?.name === 'TimeoutError';
}

/**
 * Unknown shapes (5xx, socket error, no $metadata) may have applied. The send must have no SDK
 * retries, so the error describes that one send.
 */
export function authorizeDefinitelyNotApplied(error: unknown): boolean {
  if (neverReachedAws(error)) return true;
  const e = error as {
    name?: unknown;
    $retryable?: { throttling?: unknown };
    $metadata?: { httpStatusCode?: unknown };
  } | null;
  // Never count a bare 503 as a throttle: it can follow an applied request.
  if (typeof e?.name === 'string' && THROTTLING_ERROR_NAMES.has(e.name)) return true;
  if (e?.$retryable?.throttling === true) return true;
  const status = e?.$metadata?.httpStatusCode;
  return typeof status === 'number' && status >= 400 && status < 500;
}

/**
 * Must stay synchronous and non-throwing (runs after the Authorize). Two sources yield two rules;
 * then record neither.
 */
export function singleSecurityGroupRuleId(
  rules: SecurityGroupRule[] | undefined
): string | undefined {
  const ids = (rules ?? [])
    .map((rule) => rule.SecurityGroupRuleId)
    .filter((id): id is string => typeof id === 'string' && id.trim() !== '');
  return ids.length === 1 ? ids[0] : undefined;
}

/** Not sgRuleKey: AWS fills in owner id and Description on read even when the template omits them. */
export function securityGroupRuleMatchesCfnIngress(
  rule: SecurityGroupRule,
  properties: Record<string, unknown>
): boolean {
  if (sgProtocolKey(rule.IpProtocol) !== sgProtocolKey(properties['IpProtocol'])) return false;
  if ((rule.FromPort ?? -1) !== cfnIngressPortValue(properties['FromPort'])) return false;
  if ((rule.ToPort ?? -1) !== cfnIngressPortValue(properties['ToPort'])) return false;

  const sources: Array<[unknown, unknown]> = [
    [sgCidrKey(properties['CidrIp']), sgCidrKey(rule.CidrIpv4)],
    [sgCidrKey(properties['CidrIpv6']), sgCidrKey(rule.CidrIpv6)],
    [properties['SourceSecurityGroupId'], rule.ReferencedGroupInfo?.GroupId],
    [properties['SourcePrefixListId'], rule.PrefixListId],
  ];
  for (const [declared, actual] of sources) {
    if (declared !== undefined && declared !== null && declared !== actual) return false;
  }
  return true;
}

export function withRecordedCidrSpelling(
  live: CfnSgRule,
  recorded: Record<string, unknown>
): CfnSgRule {
  let out = live;
  for (const key of ['CidrIp', 'CidrIpv6'] as const) {
    const spelled = recorded[key];
    if (typeof spelled === 'string' && spelled !== out[key]) out = { ...out, [key]: spelled };
  }
  return out;
}

export function sgRuleKey(rule: CfnSgRule, direction: SgDirection): string {
  const peerKey =
    direction === 'egress' ? rule['DestinationSecurityGroupId'] : rule['SourceSecurityGroupId'];
  const prefixKey =
    direction === 'egress' ? rule['DestinationPrefixListId'] : rule['SourcePrefixListId'];
  const peerOwner = direction === 'ingress' ? rule['SourceSecurityGroupOwnerId'] : undefined;
  return JSON.stringify({
    p: sgProtocolKey(rule['IpProtocol']),
    f: scalarText(rule['FromPort'] ?? null),
    t: scalarText(rule['ToPort'] ?? null),
    c4: sgCidrKey(rule['CidrIp']) ?? null,
    c6: sgCidrKey(rule['CidrIpv6']) ?? null,
    peer: scalarText(peerKey ?? null),
    peerOwner: scalarText(peerOwner ?? null),
    pl: scalarText(prefixKey ?? null),
    d: scalarText(rule['Description'] ?? null),
  });
}

export function reconcileSgRules(
  awsRules: CfnSgRule[],
  stateRules: Array<Record<string, unknown>> | undefined,
  direction: SgDirection
): CfnSgRule[] {
  if (!stateRules || stateRules.length === 0) return awsRules;

  const remaining = [...awsRules];
  const reordered: CfnSgRule[] = [];
  for (const sr of stateRules) {
    const key = sgRuleKey(sr, direction);
    const idx = remaining.findIndex((ar) => sgRuleKey(ar, direction) === key);
    if (idx >= 0) {
      reordered.push(withRecordedCidrSpelling(remaining.splice(idx, 1)[0]!, sr));
    }
  }
  return [...reordered, ...remaining];
}

export function isDefaultEgressRule(rule: CfnSgRule): boolean {
  if (rule['IpProtocol'] !== '-1') return false;
  if (rule['CidrIp'] !== '0.0.0.0/0') return false;
  if (rule['CidrIpv6'] !== undefined) return false;
  if (rule['DestinationSecurityGroupId'] !== undefined) return false;
  if (rule['DestinationPrefixListId'] !== undefined) return false;
  if (rule['Description'] !== undefined) return false;
  if (rule['FromPort'] !== undefined && rule['FromPort'] !== -1) return false;
  if (rule['ToPort'] !== undefined && rule['ToPort'] !== -1) return false;
  return true;
}
