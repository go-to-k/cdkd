import { takenFnIfArms } from '../../deployment/recreate-target-readers.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { PropertyChange } from '../../types/state.js';
import { switchedOffReplacingMember } from '../replacement-rules/removal-arm.js';
import { extractGetAttRefs, hasComputedGetAtt } from './in-place-promotion.js';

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
    const readsResource =
      hasComputedGetAtt(written) ||
      [...extractGetAttRefs(written).keys()].some((id) => Object.hasOwn(template.Resources, id));
    if (!readsResource) continue;
    pc.provisionalReplacement = true;
    pc.nestedCreateOnlyCeiling = true;
  }
}
