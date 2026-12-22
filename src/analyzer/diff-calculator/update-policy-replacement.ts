import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange } from '../../types/state.js';
import {
  REPLACEMENT_TRIGGER_PROPERTIES,
  changedTriggers,
  willReplaceGroup,
} from '../../provisioning/providers/asg/update-policy.js';

/** Must run before each replacement pass; idempotent. */
export function markUpdatePolicyReplacements(
  changes: Map<string, ResourceChange>,
  desiredTemplate: CloudFormationTemplate
): void {
  for (const [logicalId, change] of changes) {
    if (change.changeType !== 'UPDATE') continue;
    if (change.resourceType !== 'AWS::AutoScaling::AutoScalingGroup') continue;
    const updatePolicy = desiredTemplate.Resources[logicalId]?.UpdatePolicy;
    if (typeof updatePolicy !== 'object' || updatePolicy === null) continue;
    if (!willReplaceGroup(updatePolicy as Record<string, unknown>)) continue;
    for (const pc of change.propertyChanges ?? []) {
      if (pc.noEchoPromoted === true) continue;
      const top = pc.path.split(/[.[]/)[0] ?? pc.path;
      if (!REPLACEMENT_TRIGGER_PROPERTIES.includes(top)) continue;
      if (
        pc.inPlacePropagated !== true &&
        pc.replacementPropagated !== true &&
        changedTriggers([top], change.desiredProperties ?? {}, change.currentProperties ?? {})
          .length === 0
      ) {
        continue;
      }
      pc.requiresReplacement = true;
      pc.updatePolicyReplacement = true;
    }
  }
}
