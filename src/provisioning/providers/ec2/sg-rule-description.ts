import {
  UpdateSecurityGroupRuleDescriptionsEgressCommand,
  UpdateSecurityGroupRuleDescriptionsIngressCommand,
  type EC2Client,
  type IpPermission,
} from '@aws-sdk/client-ec2';
import { isNamedError } from './common.js';

const SG_RULE_PERMISSION_NOT_FOUND_NAMES: ReadonlySet<string> = new Set([
  'InvalidPermission.NotFound',
]);

/** Setting a description: a source entry without one CLEARS it. */
export async function updateSgRuleDescription(
  client: EC2Client,
  groupId: string,
  direction: 'ingress' | 'egress',
  permission: IpPermission
): Promise<'updated' | 'not-found'> {
  const input = { GroupId: groupId, IpPermissions: [permission] };
  try {
    if (direction === 'egress') {
      await client.send(new UpdateSecurityGroupRuleDescriptionsEgressCommand(input));
    } else {
      await client.send(new UpdateSecurityGroupRuleDescriptionsIngressCommand(input));
    }
    return 'updated';
  } catch (error) {
    if (isNamedError(error, SG_RULE_PERMISSION_NOT_FOUND_NAMES)) return 'not-found';
    throw error;
  }
}
