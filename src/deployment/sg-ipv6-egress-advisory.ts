import { baselineHoldsLegacyIpv6DefaultEgress } from '../provisioning/providers/ec2/security-group-default-egress.js';
import {
  defaultEgressReplacedBySeparateRules,
  isAwsDefaultEgress,
} from '../provisioning/sg-egress-holders.js';
import { declaresEgressRules } from '../provisioning/sg-rule-identity.js';
import type { ResourceState, StackState } from '../types/state.js';
import { pasteableAwsCommand } from '../provisioning/replacement-protection-advice.js';
import { displayPhysicalId } from '../provisioning/secret-physical-id.js';
import { safeMsg } from '../utils/display-safe.js';
import { pasteableCommand, proseQuoted } from '../utils/pasteable-command.js';

export function legacyIpv6EgressGroups(state: Pick<StackState, 'resources'>): string[] {
  const out: string[] = [];
  for (const [logicalId, record] of Object.entries(state.resources ?? {})) {
    if (record?.resourceType !== 'AWS::EC2::SecurityGroup') continue;
    if (baselineHoldsLegacyIpv6DefaultEgress(record.properties, record.observedProperties)) {
      out.push(logicalId);
    }
  }
  const inline = groupsHoldingReplacedDefault(state, (record) =>
    declaresEgressRules(record.properties?.['SecurityGroupEgress'])
  );
  return [...new Set([...out, ...inline])];
}

export function legacyIpv6EgressWarning(
  logicalId: string,
  stackName: string,
  record?: Pick<ResourceState, 'physicalId' | 'provisionedBy' | 'resourceType'>
): string {
  const stack = { value: stackName.split('~')[0]!, hole: 'stack', opts: { patternMatched: true } };
  const head = safeMsg`SecurityGroup ${logicalId}: holds a ::/0 allow-all egress rule (AWS's IPv6 default) its template's SecurityGroupEgress does not declare, so it allows all IPv6 outbound traffic, and a deploy does not remove it (go-to-k/cdkd#8533).`;
  if (record?.provisionedBy === 'cc-api') {
    const groupId = displayPhysicalId(record.resourceType, record.physicalId);
    const revoke =
      pasteableAwsCommand()`aws ec2 revoke-security-group-egress --group-id ${groupId} --ip-permissions 'IpProtocol=-1,Ipv6Ranges=[{CidrIpv6=::/0}]'`.render();
    const refresh = pasteableCommand('cdkd state refresh-observed', [stack]).command;
    return `${head} Revoke it with ${revoke}, then run ${proseQuoted(refresh)} so the stack's drift baseline no longer holds it.`;
  }
  const command = pasteableCommand('cdkd drift', [stack, { literal: '--revert' }]).command;
  return `${head} Run ${proseQuoted(command)} to revoke it; that reverts every drifted resource of the stack.`;
}

/** Groups whose baseline still holds AWS's default although separate egress rules replace it. */
export function legacySeparateEgressGroups(state: Pick<StackState, 'resources'>): string[] {
  return groupsHoldingReplacedDefault(
    state,
    (record) => !declaresEgressRules(record.properties?.['SecurityGroupEgress'])
  );
}

function groupsHoldingReplacedDefault(
  state: Pick<StackState, 'resources'>,
  include: (record: ResourceState) => boolean
): string[] {
  const records = Object.entries(state.resources ?? {});
  if (!records.some(([, record]) => record?.resourceType === 'AWS::EC2::SecurityGroupEgress')) {
    return [];
  }
  return records
    .filter(([, record]) => {
      const recorded = record?.observedProperties?.['SecurityGroupEgress'];
      if (
        record?.resourceType !== 'AWS::EC2::SecurityGroup' ||
        !Array.isArray(recorded) ||
        !include(record)
      ) {
        return false;
      }
      return defaultEgressReplacedBySeparateRules(
        record.physicalId,
        record.properties,
        records
      ).some((family) => recorded.some((rule) => isAwsDefaultEgress(rule, family)));
    })
    .map(([logicalId]) => logicalId);
}

export function legacySeparateEgressWarning(
  logicalId: string,
  stackName: string,
  record?: Pick<ResourceState, 'physicalId' | 'provisionedBy' | 'resourceType'>
): string {
  const stack = { value: stackName.split('~')[0]!, hole: 'stack', opts: { patternMatched: true } };
  const head = safeMsg`SecurityGroup ${logicalId}: still holds AWS's default allow-all egress rule although the stack's separate egress rules replace it, so it allows all outbound traffic, and a deploy that adds no egress rule does not remove it (go-to-k/cdkd#8915).`;
  if (record?.provisionedBy === 'cc-api') {
    const groupId = displayPhysicalId(record.resourceType, record.physicalId);
    const list =
      pasteableAwsCommand()`aws ec2 describe-security-group-rules --filters Name=group-id,Values=${groupId}`.render();
    const refresh = pasteableCommand('cdkd state refresh-observed', [stack]).command;
    return `${head} List its rules with ${list}, revoke the one with protocol -1 and no description with aws ec2 revoke-security-group-egress, then run ${proseQuoted(refresh)} so the stack's drift baseline no longer holds it.`;
  }
  const command = pasteableCommand('cdkd drift', [stack, { literal: '--revert' }]).command;
  const refresh = pasteableCommand('cdkd state refresh-observed', [stack]).command;
  return `${head} Run ${proseQuoted(command)} to revoke it; that reverts every drifted resource of the stack. If the rule is already gone, run ${proseQuoted(refresh)} instead.`;
}
