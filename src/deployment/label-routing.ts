import type { ProviderRegistry } from '../provisioning/provider-registry.js';
import type { ResourceChange, ResourceState } from '../types/state.js';

export type LabelRoutingState = Partial<Pick<ResourceState, 'provisionedBy' | 'properties'>>;

export function deriveLabelRouting(
  change: ResourceChange,
  existingState: LabelRoutingState | undefined,
  registry: Pick<ProviderRegistry, 'getProviderFor'>,
  forceCcApi = false
): 'sdk' | 'cc-api' | undefined {
  try {
    if (change.changeType === 'DELETE') {
      return existingState?.provisionedBy;
    }
    const decision = registry.getProviderFor({
      resourceType: change.resourceType,
      properties: change.desiredProperties ?? {},
      provisionedBy: existingState?.provisionedBy,
      // Pass the same inputs as the dispatch, or the label describes a routing decision that is
      // not taken.
      previousProperties: existingState?.properties,
      forceCcApi,
    });
    return decision.provisionedBy;
  } catch {
    return undefined;
  }
}
