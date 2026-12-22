import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange } from '../../types/state.js';

const VERSION_UPGRADE_PROPERTIES: ReadonlyMap<string, string> = new Map([
  ['AWS::Elasticsearch::Domain', 'ElasticsearchVersion'],
]);

/**
 * An intrinsic reads as false, the safe side: the planned replacement is refused by the stateful
 * gate before any call.
 */
function enablesVersionUpgrade(updatePolicy: unknown): boolean {
  if (typeof updatePolicy !== 'object' || updatePolicy === null) return false;
  const value = (updatePolicy as Record<string, unknown>)['EnableVersionUpgrade'];
  return value === true || value === 'true';
}

/**
 * With `EnableVersionUpgrade`, CloudFormation upgrades `ElasticsearchVersion` in place; without
 * it, it replaces.
 */
export function keepVersionUpgradeInPlace(
  changes: Map<string, ResourceChange>,
  desiredTemplate: CloudFormationTemplate
): void {
  for (const [logicalId, change] of changes) {
    if (change.changeType !== 'UPDATE') continue;
    const updatePolicy = desiredTemplate.Resources[logicalId]?.UpdatePolicy;
    for (const pc of change.propertyChanges ?? []) {
      const top = pc.path.split(/[.[]/)[0] ?? pc.path;
      if (versionUpgradeKeepsInPlace(change.resourceType, top, updatePolicy)) {
        pc.requiresReplacement = false;
      }
    }
  }
}

export function versionUpgradeKeepsInPlace(
  resourceType: string,
  key: string,
  updatePolicy: unknown
): boolean {
  return (
    VERSION_UPGRADE_PROPERTIES.get(resourceType) === key && enablesVersionUpgrade(updatePolicy)
  );
}
