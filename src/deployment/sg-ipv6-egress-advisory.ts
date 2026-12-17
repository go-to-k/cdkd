/**
 * go-to-k/cdkd#8533: before go-to-k/cdkd#8538, a security group whose template
 * declares `SecurityGroupEgress` kept AWS's `-1 ::/0` default egress in a VPC
 * with an IPv6 block. A deploy does not touch such a group again (an update
 * diffs the previous template against the next, as CloudFormation's does), so
 * each deploy names it. The record is the evidence: its drift baseline holds
 * the rule the template's egress replaces
 * (`baselineHoldsLegacyIpv6DefaultEgress`). State only, no AWS call.
 */
import { baselineHoldsLegacyIpv6DefaultEgress } from '../provisioning/providers/ec2/security-group-default-egress.js';
import type { StackState } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';

/** The logical ids of the stack's security groups left open to all IPv6 egress by an earlier cdkd. */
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

/** The warning for one such group. */
export function legacyIpv6EgressWarning(logicalId: string): string {
  return safeMsg`SecurityGroup ${logicalId}: still allows all IPv6 outbound traffic (::/0), which its template's SecurityGroupEgress does not declare; an earlier cdkd left AWS's IPv6 default egress rule in place (go-to-k/cdkd#8533) and a deploy does not remove it. Run ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} on this stack to revoke it`;
}
