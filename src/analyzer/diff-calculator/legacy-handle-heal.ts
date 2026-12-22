import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import { isLegacyHandleId } from '../../provisioning/wait-condition-handle-id.js';

export const LEGACY_HANDLE_HEAL_REASON =
  'issues a signal URL in place of the placeholder id an earlier cdkd recorded';

/**
 * Heal only when a WaitCondition waits on the handle: a new URL changes every reader (EC2
 * `UserData` means a stop/start).
 */
export function markLegacyHandleHeals(
  changes: Map<string, ResourceChange>,
  currentResources: Record<string, ResourceState>,
  desiredTemplate: CloudFormationTemplate,
  extractReferences: (value: unknown) => Set<string>
): string[] {
  const legacy = new Set<string>();
  for (const [logicalId, record] of Object.entries(currentResources)) {
    if (
      record.resourceType === 'AWS::CloudFormation::WaitConditionHandle' &&
      isLegacyHandleId(record.physicalId) &&
      desiredTemplate.Resources[logicalId]?.Type === 'AWS::CloudFormation::WaitConditionHandle'
    ) {
      legacy.add(logicalId);
    }
  }
  if (legacy.size === 0) return [];

  const waitedOn = new Set<string>();
  for (const resource of Object.values(desiredTemplate.Resources)) {
    if (resource.Type !== 'AWS::CloudFormation::WaitCondition') continue;
    for (const ref of extractReferences(resource.Properties?.['Handle'])) {
      if (legacy.has(ref)) waitedOn.add(ref);
    }
  }

  const healed: string[] = [];
  for (const handleId of waitedOn) {
    const change = changes.get(handleId);
    if (change === undefined) continue;
    if (change.changeType !== 'NO_CHANGE' && change.changeType !== 'UPDATE') continue;
    change.changeType = 'UPDATE';
    change.propertyChanges ??= [];
    change.providerReplacement = LEGACY_HANDLE_HEAL_REASON;
    healed.push(handleId);
  }
  return healed;
}
