import { baselineHoldsLegacyIpv6DefaultEgress } from '../provisioning/providers/ec2/security-group-default-egress.js';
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
  return out;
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
