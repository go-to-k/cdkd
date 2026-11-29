import type { ResourceState } from '../../../types/state.js';
import { equalIdNamesDifferentResources } from '../../type-change-guard.js';
import type { ReplacementRunState } from '../replacement/run-state.js';

/**
 * go-to-k/cdkd#7315 (#7081, #4383): an in-place UPDATE row whose result is
 * `wasReplaced` moves its readers when the new resource is not the old one
 * under its id, whoever replaced it -- the update-failure fallback, or a
 * provider `update()` that re-created it (the IAM role a prefix migration
 * renames). Every in-place UPDATE completes through the one caller, so this is
 * the only marking site. "Not the old one": a new physical id, or an equal id
 * that names a different resource (`equalIdNamesDifferentResources`: a
 * schedule moved to another group, a fallback's create-first under the same
 * id). A same-id re-create (`recreatedUnderSameId`) is the lost-children
 * handling instead. A pure in-memory check: no AWS call.
 */
export function markReplacedFromInPlaceRow(
  run: ReplacementRunState,
  input: {
    logicalId: string;
    resourceType: string;
    newPhysicalId: string;
    oldRecord: ResourceState;
    resolvedProperties: Record<string, unknown> | undefined;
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
    });
  if (otherResource) run.replacedFromInPlaceRow.add(input.logicalId);
}
