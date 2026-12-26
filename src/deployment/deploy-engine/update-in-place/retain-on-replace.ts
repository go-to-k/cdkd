import type { DeployEngine } from '../../deploy-engine.js';
import type { ResourceUpdateResult } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { noteRetainedResource } from '../../../provisioning/providers/create-token-ledger.js';

/**
 * `UpdateReplacePolicy: Retain` on a provider's own create-first replacement: the old resource
 * stays, untracked, as on the engine's create-first replacement. The plan did not show this one.
 */
export async function keepRetainedInUpdateOld(
  engine: Pick<DeployEngine, 'replacementRun' | 'logger'>,
  logicalId: string,
  old: ResourceState,
  result: ResourceUpdateResult
): Promise<void> {
  // A partial result means the delete guard fired: replacedOldMaySurvive already holds it.
  if (
    result.wasReplaced !== true ||
    (result.physicalId === old.physicalId && result.oldRetained !== true) ||
    result.outcome === 'partial' ||
    result.nothingRetained === true
  ) {
    return;
  }
  engine.replacementRun.retainedOldOnReplacement.add(logicalId);
  await noteRetainedResource(old.resourceType, logicalId, old.physicalId);
  engine.logger.warn(
    safeMsg`  ⚠ ${logicalId} has UpdateReplacePolicy: Retain — its update replaced it, and the ` +
      safeMsg`old physical resource (${displayPhysicalId(old.resourceType, old.physicalId)}) is ` +
      `RETAINED and no longer tracked by cdkd: it keeps running and incurring cost, and ` +
      `\`cdkd destroy\` will not remove it. Delete it yourself once you no longer need it.`
  );
}
