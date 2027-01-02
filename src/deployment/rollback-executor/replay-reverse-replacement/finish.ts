import { samePhysicalId } from '../../replacement-name-holder/name-keys.js';
import { owedDeleteContext } from '../../../state/unsettled-properties.js';
import {
  oldCopyGoneCause,
  unrecordedOldCopyRemedy,
  untrackedOldCopyNote,
} from '../../old-copy-mismatch.js';
import { isMarkedNameTaken } from '../../../provisioning/name-taken.js';
import { newCopyDeleteAttributes } from '../../recorded-identity-attributes.js';
import { getStackRecords } from '../../stack-records-scope.js';
import { replayStackMask, settledReadersWhy } from '../replay-scope.js';
import { confirmsRemoval, isDeleteHeld, sendGatedDelete } from '../delete-gate.js';
import {
  noteDeletedCopy,
  stillNamingNewCopy,
  warnReaderOfDeletedCopy,
} from '../delete-first-readers.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { protectionRefusalNote } from '../../../provisioning/protection-refusal.js';
import { withNameGenerationReached } from '../../../state/name-generation.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../../utils/pasteable-command.js';
import type { ResourceCreateResult } from '../../../types/resource.js';
import { equalIdNamesSameResource } from '../../type-change-guard.js';
import { isCustomResource } from '../../../provisioning/provider-registry.js';
import { acceptedCreateOnlyDropsEvidence } from '../../../provisioning/property-coverage.js';
import { replacementDeletePolicy } from '../../../provisioning/final-snapshot.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { recordNoEchoAttributeValues } from '../../secret-redaction.js';
import { redactRollbackRecord } from '../replay-secrets.js';
import { withRefreshedObservedBaseline } from '../replay-observed-refresh.js';
import {
  safe,
  throwIfDeleteSkipped,
  rollbackRetainsNewResource,
  retainedSurvivorMessages,
  rollbackFinalSnapshotId,
  refusalPhysicalId,
  refusalResourceType,
  describedPhysicalIdPointer,
  shownLogicalId,
  maskedRollbackEventError,
  retainedSurvivorId,
} from '../messages.js';
import { keptCopyIdentity, UNVERIFIED_COPY_REMEDY } from '../replaced-survivor.js';
import { holdRetainedNewKey } from '../readopt-keep.js';
import { heldCopyRemedy, mergeHolds } from '../credential-hold.js';
import { maskedFailureText } from '../failed-line.js';
import { recordedPropertiesAfterReplayCreate } from '../replay-retry.js';
import { withRegeneratedVersions } from '../replay-props.js';
import { withoutVersionAttestation } from '../../reference-provenance-record.js';
import type { ReplayOpScope } from '../replay-scope.js';
import { noteRecreatedRecord } from '../replay-delete-marks.js';
import { recreatedLinkIdentities } from '../recreated-copy-vouch.js';
import { noteNewCopyKept, noteOldCopyRecreated } from '../reversal-stamp.js';
import { convertDeleteBag } from '../../scalar-coerce.js';
import type { HeldCredentialReaders, SupersededResourceRecord } from '../../../types/state.js';
import {
  canRecordSuperseded,
  supersededHolderOf,
  supersededKeptRemedy,
  supersededWaitsFor,
} from '../../superseded-resources.js';
import { noteRetainedResource } from '../../../provisioning/providers/create-token-ledger.js';
import { embeddedFailureText } from './failures.js';
import type { ReverseReplacementScope } from './scope.js';
import { noteLeftLiveCopy } from '../replay-moved-id-cleanup.js';

export async function finishReverseReplacement(
  s: ReplayOpScope,
  r: ReverseReplacementScope,
  createResult: ResourceCreateResult,
  deletedNewFirst: boolean
): Promise<void> {
  const {
    op,
    stateResources,
    stackName,
    ctx,
    result,
    inlinePolicyWriters,
    afterOp,
    logger,
    secrets,
    opMasker,
    mask,
  } = s;
  const {
    current,
    prev,
    oldType,
    resolvedPrevProps,
    createProvisionedBy,
    resolveNewDeleteRoute,
    newDeleteGuardScope,
    newCopyClaimed,
    createProvider,
    inOriginalPrefix,
  } = r;
  opMasker.addNamed({
    resourceType: oldType,
    properties: resolvedPrevProps,
    logicalId: op.logicalId,
    physicalIds: [createResult.physicalId],
  });
  const equalIdIsSameResource = equalIdNamesSameResource({
    oldType,
    newType: op.resourceType,
    createLayer: createProvisionedBy,
    oldLayer: current.provisionedBy ?? op.provisionedBy,
    oldProperties: prev.properties,
    newProperties: current.properties,
    physicalId: current.physicalId,
  });
  // A name-idempotent create can return the live NEW resource: never delete it, and don't
  // update() it (the property is immutable). Keep its record.
  const adoptedLiveNewResource =
    equalIdIsSameResource &&
    !deletedNewFirst &&
    samePhysicalId(oldType, createResult.physicalId, current.physicalId);
  // Custom resources across a Type change really ran the old handler, so the rebuilt record is the
  // true one.
  const keepLiveRecord =
    adoptedLiveNewResource && oldType === op.resourceType && !isCustomResource(oldType);
  if (adoptedLiveNewResource) {
    const liveShown = refusalPhysicalId(
      mask(String(displayPhysicalId(current.resourceType, current.physicalId)))
    );
    logger.warn(
      `  ⚠ ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}): ` +
        `the re-create returned the LIVE new ` +
        `resource (${liveShown}) instead of re-creating the old ` +
        `one — its ` +
        `Create API is name-idempotent and the new resource still holds the same ` +
        `user-supplied name. Skipping the delete-new step (it would delete that very ` +
        `resource). ` +
        (keepLiveRecord
          ? `The old resource's ORIGINAL properties were NOT re-applied; ` +
            `state keeps the live resource's record, with the failed deploy's properties, so ` +
            safeMsg`${proseQuoted(cdkdRemedy('cdkd deploy'))} re-applies the template's, or rename the resource to make the replacement ` +
            `reversible.`
          : `The old resource's ORIGINAL properties may NOT have been re-applied; ` +
            `state now records the pre-replacement properties, so inspect the drift and ` +
            safeMsg`run ${proseQuoted(cdkdRemedy('cdkd deploy'))} to reconcile, or rename the resource to make the replacement ` +
            `reversible.`) +
        `${describedPhysicalIdPointer(liveShown)}` +
        `\nInspect it with: ${
          pasteableCommand('cdkd drift', [
            { value: stackName, hole: 'stack' },
            { flag: '--stack-region', value: ctx.region, hole: 'region' },
          ]).command
        }`
    );
    result.warnings++;
  }

  // Never carry the deleted copy's attributes, observed data or NoEcho MACs into the record: they
  // would poison GetAtt, drift and the next diff.
  const {
    observedProperties: _staleObserved,
    observedMaskedLeaves: _staleMaskedLeaves,
    noEchoValueMacs: _staleMacs,
    ccReadModelOmittedKeys: _staleReadModelKeys,
    ccUnsetKeysAtCapture: _staleUnsetKeys,
    acceptedRemovedKeys: _staleAcceptedRemovals,
    unreadKeysAtCapture: _staleUnreadKeys,
    lateReadPathsUnsetAtCapture: _staleLateReadPaths,
    undeclaredWrittenKeys: _staleWrittenKeys,
    observedCaptureMissed: _staleCaptureMissed,
    ...prevRecord
  } = prev;
  // Keep the live record (what AWS holds), but with the pre-deploy template fields such as
  // DeletionPolicy.
  if (keepLiveRecord) {
    const {
      deletionPolicy: _failedDeletionPolicy,
      updateReplacePolicy: _failedUpdateReplacePolicy,
      dependencies: _failedDependencies,
      metadata: _failedMetadata,
      constructPath: _failedConstructPath,
      ...live
    } = current;
    stateResources[op.logicalId] = {
      ...live,
      ...(prev.deletionPolicy !== undefined && { deletionPolicy: prev.deletionPolicy }),
      ...(prev.updateReplacePolicy !== undefined && {
        updateReplacePolicy: prev.updateReplacePolicy,
      }),
      ...(prev.dependencies !== undefined && { dependencies: prev.dependencies }),
      ...(prev.metadata !== undefined && { metadata: prev.metadata }),
      ...(prev.constructPath !== undefined && { constructPath: prev.constructPath }),
    };
  }
  // Register the create's NoEcho values as needles before redacting, or its attributes are
  // persisted in the clear.
  const createDeclaredNoEcho = recordNoEchoAttributeValues(
    createResult,
    secrets,
    resolvedPrevProps
  );
  const restoredProperties = recordedPropertiesAfterReplayCreate(prevRecord, createResult);
  if (!keepLiveRecord)
    stateResources[op.logicalId] = redactRollbackRecord(
      {
        ...withNameGenerationReached(prevRecord, op.logicalId, op.nameGeneration),
        physicalId: createResult.physicalId,
        attributes: createResult.attributes ?? {},
        properties: restoredProperties,
        // The create can leave a recorded Cloud Control route.
        ...(prev.provisionedBy && createProvisionedBy && { provisionedBy: createProvisionedBy }),
        acceptedCreateOnlyDrops: acceptedCreateOnlyDropsEvidence(
          restoredProperties,
          oldType,
          createProvisionedBy
        ),
      },
      secrets,
      new Set([ctx.region, stackName]),
      prevRecord.properties,
      prevRecord.attributes
    );
  s.moves?.noteRecreated?.(stateResources, {
    logicalId: op.logicalId,
    fromId: prev.physicalId,
    createdId: createResult.physicalId,
    replacedId: current.physicalId,
    ...recreatedLinkIdentities(oldType, createResult, prev),
  });
  stateResources[op.logicalId] = withRegeneratedVersions(
    withoutVersionAttestation(stateResources[op.logicalId]!),
    s.resolver,
    secrets,
    ctx.region
  );
  // No baseline read for an adopted live resource (it would hide unapplied properties) or when the
  // create declared NoEcho attributes.
  if (!adoptedLiveNewResource && createDeclaredNoEcho === undefined) {
    stateResources[op.logicalId] = await withRefreshedObservedBaseline(
      stateResources[op.logicalId]!,
      {
        provider: createProvider,
        routedTo: createProvisionedBy,
        op: { logicalId: op.logicalId, resourceType: oldType },
        desiredProps: resolvedPrevProps,
        restored: stateResources[op.logicalId]!,
        stateResources,
        secrets,
        noEcho: { substituted: [] },
        mask,
        logger,
        inScope: inOriginalPrefix,
        capture: ctx.captureObservedState,
        otherStacks: ctx.otherStacks,
        publicTokens: new Set([ctx.region, stackName]),
        recreated: true,
      }
    );
  }
  if (!adoptedLiveNewResource) {
    inlinePolicyWriters.record(
      op.logicalId,
      'create',
      stateResources[op.logicalId]!,
      false,
      createProvisionedBy
    );
  }
  // Record the new resource as superseded before a deferred delete, so a killed run leaves it for
  // the next deploy to delete.
  const retained =
    !deletedNewFirst && !adoptedLiveNewResource && rollbackRetainsNewResource(current);
  if (retained || adoptedLiveNewResource) noteNewCopyKept(op);
  if (retained) {
    getStackRecords()?.ccCreateKeys?.retain(op.logicalId, current);
    s.moves?.noteKnown?.(current.physicalId);
    noteLeftLiveCopy(s.movedIdCleanups, op.logicalId, current, 'policy');
  }
  const deferral =
    s.deferral !== undefined &&
    !deletedNewFirst &&
    !adoptedLiveNewResource &&
    !rollbackRetainsNewResource(current)
      ? s.deferral
      : undefined;
  const supersededFinalSnapshot = rollbackFinalSnapshotId(
    op.resourceType,
    current,
    op.provisionedBy
  );
  const supersededPolicy = current.updateReplacePolicy;
  const deletesNew = !retained && !deletedNewFirst && !adoptedLiveNewResource;
  const { verifiable, recorded } = deletesNew
    ? await keptCopyIdentity(ctx, op.resourceType, current.physicalId)
    : { verifiable: false, recorded: {} };
  const superseded: SupersededResourceRecord = {
    logicalId: op.logicalId,
    supersededAt: Date.now(),
    state: current,
    ...recorded,
    ...((supersededPolicy === 'Delete' ||
      supersededPolicy === 'Snapshot' ||
      supersededPolicy === 'RetainExceptOnCreate') && { updateReplacePolicy: supersededPolicy }),
    ...(supersededFinalSnapshot !== undefined && {
      finalSnapshotIdentifier: supersededFinalSnapshot,
    }),
  };
  // On the entry from its first save: a force quit before the deferred keep must still hold it.
  const readersNow = deletesNew ? s.readersOnNewCopy?.(true) : undefined;
  const firstHold = readersNow?.credentialHold?.();
  if (firstHold !== undefined) superseded.heldForCredentialReaders = firstHold;
  // A rotated key a reader may hold is never deleted here; a user owning a kept key is refused
  // before this point when it cannot be recorded, and its provider delete skips it.
  const mustKeep = (readersNow?.settledStarted?.length ?? 0) > 0;
  const hooks = deferral ?? s.movedIdCleanups;
  const canKeep =
    deletesNew && hooks?.onSuperseded !== undefined && canRecordSuperseded(current, {});
  const recordSuperseded = canKeep && verifiable;
  if (recordSuperseded) hooks?.onSuperseded?.(superseded);
  // A Retain-kept key a reader may hold is recorded before the first save persists the re-create.
  const heldLine = retained
    ? await holdRetainedNewKey(ctx, s.readersOnNewCopy?.(true), op.logicalId, current)
    : undefined;
  if (retained) {
    await noteRetainedResource(
      op.resourceType,
      op.logicalId,
      retainedSurvivorId(current, op),
      current.physicalId
    );
  }
  getStackRecords()?.ccCreateKeys?.record(op.logicalId, stateResources[op.logicalId]);
  noteRecreatedRecord(ctx.deleteMarks, op.logicalId);
  noteOldCopyRecreated(op);
  await afterOp?.(op.logicalId);

  const finish = async (): Promise<boolean> => {
    let survivorReason: string | undefined;
    const survivorId = retainedSurvivorId(current, op);
    if (heldLine !== undefined) {
      logger.warn(mask(heldLine));
      result.warnings++;
    } else if (retained) {
      const survivorMessages = retainedSurvivorMessages(
        op.logicalId,
        op.resourceType,
        survivorId === undefined
          ? 'no recorded id'
          : String(displayPhysicalId(current.resourceType, survivorId)),
        `State records the re-created old resource ` +
          `(${displayPhysicalId(prev.resourceType, stateResources[op.logicalId]?.physicalId ?? prev.physicalId)}).`,
        mask
      );
      logger.warn(survivorMessages.warn);
      survivorReason = survivorMessages.reason;
      result.warnings++;
    } else if (!deletedNewFirst && !adoptedLiveNewResource) {
      try {
        const finalSnapshotIdentifier = rollbackFinalSnapshotId(
          op.resourceType,
          current,
          op.provisionedBy
        );
        const deleteNewAfterRecreateRoute = resolveNewDeleteRoute();
        const newDeleteProps = await convertDeleteBag(op.resourceType, current.properties, [
          secrets,
          ctx.logOnlyNeedlesFor?.(op.logicalId),
        ]);
        // The step's save above may not have landed: the marker names the record first.
        const deleteNewAfterRecreate = await sendGatedDelete({
          target: {
            kind: 'new-copy',
            logicalId: op.logicalId,
            physicalId: current.physicalId,
            resourceType: current.resourceType,
            properties: current.properties,
            provisionedBy: current.provisionedBy,
            dependencies: current.dependencies,
          },
          registry: s.movedIdCleanups,
          provider: deleteNewAfterRecreateRoute.provider,
          resourceType: op.resourceType,
          properties: newDeleteProps,
          context: {
            expectedRegion: ctx.region,
            maskStackSecretNames: replayStackMask(s),
            stackHoldersStillAttached: true,
            ...(newCopyClaimed && { inlinePolicyClaimed: newCopyClaimed }),
            ...(finalSnapshotIdentifier !== undefined && { finalSnapshotIdentifier }),
            deletionPolicy: replacementDeletePolicy(current.updateReplacePolicy),
            supersededCopy: true,
            recordedAttributes: newCopyDeleteAttributes(
              op.resourceType,
              current.attributes,
              op.oldDeletedBeforeCreate,
              op.previousState?.attributes
            ),
            recordedCreateOnlyDrops: current.acceptedCreateOnlyDrops,
            recordedNoEchoLeaves: current.noEchoLeaves,
            recordedTypedPayloadLeaves: current.typedPayloadLeaves,
            recordedCustomResourceStackId: current.customResourceStackId,
            ...owedDeleteContext(current),
            maskSecrets: mask,
          },
          printing: s,
          retry: s,
          marks: { marks: ctx.deleteMarks },
        });
        throwIfDeleteSkipped(
          deleteNewAfterRecreate,
          op.logicalId,
          current.physicalId,
          'while deleting the new resource after re-creating the old one',
          newDeleteGuardScope(deleteNewAfterRecreateRoute.provisionedBy)
        );
        ctx.deleteMarks?.settle(op.logicalId);
        if (confirmsRemoval(deleteNewAfterRecreate)) noteDeletedCopy(stateResources, op, 'after');
        // A recorded superseded row settles below with a save that carries this; otherwise save it.
        if (!recordSuperseded) await afterOp?.(op.logicalId);
      } catch (deleteError) {
        const goneCause = oldCopyGoneCause(deleteError, op.resourceType);
        if (goneCause !== undefined) {
          noteDeletedCopy(stateResources, op, 'gone');
          logger.warn(
            mask(
              safeMsg`  ⚠ Rollback: the new ${shownLogicalId(op.logicalId)} ` +
                safeMsg`(${mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}) was not deleted: ` +
                `${goneCause}. ${untrackedOldCopyNote(op.resourceType)}`
            )
          );
          result.warnings++;
        } else {
          if (!recordSuperseded) {
            noteLeftLiveCopy(s.movedIdCleanups, op.logicalId, current, 'unrecorded');
          }
          logger.warn(
            mask(
              `  Rollback: old ${safe(op.logicalId)} re-created, but deleting the new resource ` +
                `(${displaySafe(mask(String(displayPhysicalId(current.resourceType, current.physicalId))))}) failed: ` +
                `${displaySafe(describeAwsFailure(deleteError).detail)}${protectionRefusalNote(deleteError, current.physicalId)}. ` +
                (recordSuperseded
                  ? `${supersededKeptRemedy({ error: deleteError, resourceType: current.resourceType, physicalId: current.physicalId })}.`
                  : `${unrecordedOldCopyRemedy(deleteError, isDeleteHeld(deleteError) ? 'It is no longer tracked in state; delete it manually once nothing uses it' : 'Delete it manually — it is no longer tracked in state')}.`)
            )
          );
          // This reason is persisted: name an AWS failure by its class, not its text.
          const survivorFailure = embeddedFailureText(deleteError).text;
          survivorReason =
            `The replacement's new ${op.resourceType} (${displayPhysicalId(current.resourceType, current.physicalId)}) could not be ` +
            `deleted after the old resource was re-created: ` +
            `${survivorFailure}${survivorFailure.endsWith('.') ? '' : '.'} ` +
            (recordSuperseded
              ? `${isMarkedNameTaken(deleteError) ? '' : 'It is live and still billing; '}${supersededKeptRemedy({ error: deleteError, resourceType: current.resourceType, physicalId: current.physicalId })}.`
              : `${unrecordedOldCopyRemedy(deleteError, 'It is live, still billing, and no longer tracked by cdkd — delete it yourself')}.`);
          result.warnings++;
        }
      }
    }
    const recreatedId = displaySafe(
      mask(String(displayPhysicalId(oldType, createResult.physicalId)))
    );
    logger.info(
      mask(
        adoptedLiveNewResource
          ? `  Rollback: ${safe(op.logicalId)} adopted the live resource (${recreatedId}) ` +
              `— replacement NOT fully reversed (name-idempotent Create API)`
          : `  Rollback: ${safe(op.logicalId)} replacement reversed (old resource re-created as ` +
              `${recreatedId})`
      )
    );
    const survivorProvisionedBy = current.provisionedBy;
    ctx.recordEvent?.({
      eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
      stackName,
      operation: 'UPDATE',
      logicalId: op.logicalId,
      resourceType: op.resourceType,
      ...(op.provisionedBy && { provisionedBy: op.provisionedBy }),
      ...(survivorReason !== undefined && {
        ...(survivorId !== undefined && { physicalId: survivorId }),
        reason: mask(survivorReason),
        ...(survivorProvisionedBy && { provisionedBy: survivorProvisionedBy }),
      }),
      ...(adoptedLiveNewResource && {
        reason: mask(
          `The re-create returned the live new resource instead of re-creating the old one ` +
            `(its Create API is name-idempotent), so the replacement was NOT fully reversed: ` +
            (keepLiveRecord
              ? `the old resource's original properties were not re-applied. State keeps the live ` +
                `resource's record, so ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} re-applies the template's.`
              : `the old resource's original properties may not have been re-applied. Inspect it ` +
                `with ${proseQuoted(cdkdRemedy('cdkd drift'), '`')} and run ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} to reconcile.`)
        ),
      }),
    });
    return survivorReason === undefined;
  };
  let entryRecorded = recordSuperseded;
  const keep = async (
    reason: string,
    held?: HeldCredentialReaders,
    unlistedRemedy?: string
  ): Promise<void> => {
    noteNewCopyKept(op);
    s.moves?.noteKnown?.(current.physicalId);
    if (!entryRecorded) noteLeftLiveCopy(s.movedIdCleanups, op.logicalId, current, 'unrecorded');
    if (held !== undefined) {
      superseded.heldForCredentialReaders = mergeHolds(superseded.heldForCredentialReaders, held);
      // A changed hold is persisted before anything else runs.
      if (recordSuperseded) await afterOp?.(op.logicalId);
    }
    const report = (why: string): void => reportKept(why, unlistedRemedy);
    const release = async (): Promise<void> => {
      if (supersededHolderOf(superseded, stateResources) !== undefined) {
        report('a record of this stack has its physical id');
      } else if (await finish()) await settle();
    };
    if (
      recordSuperseded &&
      superseded.heldForCredentialReaders === undefined &&
      s
        .readersOnNewCopy?.(true)
        .keptUntilCleanup?.({ physicalId: current.physicalId, release, keep: report }) === true
    ) {
      return;
    }
    report(reason);
  };
  const reportKept = (reason: string, unlistedRemedy?: string): void => {
    const keptRemedy =
      entryRecorded && superseded.heldForCredentialReaders !== undefined
        ? heldCopyRemedy(current, superseded.heldForCredentialReaders)
        : recordSuperseded
          ? supersededKeptRemedy('not-sent')
          : (unlistedRemedy ?? UNVERIFIED_COPY_REMEDY);
    logger.warn(
      mask(
        `  Rollback: old ${safe(op.logicalId)} re-created, but the new resource ` +
          `(${displaySafe(mask(String(displayPhysicalId(current.resourceType, current.physicalId))))}) was not deleted: ${reason}. ` +
          `${keptRemedy}.`
      )
    );
    result.warnings++;
    ctx.recordEvent?.({
      eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
      stackName,
      operation: 'UPDATE',
      logicalId: op.logicalId,
      resourceType: op.resourceType,
      ...(current.provisionedBy && { provisionedBy: current.provisionedBy }),
      physicalId: current.physicalId,
      reason: mask(
        `The old resource was re-created; the new one (${displayPhysicalId(current.resourceType, current.physicalId)}) was not deleted: ` +
          `${reason}. ${keptRemedy}.`
      ),
    });
  };
  const settle = async (): Promise<void> => {
    if (!recordSuperseded) return;
    hooks?.onSupersededSettled?.(superseded);
    await afterOp?.(op.logicalId);
  };
  if (deferral !== undefined) {
    logger.info(
      safeMsg`  Rollback: old ${safe(op.logicalId)} re-created first; the new resource ` +
        safeMsg`(${mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}) is deleted once the resources that reference it ` +
        `are reverted`
    );
    deferral.defer(
      async () => {
        let gone = false;
        try {
          const holder = supersededHolderOf(superseded, stateResources);
          if (holder !== undefined) {
            // Listed under a record of another type, it waits for that record to go.
            gone = !recordSuperseded || supersededWaitsFor(superseded, stateResources).length === 0;
            noteNewCopyKept(op);
            logger.warn(
              safeMsg`  Rollback: not deleting the new ${shownLogicalId(op.logicalId)} ` +
                safeMsg`(${mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}): a record of this stack now holds its ` +
                (gone
                  ? safeMsg`physical id. Check it with ${cdkdRemedy('cdkd drift')}.`
                  : `physical id. It stays in state; a later deploy or destroy deletes it once that record is gone.`)
            );
            result.warnings++;
            ctx.recordEvent?.({
              eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
              stackName,
              operation: 'UPDATE',
              logicalId: op.logicalId,
              resourceType: op.resourceType,
              ...(op.provisionedBy && { provisionedBy: op.provisionedBy }),
              reason: mask(
                `The old resource was re-created; the new one (${displayPhysicalId(current.resourceType, current.physicalId)}) was not ` +
                  `deleted because a record of this stack now holds its physical id.`
              ),
            });
            if (!gone) await afterOp?.(op.logicalId);
          } else {
            gone = await finish();
            // A reader whose revert needed the re-create ran between the two steps.
            if (gone) {
              const readers = s.readersOnNewCopy?.(true);
              const lost = new Set(readers?.settledLost ?? []);
              for (const id of stillNamingNewCopy(s, [...(readers?.blocking ?? []), ...lost])) {
                if (
                  warnReaderOfDeletedCopy(id, stateResources, logger, ctx, stackName, lost.has(id))
                ) {
                  result.warnings++;
                }
              }
            }
          }
        } catch (finishError) {
          logger.warn(
            maskedFailureText(
              `  Rollback failed for ${shownLogicalId(op.logicalId)} (UPDATE): `,
              finishError,
              mask
            )
          );
          result.failures++;
          ctx.recordEvent?.({
            eventType: 'ROLLBACK_RESOURCE_FAILED',
            stackName,
            operation: op.changeType,
            logicalId: op.logicalId,
            resourceType: op.resourceType,
            ...(op.provisionedBy && { provisionedBy: op.provisionedBy }),
            error: maskedRollbackEventError(finishError, mask),
          });
        }
        // A failed delete keeps the superseded entry so the next deploy retries it.
        if (gone) await settle();
        return gone;
      },
      canKeep || mustKeep ? keep : undefined,
      (reason, remedy) => keep(reason, undefined, remedy)
    );
    return;
  }
  const leftInUse =
    retained || deletedNewFirst || adoptedLiveNewResource ? undefined : s.readersOnNewCopy?.(true);
  // Readers left on their own new record after a failed or refused revert.
  const leftOnIt = stillNamingNewCopy(s, [
    ...(leftInUse?.blocking ?? []),
    ...(leftInUse?.settledLost ?? []),
  ]);
  const holders = [
    ...new Set([
      ...(leftInUse?.settledOrphaned ?? []),
      ...(leftInUse?.settledStarted ?? []),
      ...(leftInUse?.settledHeldKeys ?? []),
      ...(leftInUse?.settledListed ?? []),
      ...(leftInUse?.settledKept ?? []),
      ...(leftInUse?.settledLeftLive ?? []),
      ...(leftInUse?.settledAttempting ?? []),
      ...(leftInUse?.failedCopies ?? []),
      ...leftOnIt,
    ]),
  ].sort();
  const recordable = leftInUse?.recordSuperseded !== undefined && canRecordSuperseded(current, {});
  if (leftInUse !== undefined && holders.length > 0 && (recordable || mustKeep)) {
    if (recordable && verifiable) {
      leftInUse.recordSuperseded!(superseded);
      entryRecorded = true;
    }
    // Save before anything else runs, so a kill leaves it recorded.
    await afterOp?.(op.logicalId);
    await keep(
      safeMsg`${holders.map(shownLogicalId).join(', ')}, ${settledReadersWhy({ ...leftInUse, settled: holders, failedCopies: [...(leftInUse.failedCopies ?? []), ...leftOnIt.filter((id) => leftInUse.blocking.includes(id))] })}, still ${holders.length === 1 ? 'uses' : 'use'} it`
    );
    return;
  }
  if (await finish()) await settle();
}
