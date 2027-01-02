import { sameRecordedId } from '../../replacement-name-holder/name-keys.js';
import { leavingSharedIds } from '../../same-id-holder.js';
import { owedDeleteContext } from '../../../state/unsettled-properties.js';
import {
  projectCleanupTarget,
  retainedReferences,
} from '../../../analyzer/implicit-delete-deps.js';
import type { NoEchoDeleteValues } from '../../noecho-delete-reresolution.js';
import { secretNameBagFor } from '../masking.js';
import type { ResourceDeleteResult, ResourceProvider } from '../../../types/resource.js';
import type { ResourceState, SupersededResourceRecord } from '../../../types/state.js';
import {
  supersededKeptRemedy,
  addSuperseded,
  canRecordSuperseded,
  deleteNeedsThisRunsNoEchoValues,
  isInlinePolicyType,
  namesSameResource,
  removeSuperseded,
  retryWhileInUse,
} from '../../superseded-resources.js';
import { ATOMIC_FINAL_SNAPSHOT_TYPES } from '../../../provisioning/final-snapshot.js';
import { green } from '../../../utils/colors.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { deleteHandedOver, deleteSkipReason, deleteSkippedMessage } from '../../delete-outcome.js';
import {
  readDeferralIdentity,
  replacedDeleteFailureVerdict,
} from '../../rollback-executor/replaced-survivor.js';
import {
  incomparableHolderNote,
  isUnreadHolder,
  judgeJournaledHolder,
  notOursHolderCause,
  unreadHolderCause,
} from '../../journaled-holder.js';
import { deleteMinTimeoutMs, withOwnDeleteDeadline } from '../../own-delete-deadline.js';
import { reportDeleteGuards } from '../../delete-guard-scope.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { isMarkedNameTaken } from '../../../provisioning/name-taken.js';
import {
  oldCopyGoneCause,
  unrecordedOldCopyRemedy,
  untrackedOldCopyNote,
} from '../../old-copy-mismatch.js';
import { protectionRefusalNote } from '../../../provisioning/protection-refusal.js';
import { isStandaloneInlinePolicyType } from '../../inline-policy-claims.js';
import { withPrintingSecrets } from '../../resource-secrets-scope.js';
import {
  type RecordedSecretValues,
  createUnionSecretMasker,
  maskSecretsInText,
} from '../../secret-redaction.js';
import { convertDeleteBag } from '../../scalar-coerce.js';
import {
  owesPreDeleteSnapshot,
  replacementDeleteContext,
  takePreDeleteSnapshot,
} from './delete-context.js';
import type { ReplacementRunState, ReplacementDeps } from './run-state.js';
import { isReplacementMarkerUnsaved } from './delete-marker.js';
import { ACCESS_KEY_REFUSED_SKIP_REASON, isAccessKeySkipReason } from '../../stack-access-keys.js';

/** A failed or skipped delete of the old resource only warns: its replacement already exists. */
export async function deleteReplacedAfterCreate(
  run: ReplacementRunState,
  deps: ReplacementDeps,
  logicalId: string,
  oldResourceType: string,
  currentResource: ResourceState,
  deleteProvider: ResourceProvider,
  deleteProperties: Record<string, unknown>,
  finalSnapshotIdentifier: string | undefined,
  updateReplacePolicy: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined,
  secrets: RecordedSecretValues,
  deleteProvisionedBy: 'sdk' | 'cc-api' | undefined,
  noEchoDeleteValues?: NoEchoDeleteValues,
  isRetry = false,
  /**
   * Same id AND type deletes inline: the row's save would drop the superseded record. A Type
   * change defers.
   */
  newHoldsOldIdAndType = false
): Promise<void> {
  if (
    !isRetry &&
    !newHoldsOldIdAndType &&
    deferToCleanupPhase(run, deps, logicalId, currentResource, updateReplacePolicy, {
      finalSnapshotIdentifier,
      noEchoDeleteValues,
    })
  ) {
    run.replacedOldMaySurvive.set(logicalId, 'deferred');
    const identity = await readDeferralIdentity(
      deps.providerRegistry(),
      oldResourceType,
      currentResource.physicalId,
      deps.stackRegion
    );
    if (identity !== undefined) run.replacedOldIdentity.set(logicalId, identity);
    else run.replacedOldIdentity.delete(logicalId);
    const recorded = run.supersededEntries.get(logicalId);
    if (identity !== undefined && recorded !== undefined && run.supersededHost !== undefined) {
      const withIdentity: SupersededResourceRecord = { ...recorded, identity };
      addSuperseded(run.supersededHost, withIdentity);
      run.supersededEntries.set(logicalId, withIdentity);
    }
    run.deferredReplacedDeletes?.set(logicalId, {
      physicalId: currentResource.physicalId,
      resourceType: oldResourceType,
      provisionedBy: deleteProvisionedBy,
      failureMessage: undefined,
      cleanupPhase: true,
      ...(currentResource.dependencies !== undefined && {
        dependencies: currentResource.dependencies,
      }),
      properties: currentResource.properties,
      ...projectCleanupTarget(currentResource),
      retainedRefs: retainedReferences(currentResource),
      retry: () =>
        deleteReplacedAfterCreate(
          run,
          deps,
          logicalId,
          oldResourceType,
          currentResource,
          deleteProvider,
          deleteProperties,
          finalSnapshotIdentifier,
          updateReplacePolicy,
          secrets,
          deleteProvisionedBy,
          noEchoDeleteValues,
          true
        ),
    });
    deps.logger.info(
      safeMsg`  Old ${logicalId} (${displayPhysicalId(oldResourceType, currentResource.physicalId)}) is deleted after the rest of the deploy succeeds`
    );
    return;
  }
  if (!isRetry) {
    run.noteOldDeleteSent(logicalId);
    deps.logger.info(
      safeMsg`  Deleting old ${logicalId} (${displayPhysicalId(oldResourceType, currentResource.physicalId)})...`
    );
  } else if (
    !(await journaledHolderIsOurs(run, deps, logicalId, oldResourceType, currentResource))
  ) {
    return;
  }
  // A pre-delete snapshot is taken just before the delete, which carries no identifier (Cloud
  // Control refuses one).
  let sentSnapshotIdentifier = finalSnapshotIdentifier;
  if (owesPreDeleteSnapshot(oldResourceType, finalSnapshotIdentifier)) {
    if (!(await takeOwedSnapshot(run, deps, logicalId, currentResource, secrets, isRetry))) {
      return;
    }
    sentSnapshotIdentifier = undefined;
  }
  let deleteResult: void | ResourceDeleteResult = undefined;
  let deleteFailed = false;
  const inlinePolicyClaimed = isStandaloneInlinePolicyType(oldResourceType)
    ? deps.inlinePolicyClaimedFor(oldResourceType, logicalId, deps.deployStateResources())
    : undefined;
  const sentProperties = await convertDeleteBag(oldResourceType, deleteProperties, [
    secrets,
    secretNameBagFor(deps.secretsRun(), logicalId),
  ]);
  try {
    // A failed marker save sends nothing: the delete waits for the cleanup pass like any refusal.
    if (!isRetry) await run.markBeforeOldDelete(logicalId);
    const deletionContext = {
      ...(sentSnapshotIdentifier !== undefined && {
        finalSnapshotIdentifier: sentSnapshotIdentifier,
      }),
      ...replacementDeleteContext(deps, updateReplacePolicy),
    };
    const sendDelete = (): Promise<void | ResourceDeleteResult> =>
      leavingSharedIds(deleteProvider, currentResource).delete(
        logicalId,
        currentResource.physicalId,
        oldResourceType,
        sentProperties,
        {
          expectedRegion: deps.stackRegion,
          forceDataDelete: deps.options.forceStatefulRecreation === true,
          ...deletionContext,
          supersededCopy: true,
          recordedAttributes: currentResource.attributes,
          recordedCreateOnlyDrops: currentResource.acceptedCreateOnlyDrops,
          recordedNoEchoLeaves: currentResource.noEchoLeaves,
          recordedTypedPayloadLeaves: currentResource.typedPayloadLeaves,
          recordedCustomResourceStackId: currentResource.customResourceStackId,
          ...owedDeleteContext(currentResource),
          ...(noEchoDeleteValues !== undefined && { noEchoDeleteValues }),
          ...(inlinePolicyClaimed && { inlinePolicyClaimed }),
          maskSecrets: createUnionSecretMasker([
            secrets,
            secretNameBagFor(deps.secretsRun(), logicalId),
          ]),
        }
      );
    deleteResult = await withPrintingSecrets(secrets, () =>
      isRetry
        ? withOwnDeleteDeadline(
            {
              logicalId,
              resourceType: oldResourceType,
              region: deps.stackRegion,
              minTimeoutMs: deleteMinTimeoutMs({
                providerRegistry: deps.providerRegistry(),
                provider: deleteProvider,
                resourceType: oldResourceType,
                provisionedBy: deleteProvisionedBy,
                context: deletionContext,
              }),
              label: `Old ${logicalId}`,
              warn: (message) => deps.logger.warn(message),
            },
            () =>
              retryWhileInUse(
                sendDelete,
                () => deps.interrupted(),
                holderJudge(run, deps, logicalId, oldResourceType, currentResource.physicalId)
              )
          )
        : sendDelete()
    );
  } catch (deleteError) {
    const deleteMsg =
      maskSecretsInText(describeAwsFailure(deleteError).detail, secrets) +
      protectionRefusalNote(deleteError, currentResource.physicalId);
    deleteFailed = true;
    // Set before the deferral below; never upgrade 'unconfirmed', as that delete may still be
    // running.
    run.replacedOldMaySurvive.set(
      logicalId,
      run.replacedOldMaySurvive.get(logicalId) === 'unconfirmed'
        ? 'unconfirmed'
        : isReplacementMarkerUnsaved(deleteError)
          ? 'kept'
          : replacedDeleteFailureVerdict(deleteError)
    );
    const deferred = run.deferredReplacedDeletes;
    if (!isRetry && deferred !== undefined) {
      deps.logger.info(
        safeMsg`  Could not delete old ${logicalId} (${displayPhysicalId(oldResourceType, currentResource.physicalId)}) yet: ${deleteMsg}. Retrying after the rest of the deploy.`
      );
      // Record BEFORE the row's save, which persists it, so a killed deploy does not lose the old
      // resource.
      recordSupersededForDeferral(run, deps, logicalId, currentResource, {
        updateReplacePolicy,
        finalSnapshotIdentifier: sentSnapshotIdentifier,
        noEchoDeleteValues,
        inlinePolicyClaimed,
      });
      deferred.set(logicalId, {
        physicalId: currentResource.physicalId,
        resourceType: oldResourceType,
        provisionedBy: deleteProvisionedBy,
        failureMessage: deleteMsg,
        failureError: deleteError,
        ...(currentResource.dependencies !== undefined && {
          dependencies: currentResource.dependencies,
        }),
        properties: currentResource.properties,
        ...projectCleanupTarget(currentResource),
        retainedRefs: retainedReferences(currentResource),
        retry: () =>
          deleteReplacedAfterCreate(
            run,
            deps,
            logicalId,
            oldResourceType,
            currentResource,
            deleteProvider,
            deleteProperties,
            sentSnapshotIdentifier,
            updateReplacePolicy,
            secrets,
            deleteProvisionedBy,
            noEchoDeleteValues,
            true
          ),
      });
      return;
    }
    // Warn even on not-found: a message-based "not found" may mean a KMS key or role while the old
    // resource lives.
    const goneCause = oldCopyGoneCause(deleteError, oldResourceType);
    if (goneCause !== undefined) {
      const entry = isRetry ? run.supersededEntries.get(logicalId) : undefined;
      if (entry !== undefined && run.supersededHost !== undefined) {
        removeSuperseded(run.supersededHost, entry);
        run.supersededEntries.delete(logicalId);
      }
      run.replacedOldMaySurvive.delete(logicalId);
      deps.logger.warn(
        safeMsg`  ⚠ Old ${logicalId} (${displayPhysicalId(oldResourceType, currentResource.physicalId)}) was not deleted: ${goneCause}. ${untrackedOldCopyNote(oldResourceType)}`
      );
      return;
    }
    const kept = isRetry && run.supersededEntries.has(logicalId);
    deps.logger.warn(
      kept
        ? safeMsg`  ⚠ Failed to delete old resource ${logicalId} (${displayPhysicalId(oldResourceType, currentResource.physicalId)}): ${deleteMsg}. ${supersededKeptRemedy({ error: deleteError, resourceType: oldResourceType, physicalId: currentResource.physicalId })}.`
        : safeMsg`  ⚠ Failed to delete old resource ${logicalId} (${displayPhysicalId(oldResourceType, currentResource.physicalId)}): ${deleteMsg}${isMarkedNameTaken(deleteError) ? `. ${unrecordedOldCopyRemedy(deleteError, '')}.` : ''}`
    );
  }
  const recorded = isRetry ? run.supersededEntries.get(logicalId) : undefined;
  // A user with a key this stack may not delete: tracked as an old copy; a refusal also exits 2.
  const keySkip = deleteSkipReason(deleteResult);
  if (isAccessKeySkipReason(keySkip)) {
    if (keySkip === ACCESS_KEY_REFUSED_SKIP_REASON) {
      run.replacedDeleteSkips.set(
        logicalId,
        `the replaced ${oldResourceType} (${displayPhysicalId(oldResourceType, currentResource.physicalId)}) was not deleted (${keySkip}) and stays recorded as an old copy`
      );
    }
    if (!isRetry) {
      recordSupersededForDeferral(run, deps, logicalId, currentResource, {
        updateReplacePolicy,
        finalSnapshotIdentifier: sentSnapshotIdentifier,
        noEchoDeleteValues,
        inlinePolicyClaimed,
      });
    }
    if (run.supersededEntries.has(logicalId)) {
      run.replacedOldMaySurvive.set(logicalId, 'kept');
      return;
    }
  }
  if (recorded !== undefined && !deleteFailed && run.supersededHost !== undefined) {
    removeSuperseded(run.supersededHost, recorded);
    run.supersededEntries.delete(logicalId);
  }
  reportDeleteGuards(deleteResult, {
    physicalId: currentResource.physicalId,
    resourceType: oldResourceType,
    provisionedBy: deleteProvisionedBy,
  });
  const skipReason = deleteSkipReason(deleteResult);
  if (skipReason !== undefined) {
    // A skip does not prove the delete was not sent (a custom-resource handler may refuse it), so
    // never re-adopt.
    run.replacedOldMaySurvive.set(logicalId, 'unconfirmed');
    run.replacedDeleteSkips.set(
      logicalId,
      `the replaced ${oldResourceType} (${displayPhysicalId(oldResourceType, currentResource.physicalId)}) was not deleted (${skipReason}) and is no longer tracked by cdkd`
    );
    deps.logger.warn(
      safeMsg`  ⚠ ${deleteSkippedMessage(
        logicalId,
        displayPhysicalId(oldResourceType, currentResource.physicalId),
        skipReason,
        'while cleaning up the replaced resource',
        { commandFreeLine: true }
      )}. Delete it manually — it is no longer tracked in state.`
    );
  } else if (!deleteFailed) {
    // Clear the mark, or a rollback's eventually consistent read could re-adopt the deleted id.
    if (isRetry) run.replacedOldMaySurvive.delete(logicalId);
    if (deleteHandedOver(deleteResult)) {
      run.retainedOldOnReplacement.add(logicalId);
      return;
    }
    deps.logger.info(
      isRetry
        ? safeMsg`  ${green('✓')} Old ${logicalId} (${displayPhysicalId(oldResourceType, currentResource.physicalId)}) deleted`
        : safeMsg`  ${green('✓')} Old resource deleted`
    );
  }
}

function holderJudge(
  run: ReplacementRunState,
  deps: ReplacementDeps,
  logicalId: string,
  resourceType: string,
  physicalId: string
): (() => ReturnType<typeof judgeJournaledHolder>) | undefined {
  const journaled = run.replacedOldIdentity.get(logicalId);
  if (journaled === undefined) return undefined;
  return () =>
    judgeJournaledHolder({
      provider: () => deps.providerRegistry().getProvider(resourceType),
      resourceType,
      physicalId,
      region: deps.stackRegion,
      journaled,
      interrupted: () => deps.interrupted(),
    });
}

async function journaledHolderIsOurs(
  run: ReplacementRunState,
  deps: ReplacementDeps,
  logicalId: string,
  oldResourceType: string,
  oldResource: ResourceState
): Promise<boolean> {
  const judge = holderJudge(run, deps, logicalId, oldResourceType, oldResource.physicalId);
  if (judge === undefined) return true;
  const judged = await judge();
  if (judged === 'ours') return true;
  const shown = displayPhysicalId(oldResource.resourceType, oldResource.physicalId);
  if (typeof judged === 'object' && 'incomparable' in judged) {
    deps.logger.warn(
      safeMsg`  ⚠ Old ${logicalId} (${shown}): ${incomparableHolderNote(judged.incomparable)}`
    );
    return true;
  }
  const recorded = run.supersededEntries.get(logicalId);
  if (isUnreadHolder(judged)) {
    const why = unreadHolderCause(judged);
    if (recorded === undefined) {
      run.replacedOldMaySurvive.set(logicalId, 'unconfirmed');
      run.replacedDeleteSkips.set(
        logicalId,
        `the replaced ${oldResourceType} (${displayPhysicalId(oldResourceType, oldResource.physicalId)}) was not deleted (${why}) and is no longer tracked by cdkd`
      );
    }
    deps.logger.warn(
      safeMsg`  ⚠ Old ${logicalId} (${shown}) was not deleted: ${why}, so no delete was sent. ` +
        (recorded !== undefined
          ? safeMsg`${supersededKeptRemedy('not-sent')}.`
          : "It is no longer tracked in state: delete it manually once you confirm it is the stack's.")
    );
    return false;
  }
  if (recorded !== undefined && run.supersededHost !== undefined) {
    removeSuperseded(run.supersededHost, recorded);
    run.supersededEntries.delete(logicalId);
  }
  run.replacedOldMaySurvive.delete(logicalId);
  if (judged === 'gone') {
    deps.logger.info(
      safeMsg`  ${green('✓')} Old ${logicalId} (${shown}) is already gone; no delete was sent`
    );
    return false;
  }
  deps.logger.warn(
    safeMsg`  ⚠ Old ${logicalId} (${shown}) was not deleted: ${notOursHolderCause(oldResourceType, judged.notOurs)}. ${untrackedOldCopyNote(oldResourceType)}`
  );
  return false;
}

async function takeOwedSnapshot(
  run: ReplacementRunState,
  deps: ReplacementDeps,
  logicalId: string,
  oldResource: ResourceState,
  secrets: RecordedSecretValues,
  isRetry: boolean
): Promise<boolean> {
  const recorded = isRetry ? run.supersededEntries.get(logicalId) : undefined;
  const tracking = (): 'kept' | 'held' | 'untracked' =>
    recorded !== undefined
      ? 'kept'
      : oldCopyNamedByAnotherRecord(deps, logicalId, oldResource)
        ? 'held'
        : 'untracked';
  if (isRetry && deps.interrupted()) {
    deps.logger.warn(
      safeMsg`  ⚠ Old ${logicalId} (${displayPhysicalId(oldResource.resourceType, oldResource.physicalId)}) was not deleted: the deploy was interrupted before its final snapshot (UpdateReplacePolicy: Snapshot). ` +
        (tracking() === 'kept'
          ? safeMsg`${supersededKeptRemedy('not-sent')}.`
          : tracking() === 'held'
            ? 'Another resource of this stack records the same physical id.'
            : 'Delete it manually once you have a snapshot; it is no longer tracked in state.')
    );
    return false;
  }
  const snapshotMask = createUnionSecretMasker([
    secrets,
    secretNameBagFor(deps.secretsRun(), logicalId),
  ]);
  try {
    await takePreDeleteSnapshot(
      deps,
      logicalId,
      oldResource.resourceType,
      oldResource.physicalId,
      snapshotMask,
      {
        refuseUnsnapshottableState: true,
        // Reuse only a snapshot taken for this delete: an older EBS snapshot misses later writes.
        reuseStartedAtOrAfter: reuseBound(recorded),
        recorded: { supersededCopy: true, recordedAttributes: oldResource.attributes },
        // Only the cleanup pass stops on Ctrl-C: a stopped inline delete would leave the old copy
        // untracked.
        ...(isRetry && { stop: () => deps.interrupted() }),
      }
    );
  } catch (snapshotError) {
    if (!isRetry) {
      run.replacedOldMaySurvive.set(
        logicalId,
        isMarkedNameTaken(snapshotError) ? replacedDeleteFailureVerdict(snapshotError) : 'kept'
      );
    }
    deps.logger.warn(
      safeMsg`  ⚠ Final snapshot for old ${logicalId} (${displayPhysicalId(oldResource.resourceType, oldResource.physicalId)}) ` +
        safeMsg`failed: ${asIsMessage(snapshotMask(describeAwsFailure(snapshotError).detail))}. ` +
        `The old resource was NOT deleted (UpdateReplacePolicy: Snapshot). ` +
        (tracking() === 'kept'
          ? safeMsg`${supersededKeptRemedy(
              isMarkedNameTaken(snapshotError)
                ? {
                    error: snapshotError,
                    resourceType: oldResource.resourceType,
                    physicalId: oldResource.physicalId,
                  }
                : 'not-sent'
            )}.`
          : tracking() === 'held'
            ? 'Another resource of this stack records the same physical id.'
            : isMarkedNameTaken(snapshotError)
              ? safeMsg`${asIsMessage(unrecordedOldCopyRemedy(snapshotError, ''))}.`
              : 'Delete it manually once you have a snapshot; it is no longer tracked in state.')
    );
    return false;
  }
  if (recorded?.finalSnapshotIdentifier !== undefined && run.supersededHost !== undefined) {
    const { finalSnapshotIdentifier: _taken, ...taken } = recorded;
    addSuperseded(run.supersededHost, taken);
    run.supersededEntries.set(logicalId, taken);
  }
  return true;
}

function reuseBound(recorded: SupersededResourceRecord | undefined): number {
  return recorded !== undefined && Number.isFinite(recorded.supersededAt)
    ? recorded.supersededAt
    : Date.now();
}

function deferToCleanupPhase(
  run: ReplacementRunState,
  deps: ReplacementDeps,
  logicalId: string,
  oldResource: ResourceState,
  updateReplacePolicy: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined,
  context: {
    finalSnapshotIdentifier: string | undefined;
    noEchoDeleteValues: NoEchoDeleteValues | undefined;
  }
): boolean {
  if (run.deferredReplacedDeletes === undefined) return false;
  if (
    updateReplacePolicy === 'Snapshot' &&
    deps.options.skipFinalSnapshot !== true &&
    !ATOMIC_FINAL_SNAPSHOT_TYPES.has(oldResource.resourceType) &&
    !owesPreDeleteSnapshot(oldResource.resourceType, context.finalSnapshotIdentifier)
  ) {
    return false;
  }
  // Keep this check above the arms below: none of them may defer any of the four inline-policy
  // types, AWS::IAM::Policy included, in memory or in state.
  if (isInlinePolicyType(oldResource.resourceType)) return false;
  recordSupersededForDeferral(run, deps, logicalId, oldResource, {
    updateReplacePolicy,
    finalSnapshotIdentifier: context.finalSnapshotIdentifier,
    noEchoDeleteValues: context.noEchoDeleteValues,
    inlinePolicyClaimed: undefined,
  });
  // An id another record holds is never deleted inline, recorded or not.
  if (oldIdHeldByAnotherRecord(deps, logicalId, oldResource)) return true;
  if (run.supersededEntries.get(logicalId)?.state === oldResource) return true;
  return deleteNeedsThisRunsNoEchoValues(oldResource, context.noEchoDeleteValues);
}

function oldIdHeldByAnotherRecord(
  deps: ReplacementDeps,
  logicalId: string,
  oldResource: ResourceState
): boolean {
  return Object.entries(deps.deployStateResources()).some(
    ([id, record]) =>
      id !== logicalId &&
      typeof record === 'object' &&
      record !== null &&
      sameRecordedId(record, oldResource)
  );
}

/** A record of another type under the same id names another resource (a bucket's policy). */
function oldCopyNamedByAnotherRecord(
  deps: ReplacementDeps,
  logicalId: string,
  oldResource: ResourceState
): boolean {
  return Object.entries(deps.deployStateResources()).some(
    ([id, record]) =>
      id !== logicalId &&
      typeof record === 'object' &&
      record !== null &&
      namesSameResource(oldResource, record)
  );
}

export function recordSupersededForDeferral(
  run: ReplacementRunState,
  deps: ReplacementDeps,
  logicalId: string,
  oldResource: ResourceState,
  context: {
    updateReplacePolicy: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined;
    finalSnapshotIdentifier: string | undefined;
    noEchoDeleteValues: NoEchoDeleteValues | undefined;
    inlinePolicyClaimed: unknown;
  }
): void {
  const host = run.supersededHost;
  if (
    host === undefined ||
    !canRecordSuperseded(oldResource, {
      noEchoDeleteValues: context.noEchoDeleteValues,
      inlinePolicyClaimed: context.inlinePolicyClaimed,
    }) ||
    // Never record a copy another record of this deploy names: a later run would delete that live
    // resource.
    oldCopyNamedByAnotherRecord(deps, logicalId, oldResource)
  ) {
    return;
  }
  const entry: SupersededResourceRecord = {
    logicalId,
    supersededAt: Date.now(),
    state: oldResource,
    ...(context.updateReplacePolicy !== undefined && {
      updateReplacePolicy: context.updateReplacePolicy,
    }),
    ...(context.finalSnapshotIdentifier !== undefined && {
      finalSnapshotIdentifier: context.finalSnapshotIdentifier,
    }),
    ...(deps.options.forceStatefulRecreation === true && { forceDataDelete: true as const }),
    ...(deps.options.skipFinalSnapshot === true && { skipFinalSnapshot: true as const }),
  };
  addSuperseded(host, entry);
  run.supersededEntries.set(logicalId, entry);
}
