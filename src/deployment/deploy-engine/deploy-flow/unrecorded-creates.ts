import { settleUnrecordedCreatesByName } from '../../../provisioning/providers/create-token-ledger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { ResourceState } from '../../../types/state.js';
import type { DeployEngine } from '../../deploy-engine.js';

/**
 * After a deploy succeeds: warns of each resource an earlier, unfinished deploy may have made
 * under a derived name that no record now holds, then forgets it. Call before
 * `forgetRecordedCreateTokens`, which drops a recorded id's intent unread.
 */
export async function warnOfUnrecordedCreates(
  engine: DeployEngine,
  resources: Readonly<Record<string, ResourceState>>,
  createdHere: (logicalId: string) => boolean
): Promise<void> {
  await settleUnrecordedCreatesByName(
    (logicalId, name) => {
      const record = resources[logicalId];
      if (record === undefined) return false;
      // A record this deploy did not create (an import, an earlier deploy) governs the id.
      if (record.physicalId === name || !createdHere(logicalId)) return true;
      return engine.generatedNameGuard?.candidate(logicalId)?.name === name;
    },
    (left) =>
      engine.logger.warn(
        safeMsg`${left.logicalId} (${left.resourceType}): an earlier deploy of this stack was about to ` +
          safeMsg`create it under the name ${left.name} and did not finish, and no record of this stack ` +
          `holds that name. If a resource of that name exists in AWS and is yours, no state file of ` +
          `this stack names it, so destroying this stack does not remove it: delete it by hand.`
      )
  );
}
