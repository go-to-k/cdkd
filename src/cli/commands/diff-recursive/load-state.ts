import { warnOfRefusal } from '../../../utils/log-warning-sink.js';
import { hasPendingMovesOut, pendingMovesRefusalMessage } from '../../../state/pending-moves.js';
import {
  readRefactorMarkerOnce,
  refactorMarkerRefusalMessage,
} from '../../../state/refactor-marker.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { accountIdForReread } from '../../../deployment/intrinsic-resolver/account-drain.js';
import { adoptUnfinishedNestedCreates } from '../../../deployment/unfinished-nested-creates.js';
import type { StackState } from '../../../types/state.js';
import {
  STATE_SCHEMA_VERSION_CURRENT,
  hasReadableExportSet,
  isReadableBag,
  readOnlyStateVersionOf,
} from '../../../types/state.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import {
  malformedExportNamesWarning,
  malformedOutputsWarning,
  malformedResourceEntriesWarning,
  malformedResourcePropertiesWarning,
  malformedResourcesWarning,
  malformedOrphansWarning,
  repairMalformedOrphansForReadOnly,
  repairMalformedOutputsForReadOnly,
  repairMalformedResourceEntriesForReadOnly,
  repairMalformedResourcePropertiesForReadOnly,
  repairMalformedResourcesForReadOnly,
} from '../../../state/malformed-resources-bag.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import { logger } from './logger.js';
import {
  destroySuspectsOf,
  unsettledByDeploy,
  unsettledRunHead,
} from '../../../state/destroy-unsettled.js';
import type { UnreadableContainer } from './types.js';
import {
  deployRefusesPropertiesReason,
  DEPLOY_REFUSES_OUTPUTS_REASON,
  DEPLOY_REFUSES_RESOURCES_BAG_REASON,
  deployRefusesResourceEntriesReason,
  DEPLOY_REFUSES_ORPHANS_CONTAINER_REASON,
} from './refusals.js';

export async function loadStateOrEmpty(
  stackName: string,
  region: string,
  stateBackend: S3StateBackend,
  refusalRecovery: LockRecoveryContext | undefined,
  template?: PromiseLike<CloudFormationTemplate> | CloudFormationTemplate
): Promise<{
  state: StackState;
  unreadable: string[];
  unreadableContainers: UnreadableContainer[];
  deployRefusals: string[];
  found: boolean;
}> {
  const refactorMarker = readRefactorMarkerOnce(stateBackend);
  const journalRead = (async () => stateBackend.loadRollbackJournal(stackName, region))().catch(
    () => null
  );
  const result = await stateBackend.getState(stackName, region, { readOnly: true });
  const markerRefusal = refactorMarkerRefusalMessage(
    await refactorMarker,
    stackName,
    region,
    'cdkd deploy'
  );
  if (result) {
    const unreadable: string[] = [];
    const unreadableContainers: UnreadableContainer[] = [];
    // Reasons the deploy would refuse (exit 3), separate from `unreadable*`; a dropped entry goes
    // in both.
    const deployRefusals: string[] = [];
    if (repairMalformedResourcesForReadOnly(result.state)) {
      warnOfRefusal(
        logger,
        stackName,
        malformedResourcesWarning(stackName, region, refusalRecovery)
      );
      unreadableContainers.push('resources');
      deployRefusals.push(DEPLOY_REFUSES_RESOURCES_BAG_REASON);
    }
    const dropped = repairMalformedResourceEntriesForReadOnly(result.state);
    if (dropped.length > 0) {
      warnOfRefusal(
        logger,
        stackName,
        malformedResourceEntriesWarning(stackName, region, dropped, refusalRecovery)
      );
      // Push one at a time: spreading a huge array into push throws RangeError.
      for (const id of dropped) unreadable.push(id);
      deployRefusals.push(deployRefusesResourceEntriesReason(dropped));
    }
    // Must run after the bag repair and the entry drop, or it warns about rows that are then
    // dropped.
    const unreadableProps = repairMalformedResourcePropertiesForReadOnly(result.state);
    if (unreadableProps.length > 0) {
      warnOfRefusal(
        logger,
        stackName,
        malformedResourcePropertiesWarning(stackName, region, unreadableProps, refusalRecovery)
      );
      deployRefusals.push(deployRefusesPropertiesReason(unreadableProps));
    }
    if (repairMalformedOutputsForReadOnly(result.state)) {
      warnOfRefusal(logger, stackName, malformedOutputsWarning(stackName, region, refusalRecovery));
      deployRefusals.push(DEPLOY_REFUSES_OUTPUTS_REASON);
    }
    // Repair orphans at load: a string `orphans` passes the preview's `length` gate.
    if (repairMalformedOrphansForReadOnly(result.state)) {
      warnOfRefusal(logger, stackName, malformedOrphansWarning(stackName, region, refusalRecovery));
      unreadableContainers.push('orphans');
      deployRefusals.push(DEPLOY_REFUSES_ORPHANS_CONTAINER_REASON);
    }
    if (hasPendingMovesOut(result.state)) {
      deployRefusals.push(
        pendingMovesRefusalMessage(result.state, stackName, region, 'cdkd deploy')
      );
    }
    if (markerRefusal !== undefined) deployRefusals.push(markerRefusal);
    // A possible refusal: the deploy refuses when it cannot read a suspect.
    if (destroySuspectsOf(result.state) !== undefined) {
      warnOfRefusal(
        logger,
        stackName,
        unsettledRunHead(result.state, stackName) +
          ': its state may name resources ' +
          `that ${unsettledByDeploy(result.state) ? 'it' : 'destroy'} deleted. This preview reads each one in AWS first, as cdkd deploy ` +
          'does: one that is gone shows as a create, and one it cannot read makes the deploy refuse.'
      );
    }
    const newerVersion = readOnlyStateVersionOf(result.state);
    if (newerVersion !== undefined) {
      deployRefusals.push(
        `The state record was written by a newer cdkd (state schema version ${newerVersion}). ` +
          `This preview read it; 'cdkd deploy' with this cdkd binary refuses to write it. ` +
          `Upgrade cdkd to a version that supports schema ${newerVersion}.`
      );
    }
    // Check after the outputs repair; `isReadableBag` keeps an absent outputs bag from being
    // blamed on `exportNames`.
    if (isReadableBag(result.state.outputs) && !hasReadableExportSet(result.state)) {
      logger.warn(malformedExportNamesWarning(stackName, region, refusalRecovery));
    }
    await adoptUnfinishedNestedCreates({
      state: result.state,
      stackName,
      region,
      segments: (await journalRead)?.segments,
      template: await template,
      backend: stateBackend,
      accountId: () => accountIdForReread(region),
      warn: (message) => logger.warn(message),
    });
    return {
      state: result.state,
      unreadable,
      unreadableContainers,
      deployRefusals,
      found: true,
    };
  }
  return {
    found: false,
    state: {
      stackName,
      region,
      resources: {},
      outputs: {},
      version: STATE_SCHEMA_VERSION_CURRENT,
      lastModified: Date.now(),
    },
    unreadable: [],
    unreadableContainers: [],
    deployRefusals: markerRefusal === undefined ? [] : [markerRefusal],
  };
}
