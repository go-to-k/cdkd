import { ResourceUpdateNotSupportedError } from '../../../utils/error-handler.js';
import { REVERT_RECREATE_REMEDY, markRevertOwnedRefusal } from '../../revert-no-replace.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { sgProtocolKey } from './sg-support.js';
import { scalarText } from '../../comparable-scalars.js';
import { sgRevokesHeldBySiblings, sgRulesReadFailure } from './sg-rule-by-id.js';
import { isDeepStrictEqual } from 'node:util';
import { getWriteOnlyKeysKeptWhenOmitted } from '../../write-only-properties.js';
import { writeOnlyKeysSent } from '../../cloud-control/nested-write-only-keys.js';
import type { SecurityGroupRule } from '@aws-sdk/client-ec2';

export function sgRuleDiffKey(
  rule: Record<string, unknown>,
  direction: 'ingress' | 'egress'
): string {
  const peerKey =
    direction === 'egress'
      ? (rule['DestinationSecurityGroupId'] as string | undefined)
      : (rule['SourceSecurityGroupId'] as string | undefined);
  const prefixKey =
    direction === 'egress'
      ? (rule['DestinationPrefixListId'] as string | undefined)
      : (rule['SourcePrefixListId'] as string | undefined);
  const peerOwner =
    direction === 'ingress'
      ? (rule['SourceSecurityGroupOwnerId'] as string | undefined)
      : undefined;
  // Key the peer name only when there is no id: the wire then sends the id alone.
  const peerName =
    direction === 'ingress' ? (rule['SourceSecurityGroupName'] as string | undefined) : undefined;
  return JSON.stringify({
    // Must agree with `sgRuleKey` on identity, except the CIDR is keyed as written and Description
    // is omitted; else a revert revokes and re-authorizes every rule.
    p: sgProtocolKey(rule['IpProtocol']),
    f: scalarText(rule['FromPort'] ?? null),
    t: scalarText(rule['ToPort'] ?? null),
    c4: scalarText(rule['CidrIp'] ?? null),
    c6: scalarText(rule['CidrIpv6'] ?? null),
    peer: scalarText(peerKey ?? null),
    peerName: peerKey ? null : scalarText(peerName ?? null),
    peerOwner: scalarText(peerOwner ?? null),
    pl: scalarText(prefixKey ?? null),
  });
}

function sgRulesToRevoke(
  previous: Array<Record<string, unknown>>,
  next: Array<Record<string, unknown>>,
  direction: 'ingress' | 'egress'
): Array<Record<string, unknown>> {
  const nextKeys = new Set(next.map((rule) => sgRuleDiffKey(rule, direction)));
  const seen = new Set<string>();
  return previous.filter((rule) => {
    const key = sgRuleDiffKey(rule, direction);
    if (nextKeys.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Must run before any write, Tags included. */
export async function refuseRevertRevokingSiblingRules(
  listRules: (groupId: string) => Promise<SecurityGroupRule[] | undefined>,
  logicalId: string,
  groupId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  siblingIds: ReadonlySet<string>
): Promise<void> {
  const list = (bag: Record<string, unknown>, key: string): Array<Record<string, unknown>> =>
    Array.isArray(bag[key]) ? (bag[key] as Array<Record<string, unknown>>) : [];
  const toRevoke = {
    ingress: sgRulesToRevoke(
      list(previousProperties, 'SecurityGroupIngress'),
      list(properties, 'SecurityGroupIngress'),
      'ingress'
    ),
    egress: sgRulesToRevoke(
      list(previousProperties, 'SecurityGroupEgress'),
      list(properties, 'SecurityGroupEgress'),
      'egress'
    ),
  };
  if (toRevoke.ingress.length === 0 && toRevoke.egress.length === 0) return;
  let rules;
  let failure = 'more pages than cdkd reads';
  try {
    rules = await listRules(groupId);
  } catch (err) {
    failure = sgRulesReadFailure(err);
  }
  if (rules === undefined) {
    throw markRevertOwnedRefusal(
      new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `its rules could not be read with their ids (${failure}), so cdkd cannot tell whether a rule the revert would revoke is a standalone rule's of this stack. Nothing was changed`
      )
    );
  }
  const reasons = new Set<string>();
  for (const direction of ['ingress', 'egress'] as const) {
    for (const reason of sgRevokesHeldBySiblings(
      rules,
      groupId,
      toRevoke[direction],
      direction,
      siblingIds
    ).values()) {
      reasons.add(reason);
    }
  }
  if (reasons.size > 0) {
    throw markRevertOwnedRefusal(
      new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `${[...reasons].join('; ')}, and a group's revert never revokes a standalone rule of its stack. Nothing was changed; the standalone rule's own drift is reported on its resource`
      )
    );
  }
}

const CC_RULE_LIST_SIBLING_TYPE = {
  SecurityGroupIngress: 'AWS::EC2::SecurityGroupIngress',
  SecurityGroupEgress: 'AWS::EC2::SecurityGroupEgress',
} as const;

/**
 * Cloud Control replaces each rule list it sends whole, which would drop live rules owned by
 * standalone rule records of the same direction; a list it does not send is left as it is.
 */
export function refuseCcGroupRevertChangingRules(
  logicalId: string,
  groupId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  records: Iterable<readonly [string, { resourceType?: unknown; properties?: unknown }]>,
  groupName?: unknown,
  /** The type's top-level write-only keys; `undefined` (unknown) counts every list as sent. */
  writeOnly?: ReadonlySet<string>
): void {
  // A rule whose target cannot be identified counts as naming this group (fail safe).
  const named = (value: unknown): value is string =>
    typeof value === 'string' && value !== '' && !isRedactedRecordedValue(value);
  const siblingTypes = new Set<
    (typeof CC_RULE_LIST_SIBLING_TYPE)[keyof typeof CC_RULE_LIST_SIBLING_TYPE]
  >();
  for (const [, record] of records) {
    if (typeof record !== 'object' || record === null) continue;
    if (
      record.resourceType !== CC_RULE_LIST_SIBLING_TYPE.SecurityGroupIngress &&
      record.resourceType !== CC_RULE_LIST_SIBLING_TYPE.SecurityGroupEgress
    ) {
      continue;
    }
    const props = record.properties as Record<string, unknown> | undefined;
    const id = typeof props === 'object' && props !== null ? props['GroupId'] : undefined;
    const name = typeof props === 'object' && props !== null ? props['GroupName'] : undefined;
    if (
      id === groupId ||
      (named(groupName) && name === groupName) ||
      (!named(id) && !named(name))
    ) {
      siblingTypes.add(record.resourceType);
    }
  }
  if (siblingTypes.size === 0) return;
  const changedKey = (key: string): boolean =>
    !isDeepStrictEqual(properties[key], previousProperties[key]);
  const anyChanged = [
    ...new Set([...Object.keys(properties), ...Object.keys(previousProperties)]),
  ].some(changedKey);
  // Mirrors CloudControlProvider.update: a write-only-carrying key is re-sent unless kept when omitted.
  const kept =
    writeOnly === undefined
      ? undefined
      : getWriteOnlyKeysKeptWhenOmitted(
          resourceType,
          properties,
          previousProperties,
          writeOnlyKeysSent(writeOnly, new Set(), properties, previousProperties)
        );
  const sent = (key: string): boolean => {
    if (changedKey(key)) return true;
    if (properties[key] === undefined) return false;
    if (writeOnly === undefined) return anyChanged;
    return writeOnly.has(key) && kept?.has(key) !== true;
  };
  const changed = (['SecurityGroupIngress', 'SecurityGroupEgress'] as const).filter(
    (key) => siblingTypes.has(CC_RULE_LIST_SIBLING_TYPE[key]) && sent(key)
  );
  if (changed.length === 0) return;
  throw markRevertOwnedRefusal(
    new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      `its ${changed.join(' and ')} would be sent, and a security group provisioned through Cloud Control replaces the whole list it is sent, which would drop the rules this stack's standalone rule resources own. Nothing was changed; ${REVERT_RECREATE_REMEDY}`
    )
  );
}
