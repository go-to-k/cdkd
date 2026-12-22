import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../types/state.js';
import { findActionableSdkUnwired } from '../../../provisioning/property-coverage.js';
import { wouldReturnToSdkProvider } from '../../../provisioning/provider-registry.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../retire-cfn-stack.js';
import type { CcRouteUnavailableReason } from './types.js';
import { EMPTY_ALLOW_SET } from './refusals.js';
import { updateReplacesForCertain } from '../../../analyzer/replacement-certainty.js';

/** An integ fixture greps for this literal. */
export const SDK_MIGRATION_TOKEN = 'returning to SDK provider';

function diffReplaces(change: ResourceChange | undefined, record: ResourceState): boolean {
  return updateReplacesForCertain(change, record.resourceType);
}

/**
 * wins (more informative). Empty allow-set:
 * `--allow-unsupported-properties` is a deploy-only flag, so diff
 * renders every actionable drop as an auto-route hint.
 */
export function collectCcApiRoutes(
  template: CloudFormationTemplate,
  state: StackState,
  changes: ReadonlyMap<string, ResourceChange>,
  ccRouteUnavailableReason: CcRouteUnavailableReason
): Map<string, string[]> {
  const hits = new Map<string, string[]>();
  for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
    if (!resource) continue;
    if (resource.Type === 'AWS::CDK::Metadata') continue;
    if (resource.Type === NESTED_STACK_RESOURCE_TYPE) continue;
    const drops = findActionableSdkUnwired(
      resource.Type,
      resource.Properties,
      EMPTY_ALLOW_SET,
      state.resources[logicalId]?.properties
    );
    if (drops.length > 0) {
      if (ccRouteUnavailableReason(resource.Type) === undefined) {
        hits.set(
          logicalId,
          drops.map((d) => d.property)
        );
      }
      continue;
    }
    const record = state.resources[logicalId];
    if (record?.provisionedBy === 'cc-api' && !diffReplaces(changes.get(logicalId), record)) {
      // A `cc-api` record alone does not mean sticky: an exempt type whose properties make the
      // flip safe returns to the SDK provider.
      const leaving = wouldReturnToSdkProvider({
        resourceType: resource.Type,
        desiredProperties: resource.Properties ?? {},
        previousProperties: record.properties,
      });
      hits.set(logicalId, [leaving ? SDK_MIGRATION_TOKEN : 'sticky']);
    }
  }
  return hits;
}
