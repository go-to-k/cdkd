/**
 * go-to-k/cdkd#8533: a security group whose template declares
 * `SecurityGroupEgress` without a `::/0` all-traffic rule, but whose drift
 * baseline holds AWS's `-1 ::/0` default (`baselineHoldsLegacyIpv6DefaultEgress`):
 * a cdkd before #8533 left it in place, or AWS added it when the VPC was given
 * an IPv6 block after the group (a group holding an all-traffic `0.0.0.0/0`
 * rule gains it, measured). A deploy does not touch the group (an update diffs
 * the previous template against the next, as CloudFormation's does), so each
 * deploy names it. State only, no AWS call: a record with no observed
 * capture is not named (`cdkd drift` compares its template against the live
 * rules and reports the rule).
 */
import { baselineHoldsLegacyIpv6DefaultEgress } from '../provisioning/providers/ec2/security-group-default-egress.js';
import type { StackState } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import { pasteableCommand, proseQuoted } from '../utils/pasteable-command.js';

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

/**
 * The warning for one such group. The remedy names the stack (the top-level
 * one, under which a nested child's drift is reported).
 */
export function legacyIpv6EgressWarning(logicalId: string, stackName: string): string {
  const command = pasteableCommand('cdkd drift', [
    { value: stackName.split('~')[0]!, hole: 'stack', opts: { patternMatched: true } },
    { literal: '--revert' },
  ]).command;
  return `${safeMsg`SecurityGroup ${logicalId}: holds a ::/0 allow-all egress rule (AWS's IPv6 default) its template's SecurityGroupEgress does not declare, so it allows all IPv6 outbound traffic, and a deploy does not remove it (go-to-k/cdkd#8533).`} Run ${proseQuoted(command)} to revoke it; that reverts every drifted resource of the stack.`;
}
