import type { NoEchoDeleteValues } from '../../noecho-delete-reresolution.js';
import type { ResourceProvider } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { RecordedSecretValues } from '../../secret-redaction.js';
import { removeSuperseded } from '../../superseded-resources.js';
import { deleteReplacedAfterCreate, recordSupersededForDeferral } from './delete-replaced.js';
import type { ReplacementRunState, ReplacementDeps } from './run-state.js';
import { keepRetainedAccessKeys } from '../../stack-access-keys.js';

/**
 * As CloudFormation cleanup: sent only after deploy success, never fails it, never for an id
 * another record names.
 */
export async function deleteOldIdAfterDeploy(
  run: ReplacementRunState,
  deps: ReplacementDeps,
  input: {
    logicalId: string;
    oldResource: ResourceState;
    deleteProvider: ResourceProvider;
    deleteProvisionedBy: 'sdk' | 'cc-api' | undefined;
    updateReplacePolicy: 'Delete' | 'Retain' | 'Snapshot' | undefined;
    secrets: RecordedSecretValues;
    noEchoDeleteValues: () => Promise<NoEchoDeleteValues | undefined>;
  }
): Promise<void> {
  const { logicalId, oldResource } = input;
  const shownOldId = displayPhysicalId(oldResource.resourceType, oldResource.physicalId);
  const keptBy =
    input.updateReplacePolicy === 'Retain'
      ? 'Retain'
      : input.updateReplacePolicy === 'Snapshot' && deps.options.skipFinalSnapshot !== true
        ? 'Snapshot'
        : undefined;
  if (keptBy === 'Retain') {
    await keepRetainedAccessKeys(oldResource.resourceType, logicalId, oldResource.physicalId);
    deps.logger.info(
      safeMsg`  ${logicalId} has UpdateReplacePolicy: Retain — its old physical id (${shownOldId}) is not sent a Delete and is no longer tracked by cdkd`
    );
    return;
  }
  if (keptBy === 'Snapshot') {
    run.replacedDeleteSkips.set(
      logicalId,
      `the old physical id ${shownOldId} was not sent a Delete (UpdateReplacePolicy: Snapshot) and is no longer tracked by cdkd`
    );
    deps.logger.warn(
      safeMsg`  ⚠ ${logicalId} has UpdateReplacePolicy: Snapshot, which a custom resource cannot take — its old physical id (${shownOldId}) is not sent a Delete and is no longer tracked by cdkd`
    );
    return;
  }
  let noEchoDeleteValues: NoEchoDeleteValues | undefined;
  try {
    noEchoDeleteValues = await input.noEchoDeleteValues();
  } catch {
    // The error text is not shown: it may carry a re-resolved value.
    run.replacedDeleteSkips.set(
      logicalId,
      `the old physical id ${shownOldId} was not sent a Delete (its properties could not be prepared) and is no longer tracked by cdkd`
    );
    deps.logger.warn(
      safeMsg`  ⚠ ${logicalId}'s old physical id (${shownOldId}) is not sent a Delete: cdkd could not prepare its properties. It is no longer tracked by cdkd; delete what the handler made under it manually`
    );
    return;
  }
  const send = async (isRetry: boolean): Promise<void> => {
    const others = Object.fromEntries(
      Object.entries(deps.deployStateResources()).filter(([id]) => id !== logicalId)
    );
    const holderId = Object.entries(others).find(
      ([, record]) => record?.physicalId === oldResource.physicalId
    )?.[0];
    if (holderId !== undefined) {
      deps.logger.warn(
        safeMsg`  ⚠ ${logicalId}'s old physical id (${shownOldId}) is not sent a Delete: ${holderId} records the same physical id, and cdkd never deletes an id a record names. It is no longer tracked by cdkd; delete what the handler made under it manually if ${holderId} does not use it`
      );
      const recorded = run.supersededEntries.get(logicalId);
      if (recorded !== undefined && run.supersededHost !== undefined) {
        removeSuperseded(run.supersededHost, recorded);
        run.supersededEntries.delete(logicalId);
      }
      return;
    }
    run.oldIdDeleteSent.add(logicalId);
    await deleteReplacedAfterCreate(
      run,
      deps,
      logicalId,
      oldResource.resourceType,
      oldResource,
      input.deleteProvider,
      oldResource.properties ?? {},
      undefined,
      input.updateReplacePolicy,
      input.secrets,
      input.deleteProvisionedBy,
      noEchoDeleteValues,
      isRetry
    );
  };
  const deferred = run.deferredReplacedDeletes;
  if (deferred === undefined) {
    await send(false);
    return;
  }
  recordSupersededForDeferral(run, deps, logicalId, oldResource, {
    updateReplacePolicy: input.updateReplacePolicy,
    finalSnapshotIdentifier: undefined,
    noEchoDeleteValues,
    inlinePolicyClaimed: undefined,
  });
  deferred.set(logicalId, {
    physicalId: oldResource.physicalId,
    resourceType: oldResource.resourceType,
    provisionedBy: input.deleteProvisionedBy,
    failureMessage: undefined,
    ...(oldResource.dependencies !== undefined && { dependencies: oldResource.dependencies }),
    retry: () => send(true),
  });
  deps.logger.info(
    safeMsg`  ${logicalId}'s old physical id (${shownOldId}) is deleted after the rest of the deploy succeeds`
  );
}
