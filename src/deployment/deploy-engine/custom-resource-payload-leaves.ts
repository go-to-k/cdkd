import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { typedPayloadLeavesOf } from '../../provisioning/custom-resource-payload-types.js';

export function customResourcePayloadLeaves(
  resourceType: string,
  templateProperties: unknown,
  resolvedProperties: Record<string, unknown>,
  template: CloudFormationTemplate | undefined,
  conditions: Readonly<Record<string, boolean>> | undefined,
  stateResources: Readonly<Record<string, ResourceState>>
): (string | number)[][] | undefined {
  if (!isCustomResourceType(resourceType) || templateProperties === undefined) return undefined;
  return typedPayloadLeavesOf(templateProperties, resolvedProperties, {
    conditions,
    resourceTypeOf: (id) =>
      template?.Resources?.[id]?.Type ??
      (Object.hasOwn(stateResources, id) ? stateResources[id]?.resourceType : undefined),
  }).map((coordinate) => [...coordinate]);
}

export function customResourcePayloadLeavesField(leaves: (string | number)[][] | undefined): {
  typedPayloadLeaves?: (string | number)[][];
} {
  return leaves === undefined ? {} : { typedPayloadLeaves: leaves };
}
