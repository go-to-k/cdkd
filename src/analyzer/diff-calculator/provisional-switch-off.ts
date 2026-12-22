import { takenFnIfArms } from '../../deployment/recreate-target-readers.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { PropertyChange } from '../../types/state.js';
import { switchedOffReplacingMember } from '../replacement-rules/removal-arm.js';
import { extractGetAttRefs, hasComputedGetAtt } from './in-place-promotion.js';

/** After `takenFnIfArms`, an `Fn::If` left has no known condition. */
function hasUnsettledIf(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  return Object.hasOwn(value, 'Fn::If') || Object.values(value).some(hasUnsettledIf);
}

/**
 * An off read from another resource may be a pre-deploy value that resolves to on, and a
 * replacement deletes the data. Unless the template states the off itself, or reads only
 * parameters, the replacement is a ceiling the deploy judges on the resolved value.
 */
export function markProvisionalSwitchOffs(
  resourceType: string,
  rows: readonly PropertyChange[],
  templateProperties: Readonly<Record<string, unknown>>,
  template: CloudFormationTemplate,
  conditions: Readonly<Record<string, boolean>> = {}
): void {
  for (const pc of rows) {
    if (pc.switchedOffReplacement !== true) continue;
    const block = takenFnIfArms(templateProperties[pc.path], conditions);
    if (hasComputedGetAtt(block)) {
      // Reference extraction cannot follow it, so its member may move unseen by the later passes.
      pc.newValueKnownAfterDeploy = true;
      pc.newValueTemplate = templateProperties[pc.path];
    }
    if (switchedOffReplacingMember(resourceType, pc.path, pc.oldValue, block) !== undefined) {
      continue;
    }
    const member = switchedOffReplacingMember(resourceType, pc.path, pc.oldValue, pc.newValue)
      ?.split('.')
      .at(-1);
    // Another member's read does not make the flag uncertain.
    const written =
      member !== undefined && block !== null && typeof block === 'object' && member in block
        ? (block as Record<string, unknown>)[member]
        : block;
    const uncertain =
      hasUnsettledIf(written) ||
      hasComputedGetAtt(written) ||
      [...extractGetAttRefs(written).keys()].some((id) => Object.hasOwn(template.Resources, id));
    if (!uncertain) continue;
    pc.provisionalReplacement = true;
    pc.nestedCreateOnlyCeiling = true;
  }
}
