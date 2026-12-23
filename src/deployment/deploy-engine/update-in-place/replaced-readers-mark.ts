import type { ResourceState } from '../../../types/state.js';
import { equalIdNamesDifferentResources } from '../../type-change-guard.js';
import type { ReplacementRunState } from '../replacement/run-state.js';

export function markReplacedFromInPlaceRow(
  run: ReplacementRunState,
  input: {
    logicalId: string;
    resourceType: string;
    newPhysicalId: string;
    oldRecord: ResourceState;
    resolvedProperties: Record<string, unknown> | undefined;
    newLayer?: 'sdk' | 'cc-api' | undefined;
  }
): void {
  if (run.recreatedUnderSameId.has(input.logicalId)) return;
  const otherResource =
    input.newPhysicalId !== input.oldRecord.physicalId ||
    equalIdNamesDifferentResources({
      resourceType: input.resourceType,
      physicalId: input.oldRecord.physicalId,
      oldProperties: input.oldRecord.properties,
      newProperties: input.resolvedProperties,
      oldLayer: input.oldRecord.provisionedBy,
      newLayer: input.newLayer,
    });
  if (otherResource) run.replacedFromInPlaceRow.add(input.logicalId);
}
