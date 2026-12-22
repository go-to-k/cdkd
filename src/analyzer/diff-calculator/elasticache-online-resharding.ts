import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange } from '../../types/state.js';

export const ONLINE_RESHARDING_PROPERTIES: readonly string[] = [
  'NumNodeGroups',
  'NodeGroupConfiguration',
];

export function usesOnlineResharding(updatePolicy: unknown): boolean {
  if (typeof updatePolicy !== 'object' || updatePolicy === null) return false;
  const value = (updatePolicy as Record<string, unknown>)['UseOnlineResharding'];
  return value === true || value === 'true';
}

/**
 * Under `UseOnlineResharding` a `NumNodeGroups`/`NodeGroupConfiguration` change never replaces the
 * group; Cloud Control refuses it before applying anything.
 */
export function keepOnlineReshardingInPlace(
  changes: Map<string, ResourceChange>,
  desiredTemplate: CloudFormationTemplate
): void {
  for (const [logicalId, change] of changes) {
    if (change.changeType !== 'UPDATE') continue;
    const updatePolicy = desiredTemplate.Resources[logicalId]?.UpdatePolicy;
    for (const pc of change.propertyChanges ?? []) {
      const top = pc.path.split(/[.[]/)[0] ?? pc.path;
      if (onlineReshardingKeepsInPlace(change.resourceType, top, updatePolicy)) {
        pc.requiresReplacement = false;
      }
    }
  }
}

export function onlineReshardingKeepsInPlace(
  resourceType: string,
  key: string,
  updatePolicy: unknown
): boolean {
  return (
    resourceType === 'AWS::ElastiCache::ReplicationGroup' &&
    ONLINE_RESHARDING_PROPERTIES.includes(key) &&
    usesOnlineResharding(updatePolicy)
  );
}
