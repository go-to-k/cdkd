import { keptForRevert } from '../kept-members.js';
import { collectingTagSends, type TagSend } from '../../provisioning/tag-sends.js';
import { currentAttemptGuard } from './attempt-guard.js';
import { markRevertedOutputs } from './reverted-outputs.js';
import { readoptVerdict } from './plan/new-copy-readers.js';
import { holdRetainedNewKey, keepRemedy, recordKeep } from './readopt-keep.js';
import { repointBeforeNewCopyDelete } from './readopt-repoint.js';
import { releaseReadoptedNewCopy } from './readopt-release.js';
import { getStackRecords, withReadoptedRecord } from '../stack-records-scope.js';
import { mentionsMask } from '../secret-redaction/recorded-secrecy.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { markRethrownDeleteFailure } from '../../provisioning/protection-refusal.js';
import { ccIdentifierFromSdkRecord } from '../../provisioning/cc-identifier-from-sdk.js';
import { identityWarner } from '../../provisioning/recorded-identity.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { revertUpdatePolicyContext } from '../deploy-engine/update-policy.js';
import { replayStackMask, settledReadersWhy } from './replay-scope.js';
import { confirmsRemoval, sendGatedDelete } from './delete-gate.js';
import { nameGenerationOf, withNameGenerationReached } from '../../state/name-generation.js';
import { replacementDeletePolicy } from '../../provisioning/final-snapshot.js';
import { asIsMessage, displaySafe, safeMsg } from '../../utils/display-safe.js';
import { CdkdError } from '../../utils/error-handler.js';
import {
  STATE_RESOURCES_MALFORMED,
  hasAddressablePhysicalId,
} from '../../state/malformed-resources-bag.js';
import {
  createSecretMasker,
  recordNestedStackParameterExpressions,
  recordNoEchoAttributeValues,
} from '../secret-redaction.js';
import { updatePartialMessage, updatePartialReason } from '../update-outcome.js';
import { redactRollbackRecord } from './replay-secrets.js';
import { deepEqual, movedIdLeftForCleanup } from './plan.js';
import { nothingToRevert, templatePoliciesDiffer, withPreviousPolicies } from './plan/classify.js';
import { noteLeftLiveCopy, queueMovedIdCleanup } from './replay-moved-id-cleanup.js';
import {
  crossRunIdentityBeforeSend,
  crossRunIdentitySkipped,
  skipUnlessCrossRunIdentity,
} from './cross-run-identity-skip.js';
import { crossRunIdentities } from './recreated-copy-vouch.js';
import { noteRevertOnRecreatedCopy } from './cross-run-identity-skip.js';
import {
  movedOffIdAlreadyDeleted,
  movedOffIdWasReused,
  replayMovedIdReadopt,
} from './replay-moved-id-readopt.js';
import type { ResourceState } from '../../types/state.js';
import {
  requireRestorableBaseline,
  replayPrefixScope,
  ABSENT_BASELINE_SKIP_CAUSE,
} from './names.js';
import {
  safe,
  throwIfDeleteSkipped,
  rollbackRetainsNewResource,
  retainedSurvivorMessages,
  rollbackFinalSnapshotId,
  rerunRollbackPhrase,
  recordRollbackSkip,
  rollbackCannotAddress,
  skipUnaddressableReplay,
  shownLogicalId,
  refusalResourceType,
  retainedSurvivorId,
  orphanRemedy,
  ownRemedyError,
  refusalPhysicalId,
  describedPhysicalIdPointer,
  attemptHeldWayOut,
} from './messages.js';
import { refusedHolders, refusedReadersWayOut } from './invalid-refusals.js';
import { markNonRetryable } from '../retryable-errors.js';
import { revertedHow, withMaskedValuesLeft } from './masked-values-left.js';
import { heldRecordOf, journaledPreviousState } from './revision-readers.js';
import {
  resolveReplayProps,
  refuseMaskedReplayBaseline,
  withRegeneratedVersions,
  withUnsentReferences,
} from './replay-props.js';
import { updateWithRollbackRetry, recordAfterRollbackUpdate } from './replay-retry.js';
import { maskRestoredNoEchoRecord, substituteMarkedNoEchoLeaves } from './replay-noecho.js';
import { replayInUpdateRepoint } from './in-update-repoint.js';
import { withRefreshedObservedBaseline } from './replay-observed-refresh.js';
import { putBackAfter, restoredObservedContext } from './replay-put-back.js';
import {
  keepRecordedCcRemovals,
  classifyRevert,
  readOnlyProofReadback,
  refuseKeptPlaintextSecrets,
} from './replay-cc-removal-keep.js';
import {
  earlierValuesOfRefusedRemovals,
  sendEarlierOrKeep,
  withoutValues,
  withValues,
} from './replay-earlier-values.js';
import type { ReplayOpScope } from './replay-scope.js';
import { keptCopyIdentity, UNVERIFIED_COPY_REMEDY } from './replaced-survivor.js';
import { convertDeleteBag } from '../scalar-coerce.js';
import {
  itemsNotReported,
  owedMarks,
  recordedUnsettledValues,
  unsettledContextOf,
  owedDeleteContext,
  unsettledPropertiesOf,
} from '../../state/unsettled-properties.js';
import { keepingCommandMark } from '../../state/nested-child-record.js';
import { withForwardRemovals } from './forward-removals.js';
import { namesToConfirm } from '../confirmed-lists.js';
import { restoredBaseline, withUnprovenUnsettled } from '../unsettled-convergence.js';
import { keepRetainedAccessKeys } from '../stack-access-keys.js';
import { noteDeletedCopy } from './delete-first-readers.js';
import { noteNewCopyKept } from './reversal-stamp.js';
import { followPortMove } from '../../provisioning/db-cluster-member-port.js';

/**
 * No `reason` for a deferred delete that was never sent: a reason on the event marks a survivor
 * record.
 */
export interface ReadoptSurvivor {
  reason?: string;
}

export async function replayReadopt(s: ReplayOpScope, survivor?: ReadoptSurvivor): Promise<void> {
  const { op, stateResources, stackName, ctx, result, inlinePolicyWriters, afterOp, logger, mask } =
    s;
  const oldKind = survivor === undefined ? 'retained' : 'surviving';
  const current = stateResources[op.logicalId]!;
  const prev = journaledPreviousState(op)!;
  // Refuse, not skip, and before the state re-point: this journal op is the only record of the old
  // resource.
  const oldShown = hasAddressablePhysicalId({ physicalId: prev.physicalId })
    ? displaySafe(mask(String(displayPhysicalId(prev.resourceType, prev.physicalId))))
    : 'no recorded id';
  const unprovenCopyRefusal = (reason: string): Error => {
    const remedy = orphanRemedy(op.logicalId, ctx);
    return ownRemedyError(
      markNonRetryable(
        new CdkdError(
          safeMsg`Cannot reverse the replacement of ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}): ` +
            reason +
            ` The ${oldKind} old resource (${oldShown}) is named only by the rollback journal, ` +
            `so the JOURNAL is kept. Check both resources by hand.` +
            (remedy.offered
              ? ` To leave this one as it is, re-run ` +
                `${rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))} with the command below; that ` +
                `also drops the journal's only record of the ${oldKind} old resource ` +
                `(${oldShown}), so note that id first.`
              : ` No repair of the state record makes this op succeed on a re-run.`) +
            remedy.clause +
            remedy.line,
          STATE_RESOURCES_MALFORMED
        )
      )
    );
  };
  const opIdUnusable = op.physicalId !== undefined && !hasAddressablePhysicalId(op);
  if (
    !rollbackRetainsNewResource(current) &&
    rollbackCannotAddress(
      current,
      op.resourceType,
      current.provisionedBy ?? op.provisionedBy,
      current.physicalId
    )
  ) {
    if (opIdUnusable) {
      throw unprovenCopyRefusal(
        `neither its state record nor its rollback journal entry has a non-empty string ` +
          `'physicalId' for the replacement's new resource, so cdkd cannot address that ` +
          `resource in AWS or tell which resource it is, and sent nothing.`
      );
    }
    const target =
      op.physicalId === undefined
        ? undefined
        : refusalPhysicalId(mask(String(displayPhysicalId(op.resourceType, op.physicalId))));
    const repair =
      target === undefined
        ? `Repair the record's 'physicalId' to the id of the replacement's NEW resource ` +
          `(inspect it with ${proseQuoted(cdkdRemedy('cdkd state show'), '`')}): the journal does not record that id, and ` +
          `the re-run DELETES the resource the repaired record names as the new copy, so ` +
          `name the right one. Then re-run ${rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))}.`
        : `Repair the record's 'physicalId' to ${target}, the replacement's new resource the ` +
          `journal records (inspect it with ${proseQuoted(cdkdRemedy('cdkd state show'), '`')}); the re-run deletes it and ` +
          `re-adopts the old one. Any other id stops the revert and drops the journal's only ` +
          `record of the ${oldKind} old resource (${oldShown}). Then re-run ` +
          `${rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))}.` +
          (describedPhysicalIdPointer(target) !== ''
            ? ` That id is left out of the prose above: it is not a plain identifier — read ` +
              `it from the rollback journal.`
            : mentionsMask(target)
              ? ` That id is shown masked — read the full value from the rollback journal.`
              : '');
    throw new CdkdError(
      safeMsg`Cannot reverse the replacement of ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}): ` +
        `its state record has no non-empty string 'physicalId', so cdkd cannot address the new ` +
        `resource in AWS to delete it, and sent nothing. The ${oldKind} old resource ` +
        `(${oldShown}) is named only by the rollback journal, ` +
        `so the JOURNAL is kept. ` +
        repair,
      STATE_RESOURCES_MALFORMED
    );
  }
  if (
    !rollbackRetainsNewResource(current) &&
    opIdUnusable &&
    current.physicalId !== op.physicalId
  ) {
    throw unprovenCopyRefusal(
      `its rollback journal entry has no non-empty string 'physicalId' for the replacement's ` +
        `new resource, so cdkd cannot tell whether the resource state records under this id is ` +
        `that one, and did not delete it; nothing was sent.`
    );
  }
  logger.info(
    `  Rollback: Reversing replacement of ${safe(op.logicalId)} (${safe(op.resourceType)}) — ` +
      `deleting the new resource and re-adopting the ${oldKind} old one ` +
      `(${displaySafe(mask(String(displayPhysicalId(prev.resourceType, prev.physicalId))))})`
  );
  let survivorReason: string | undefined;
  const survivorId = retainedSurvivorId(current, op);
  const retainedReaders = rollbackRetainsNewResource(current)
    ? s.readersOnNewCopy?.(true)
    : undefined;
  const readers = rollbackRetainsNewResource(current) ? undefined : s.readersOnNewCopy?.();
  const settled = readers?.settled ?? [];
  const verdict = readoptVerdict(readers, current);
  const keepAsSuperseded = verdict.kind === 'proceed' && verdict.keptListed;
  const holders = verdict.kind === 'proceed' ? [] : [...verdict.holders];
  if (holders.length > 0) {
    const one = holders.length === 1;
    const orphaned = new Set(readers?.settledOrphaned ?? []);
    const leftByOrphan = holders.filter((id) => orphaned.has(id));
    const { refused, nestedRows, onlyRefused, unrestorable } = refusedHolders(
      stackName,
      ctx.region,
      holders,
      op.logicalId
    );
    // A copy left live untracked has no record: a re-run knows it only by what the journal saved.
    const keptHolders = holders.filter((id) => readers?.settledKept?.includes(id) === true);
    const leftHolders = holders.filter(
      (id) => readers?.settledLeftLive?.includes(id) === true && !keptHolders.includes(id)
    );
    const attemptingHolders = holders.filter(
      (id) => readers?.settledAttempting?.includes(id) === true
    );
    throw markNonRetryable(
      new CdkdError(
        safeMsg`Not re-adopting the ${oldKind} old ${shownLogicalId(op.logicalId)} yet: ` +
          safeMsg`${holders.map(shownLogicalId).join(', ')} did not revert and still ${one ? 'uses' : 'use'} its new resource ` +
          safeMsg`(${mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}), which the re-adopt would delete. ` +
          (leftByOrphan.length > 0
            ? `State and the rollback journal keep the new resource; ` +
              ((readers?.blocking.length ?? 0) > 0
                ? safeMsg`re-running ${rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))} reverts ${readers!.blocking.map(shownLogicalId).join(', ')} first, but `
                : '') +
              safeMsg`${leftByOrphan.map(shownLogicalId).join(', ')} ` +
              `${leftByOrphan.length === 1 ? 'was' : 'were'} left in place by --orphan, which a re-run keeps doing: ` +
              safeMsg`re-run with --orphan for ${shownLogicalId(op.logicalId)} too to keep its new resource.`
            : onlyRefused
              ? `State and the rollback journal keep the new resource.`
              : leftHolders.length > 0 && keptHolders.length === 0
                ? safeMsg`State and the rollback journal keep the new resource; ${leftHolders.map(shownLogicalId).join(', ')}, left in AWS by this rollback without a record, still ${leftHolders.length === 1 ? 'uses' : 'use'} it, so ` +
                  (ctx.nestedChildRevert === true || ctx.nestedChildStack !== undefined
                    ? `re-deploy the top-level stack to re-converge it.`
                    : safeMsg`run ${proseQuoted(cdkdRemedy('cdkd deploy', stackName), '`')} to re-converge it.`)
                : keptHolders.length > 0
                  ? safeMsg`State and the rollback journal keep the new resource; ${keptHolders.map(shownLogicalId).join(', ')} ${keptHolders.length === 1 ? 'stays' : 'stay'} as the deploy left ${keptHolders.length === 1 ? 'it' : 'them'} on every re-run, so ` +
                    (ctx.nestedChildRevert === true || ctx.nestedChildStack !== undefined
                      ? `re-deploy the top-level stack to re-converge it.`
                      : safeMsg`run ${proseQuoted(cdkdRemedy('cdkd deploy', stackName), '`')} to re-converge it.`)
                  : attemptingHolders.length > 0
                    ? `State and the rollback journal keep the new resource. ${attemptHeldWayOut(ctx, stackName, holders, attemptingHolders)}`
                    : `State and the rollback journal keep the new resource; re-running ` +
                      `${rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))} reverts ${one ? 'it' : 'them'} first, then deletes it.`) +
          refusedReadersWayOut(ctx, refused, onlyRefused, nestedRows, unrestorable),
        'ROLLBACK_NEW_COPY_IN_USE'
      )
    );
  }
  // A kept new copy moves the record without a send.
  await currentAttemptGuard()?.admit({
    logicalId: op.logicalId,
    physicalId: current.physicalId,
    resourceType: current.resourceType,
    kind: 'move',
  });
  if (keepAsSuperseded && readers !== undefined) {
    noteNewCopyKept(op);
    // A new copy the re-adopt keeps live is no re-create's (#9435).
    s.moves?.noteKnown?.(current.physicalId);
    const { verifiable, recorded } = await keptCopyIdentity(
      ctx,
      current.resourceType ?? op.resourceType,
      current.physicalId
    );
    const entry = verifiable ? recordKeep(readers, op.logicalId, current, recorded) : undefined;
    const held = entry?.heldForCredentialReaders;
    const usedBy = safeMsg`${settled.map(shownLogicalId).join(', ')}, ${settledReadersWhy(readers)}, still ${settled.length === 1 ? 'uses' : 'use'} it`;
    const report = (why: string): void => {
      logger.warn(
        safeMsg`  Rollback: re-adopting the ${oldKind} old ${shownLogicalId(op.logicalId)} and keeping its new resource ` +
          safeMsg`(${mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}): ` +
          safeMsg`${asIsMessage(why)}. ` +
          safeMsg`${asIsMessage(keepRemedy(held, verifiable, current))}`
      );
      result.warnings++;
    };
    const untilCleanup =
      entry !== undefined &&
      held === undefined &&
      readers.keptUntilCleanup?.({
        physicalId: current.physicalId,
        release: () => releaseReadoptedNewCopy(s, current, entry, report),
        keep: report,
      }) === true;
    if (!untilCleanup) report(usedBy);
    if (!verifiable) {
      // Unlisted, the kept copy reads what no record shows.
      noteLeftLiveCopy(s.movedIdCleanups, op.logicalId, current, 'unrecorded');
      survivorReason =
        `The new resource (${displayPhysicalId(current.resourceType, current.physicalId)}) was kept: ` +
        `${UNVERIFIED_COPY_REMEDY}.`;
    }
  } else if (rollbackRetainsNewResource(current)) {
    s.moves?.noteKnown?.(current.physicalId);
    noteLeftLiveCopy(s.movedIdCleanups, op.logicalId, current, 'policy');
    await keepRetainedAccessKeys(op.resourceType, op.logicalId, survivorId, current.physicalId);
    getStackRecords()?.ccCreateKeys?.retain(op.logicalId, current);
    const heldLine = await holdRetainedNewKey(ctx, retainedReaders, op.logicalId, current);
    if (heldLine !== undefined) {
      logger.warn(mask(heldLine));
      result.warnings++;
    } else {
      // `UpdateReplacePolicy: Retain` on the NEW copy governs this delete: CloudFormation reports
      // DELETE_SKIPPED and orphans it.
      const survivorMessages = retainedSurvivorMessages(
        op.logicalId,
        op.resourceType,
        survivorId === undefined
          ? 'no recorded id'
          : String(displayPhysicalId(current.resourceType, survivorId)),
        `State is restored to the old resource (${displayPhysicalId(prev.resourceType, prev.physicalId)}).`,
        mask
      );
      logger.warn(survivorMessages.warn);
      survivorReason = survivorMessages.reason;
      result.warnings++;
    }
  } else {
    // Resolve inside this arm: `getProviderFor` throws for unroutable types, and the retain arm
    // needs no provider.
    const { provider: newDeleteProvider, provisionedBy: newDeleteVia } =
      ctx.providerRegistry.getProviderFor({
        resourceType: op.resourceType,
        provisionedBy: current.provisionedBy ?? op.provisionedBy,
      });
    const finalSnapshotIdentifier = rollbackFinalSnapshotId(
      op.resourceType,
      current,
      op.provisionedBy
    );
    const readoptClaimed = inlinePolicyWriters.claimedFor(
      op.resourceType,
      op.logicalId,
      stateResources
    );
    const readoptDeleteProps = await convertDeleteBag(
      op.resourceType,
      current.properties,
      [s.secrets, ctx.logOnlyNeedlesFor?.(op.logicalId)],
      current
    );
    const repoint = await repointBeforeNewCopyDelete(s, current, prev, {
      inlinePolicyClaimed: readoptClaimed,
      finalSnapshotIdentifier,
    });
    let removed = false;
    try {
      // Without a re-point save that throws, the marker save is the one that must land first.
      const readoptDelete = await withReadoptedRecord(op.logicalId, prev, () =>
        sendGatedDelete({
          target: {
            kind: 'readopt',
            logicalId: op.logicalId,
            physicalId: current.physicalId,
            resourceType: current.resourceType,
            properties: current.properties,
            provisionedBy: current.provisionedBy,
            dependencies: current.dependencies,
          },
          registry: s.movedIdCleanups,
          provider: newDeleteProvider,
          resourceType: op.resourceType,
          properties: readoptDeleteProps,
          context: {
            expectedRegion: ctx.region,
            maskStackSecretNames: replayStackMask(s),
            stackHoldersStillAttached: true,
            ...(readoptClaimed && { inlinePolicyClaimed: readoptClaimed }),
            ...(finalSnapshotIdentifier !== undefined && { finalSnapshotIdentifier }),
            deletionPolicy: replacementDeletePolicy(current.updateReplacePolicy),
            recordedAttributes: current.attributes,
            recordedCreateOnlyDrops: current.acceptedCreateOnlyDrops,
            recordedNoEchoLeaves: current.noEchoLeaves,
            recordedTypedPayloadLeaves: current.typedPayloadLeaves,
            recordedCustomResourceStackId: current.customResourceStackId,
            ...owedDeleteContext(current),
            maskSecrets: mask,
          },
          printing: s,
          retry: s,
          marks: { marks: repoint?.saved === true ? undefined : ctx.deleteMarks },
          beforeSend: () => ctx.noteSending?.(op.logicalId),
        })
      ).catch((error: unknown) => {
        throw markRethrownDeleteFailure(error, current.physicalId);
      });
      // Must precede the final state re-point, or a skipped delete leaves both resources alive with
      // state naming only the old one.
      throwIfDeleteSkipped(
        readoptDelete,
        op.logicalId,
        current.physicalId,
        `while reversing its replacement (re-adopting the ${oldKind} old resource)`,
        {
          ctx,
          stackName,
          resourceType: op.resourceType,
          provisionedBy: newDeleteVia,
          mask,
        }
      );
      removed = confirmsRemoval(readoptDelete);
    } catch (error) {
      await repoint?.undo(error);
      throw error;
    }
    repoint?.settle();
    if (removed) noteDeletedCopy(stateResources, op, 'readopt');
  }
  stateResources[op.logicalId] = withNameGenerationReached(prev, op.logicalId, op.nameGeneration);
  getStackRecords()?.ccCreateKeys?.record(op.logicalId, stateResources[op.logicalId]);
  logger.info(`  Rollback: ${safe(op.logicalId)} restored to the ${oldKind} old resource`);
  await afterOp?.(op.logicalId);
  const survivorProvisionedBy = current.provisionedBy;
  ctx.recordEvent?.({
    eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
    stackName,
    operation: 'UPDATE',
    logicalId: op.logicalId,
    resourceType: op.resourceType,
    ...(op.provisionedBy && { provisionedBy: op.provisionedBy }),
    ...(survivorReason === undefined &&
      survivor?.reason !== undefined && { reason: mask(survivor.reason) }),
    ...(survivorReason !== undefined && {
      ...(survivorId !== undefined && { physicalId: survivorId }),
      reason: mask(
        survivor?.reason === undefined ? survivorReason : `${survivorReason}; ${survivor.reason}`
      ),
      // Must come after the `op.provisionedBy` spread: the survivor's layer overrides it.
      ...(survivorProvisionedBy && { provisionedBy: survivorProvisionedBy }),
    }),
  });
  return;
}

export async function replayRevert(s: ReplayOpScope): Promise<void> {
  const {
    op,
    stateResources,
    stackName,
    ctx,
    resolver,
    inlinePolicyWriters,
    afterOp,
    isInterrupted,
    logger,
    secrets,
    opMasker,
    mask,
  } = s;
  if (!op.previousState) {
    logger.warn(`  Rollback: Cannot restore ${safe(op.logicalId)} — no previous state available`);
    recordRollbackSkip(
      s,
      op,
      'No previous state is recorded for it, so there is nothing to restore it to.'
    );
    return;
  }
  const previousState = op.previousState;
  const current = stateResources[op.logicalId];
  if (!current) {
    logger.warn(
      `  Rollback: Cannot restore ${safe(op.logicalId)} — resource not found in current state`
    );
    recordRollbackSkip(
      s,
      op,
      'The resource is not in the current state, so the rollback had nothing to restore.'
    );
    return;
  }
  if (
    !requireRestorableBaseline(previousState.properties, logger, {
      logicalId: op.logicalId,
      consequence:
        'be applied as a complete desired state: a patch provider removes every property, and an SDK provider may reset a subset or replace the resource',
      remedy: `Re-run ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} to re-converge it.`,
      retry: `re-running ${rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))} retries this op`,
    })
  ) {
    recordRollbackSkip(s, op, ABSENT_BASELINE_SKIP_CAUSE);
    return;
  }
  if (rollbackCannotAddress(current, op.resourceType, op.provisionedBy, current.physicalId)) {
    skipUnaddressableReplay(s, logger, op, 'restore');
    return;
  }
  if (movedIdLeftForCleanup(op)) {
    if (!movedOffIdAlreadyDeleted(s, previousState) && !movedOffIdWasReused(s, previousState)) {
      await replayMovedIdReadopt(s, current);
      return;
    }
    if (nothingToRevert(op, current)) {
      if (templatePoliciesDiffer(current, previousState)) {
        stateResources[op.logicalId] = withPreviousPolicies(current, previousState);
        await afterOp?.(op.logicalId);
      }
      logger.debug(safeMsg`  Rollback: ${shownLogicalId(op.logicalId)} already reverted, skipping`);
      return;
    }
  }
  const { provider, provisionedBy: revertVia } = ctx.providerRegistry.getProviderFor({
    resourceType: op.resourceType,
    provisionedBy: op.provisionedBy,
  });
  const keptWarnings: string[] = [];
  const kept: string[] = [];
  const readbackKept: string[] = [];
  const viaCloudControl = revertVia !== 'sdk';
  const earlier = await earlierValuesOfRefusedRemovals({
    provider,
    logicalId: op.logicalId,
    resourceType: op.resourceType,
    restored: previousState,
    current,
    removedFrom: current.properties,
    revertVia,
  });
  const target = withValues(previousState, earlier);
  const classified = classifyRevert({
    resourceType: op.resourceType,
    restored: target,
    current,
    viaCloudControl,
  });
  const sending = keepRecordedCcRemovals({
    held: kept,
    readbackHeld: readbackKept,
    logicalId: op.logicalId,
    resourceType: op.resourceType,
    restored: target,
    current,
    warn: (message) => keptWarnings.push(message),
    viaCloudControl,
    classified,
    readOnlyProof: await readOnlyProofReadback(
      provider,
      op,
      current.physicalId,
      target,
      classified.readOnlyCandidates,
      mask
    ),
  });
  let restored = withoutValues(sending, earlier);
  const converge = withForwardRemovals(
    unsettledContextOf(current, restored),
    restored,
    current.properties,
    revertVia,
    (name) =>
      ctx.ownsEveryAttempt?.(op.logicalId) === true &&
      (!unsettledPropertiesOf(current).has(name) ||
        Object.hasOwn(op.forwardUnsettledValues ?? {}, name))
  );
  const noEcho = await substituteMarkedNoEchoLeaves({
    desired: await resolveReplayProps(
      sending.properties,
      resolver,
      secrets,
      ctx,
      op.logicalId,
      sending
    ),
    baseline: sending,
    live: current,
    logicalId: op.logicalId,
    ctx,
    secrets,
    routedVia: [op.provisionedBy, revertVia],
    stateResources,
    stackName,
  });
  const resolvedProps = noEcho.desired;
  refuseMaskedReplayBaseline(resolvedProps, op.logicalId, noEcho.inert);
  const currentProps = await withUnsentReferences(
    op.resourceType,
    noEcho.onPreviousSide(
      await resolveReplayProps(current.properties, resolver, secrets, ctx, op.logicalId, current)
    ),
    resolvedProps,
    { previous: current.properties, restored: sending.properties }
  );
  // Desired side only (the other is a different generation), from the journaled record; never gate
  // on `isKnownSecretExpression`.
  recordNestedStackParameterExpressions(
    secrets,
    op.resourceType,
    resolvedProps,
    restored.properties,
    'state-derived'
  );
  opMasker.addNamed({
    resourceType: op.resourceType,
    properties: resolvedProps,
    logicalId: op.logicalId,
    physicalIds: [restored.physicalId],
  });
  opMasker.addNamed({
    resourceType: op.resourceType,
    properties: currentProps,
    logicalId: op.logicalId,
    physicalIds: [current.physicalId],
  });
  refuseKeptPlaintextSecrets(resolvedProps, readbackKept, mask, op.logicalId);
  logger.info(
    `  Rollback: Restoring ${safe(op.logicalId)} (${safe(op.resourceType)}) to previous state`
  );
  for (const message of keptWarnings) logger.warn(mask(message));
  const warnKept = (message: string): void => {
    if (!keptWarnings.includes(message)) logger.warn(mask(message));
  };
  const revertClaimed = inlinePolicyWriters.claimedFor(
    op.resourceType,
    op.logicalId,
    stateResources
  );
  // IAM Role/ManagedPolicy `update()` re-derives the name and REPLACES on mismatch, so use the
  // prefix setting that derives this id.
  const inOriginalPrefix = replayPrefixScope(
    {
      resourceType: op.resourceType,
      properties: resolvedProps,
      logicalId: op.logicalId,
      physicalId: current.physicalId,
      via: revertVia,
      nameGeneration: nameGenerationOf(current, op.logicalId),
    },
    logger,
    mask,
    false
  );
  // A Cloud Control revert over an SDK-owned record must be addressed by the Cloud Control
  // identifier.
  const revertAddressedId =
    revertVia === 'cc-api' && current.provisionedBy !== 'cc-api'
      ? await ccIdentifierFromSdkRecord(current)
      : current.physicalId;
  const owed = owedMarks();
  let keptRecord: typeof restored | undefined;
  const inUpdate = replayInUpdateRepoint({
    ...{ logicalId: op.logicalId, stateResources, current, restored: () => keptRecord ?? restored },
    ...{ ctx, hooks: s.movedIdCleanups, afterOp, secrets, stackName },
    inlinePolicyClaimed: revertClaimed,
  });
  const tagSends: TagSend[] = [];
  const sendRevert = (desired: Record<string, unknown>) =>
    inOriginalPrefix(() =>
      collectingTagSends(tagSends, () =>
        updateWithRollbackRetry(
          provider,
          [
            op.logicalId,
            revertAddressedId,
            op.resourceType,
            desired,
            // Previous side is deliberately unguarded: a malformed one only under-supplies keys, and
            // guarding would refuse viable rollbacks.
            currentProps ?? {},
            // Never set `desiredFromAwsReadback`: this bag is a recorded template, and the flag would
            // delete live configuration.
            {
              maskSecrets: createSecretMasker(secrets),
              maskStackSecretNames: replayStackMask(s),
              expectedRegion: ctx.region,
              replayingState: true,
              markAttempted: owed.markAttempted,
              ...inUpdate.hooks,
              ...restoredObservedContext(restored),
              ...(kept.length > 0 && { replayKeptProperties: new Set(kept) }),
              recordedAttributes: current.attributes,
              recordedCreateOnlyDrops: current.acceptedCreateOnlyDrops,
              ...(revertClaimed && { inlinePolicyClaimed: revertClaimed }),
              // What either record names unsettled is converged against AWS, since the record built
              // below clears it.
              ...converge,
              unsettledRecordedValues: recordedUnsettledValues(current.properties, converge.unsettledProperties, current.awsReadRecordedKeys), // prettier-ignore
              unsettledForwardValues: op.forwardUnsettledValues,
              typedPayloadLeaves: restored.typedPayloadLeaves,
              previousTypedPayloadLeaves: current.typedPayloadLeaves,
              recordedCustomResourceStackId: current.customResourceStackId,
              ...revertUpdatePolicyContext(op.updatePolicy),
            },
          ],
          op.logicalId,
          logger,
          isInterrupted,
          secrets,
          mask,
          ctx.logOnlyNeedlesFor?.(op.logicalId),
          false,
          countedRead
        )
      )
    );
  // Only an earlier run's re-create made this copy: send each attempt only while AWS answers its
  // identity.
  const identityRead = crossRunIdentityBeforeSend(s, current.physicalId);
  let sends = 0;
  const countedRead =
    identityRead &&
    (async () => {
      await identityRead();
      sends++;
    });
  // The put-back's read refusing leaves the revert landed, but the copy is no longer ours.
  let putBackSkipped = false;
  const putBackRead =
    countedRead &&
    (() =>
      countedRead().catch((error: unknown) => {
        putBackSkipped ||= crossRunIdentitySkipped(error);
        throw error;
      }));
  // Before the unsettled mark is saved too: a skip that sent nothing leaves nothing to resend.
  if (identityRead !== undefined && (await skipUnlessCrossRunIdentity(s, current.physicalId))) {
    // The segment's saves mark every revert's keys until it settles: not this one's.
    await ctx.afterSkip?.(op.logicalId, false);
    return;
  }
  // Before the revert is marked sent: a hold sends nothing.
  await currentAttemptGuard()?.admit({
    logicalId: op.logicalId,
    physicalId: current.physicalId,
    resourceType: current.resourceType,
    properties: [current.properties],
    kind: 'update',
  });
  await ctx.beforeRevert?.(op.logicalId);
  const reverted = await sendEarlierOrKeep({
    ...{ logicalId: op.logicalId, resourceType: op.resourceType, earlier },
    ...{ desired: resolvedProps, record: restored },
    ...{ isInterrupted, mask, logger },
    send: inUpdate.repoint.around(sendRevert),
    keep: (record) =>
      (keptRecord = keepRecordedCcRemovals({
        ...{ logicalId: op.logicalId, resourceType: op.resourceType, restored: record, current },
        ...{ held: kept, viaCloudControl, warn: warnKept },
      })),
  }).catch(async (error: unknown) => {
    stateResources[op.logicalId] = owed.keptOn(stateResources[op.logicalId]!);
    if (!crossRunIdentitySkipped(error)) throw error;
    // An earlier attempt may have landed: save what it owes. None did: withdraw the marks, which
    // would make the next deploy send them to another owner's resource.
    await ctx.afterSkip?.(op.logicalId, sends > 0);
    return undefined;
  });
  if (reverted === undefined) return;
  const { result: revertResult, desired: desiredProps } = reverted;
  restored = reverted.record;
  // A copy only an earlier run re-created keeps the identity its create returned, not the old one's.
  if (crossRunIdentities(op.logicalId, current.physicalId) !== undefined) {
    restored = onRecordedCopy(restored, current, undefined);
  }
  // `NoEcho` returned attributes must become needles BEFORE the redaction below, or they persist
  // in the clear.
  if (revertResult) recordNoEchoAttributeValues(revertResult, secrets, desiredProps);
  // The update went to the record's id: the forward left the old id live, or a reversal of this
  // replay re-created the copy the record names, whose identity is that copy's (#9435).
  const restoreBase = movedIdLeftForCleanup(op)
    ? { ...restored, physicalId: current.physicalId }
    : typeof op.physicalId === 'string' && current.physicalId !== op.physicalId
      ? onRecordedCopy(restored, current, answeredMove(revertResult, revertAddressedId))
      : restored;
  const revertedRecord = withRegeneratedVersions(
    recordAfterRollbackUpdate(
      markRevertedOutputs(ctx, op.logicalId, keepingCommandMark(current, restoreBase), current),
      revertResult,
      identityWarner(logger, mask, op),
      { held: heldRecordOf(op) ?? previousState, sent: desiredProps }
    ),
    resolver,
    secrets,
    ctx.region
  );
  const refreshed = await withRefreshedObservedBaseline(revertedRecord, {
    provider,
    routedTo: revertVia,
    providerRegistry: ctx.providerRegistry,
    op,
    tagSends,
    leftOut: revertResult?.leftOutProperties,
    desiredProps: reverted.template,
    sentBeside: reverted.beside,
    restored: restoreBase,
    stateResources,
    secrets,
    noEcho,
    mask,
    logger,
    inScope: inOriginalPrefix,
    capture: ctx.captureObservedState,
    otherStacks: ctx.otherStacks,
    publicTokens: new Set([ctx.region, stackName]),
    ...putBackAfter(revertResult, {
      provider,
      op,
      physicalId: revertAddressedId,
      forwardProps: currentProps,
      applied: true,
      restored,
      current,
      maskStackSecretNames: replayStackMask(s),
      shared: {
        ...(revertClaimed && { inlinePolicyClaimed: revertClaimed }),
        ...(kept.length > 0 && { replayKeptProperties: new Set(kept) }),
      },
      ctx,
      isInterrupted,
      secrets,
      mask,
      inScope: inOriginalPrefix,
      beforeSend: putBackRead,
    }),
  });
  // A put-back refused by the identity read read the baseline from a copy that is not ours.
  stateResources[op.logicalId] = maskRestoredNoEchoRecord(
    redactRollbackRecord(
      putBackSkipped ? revertedRecord : refreshed,
      secrets,
      new Set([ctx.region, stackName]),
      restored.properties,
      restored.attributes
    ),
    restoreBase,
    noEcho.substituted
  );
  stateResources[op.logicalId] = await withUnprovenUnsettled(
    stateResources[op.logicalId]!,
    {
      provider,
      logicalId: op.logicalId,
      physicalId: stateResources[op.logicalId]!.physicalId,
      resourceType: op.resourceType,
      recordedProperties: current.properties ?? {},
      names: namesToConfirm(
        new Set([...(converge.unsettledProperties ?? []), ...reverted.unproven]),
        revertResult
      ),
      desired: desiredProps,
      ...(converge.unsettledItems !== undefined && {
        attemptedItems: itemsNotReported(converge.unsettledItems, revertResult),
      }),
      restoredObserved: restored.observedProperties,
      keptMembers: keptForRevert(revertResult?.keptMembers, desiredProps, op.previousState),
      baseline: restoredBaseline(op.previousState!, desiredProps),
      heldNames: revertResult?.heldNames,
      forwardProperties: current.properties,
    },
    (message) => logger.warn(mask(message))
  );
  const left = { op, current, noEcho, stateResources, stackName, ctx };
  stateResources[op.logicalId] = withMaskedValuesLeft(stateResources[op.logicalId]!, left);
  noteRevertOnRecreatedCopy(op, current, s.moves);
  followPortMove(stateResources, op.logicalId, current);
  getStackRecords()?.ccCreateKeys?.record(op.logicalId, stateResources[op.logicalId]);
  // This run's revert left the previous copy on a moved or answered id: an older op on the
  // previous id owns it (#9435).
  const revertedId = stateResources[op.logicalId]?.physicalId;
  if (typeof revertedId === 'string' && revertedId !== previousState.physicalId) {
    s.moves?.noteOwned?.(op.logicalId, previousState.physicalId, revertedId);
  }
  // The copy the revert moved the record off is kept or cleaned up, never a re-create's.
  if (typeof revertedId === 'string' && revertedId !== current.physicalId) {
    s.moves?.noteKnown?.(current.physicalId);
  }
  await queueMovedIdCleanup(s.movedIdCleanups, s, op, current, revertResult, {
    provider,
    provisionedBy: revertVia,
    secrets,
  });
  if (updatePartialReason(revertResult) === undefined) {
    inlinePolicyWriters.record(
      op.logicalId,
      'update',
      stateResources[op.logicalId]!,
      !deepEqual(restored.properties?.['Policies'], current.properties?.['Policies']),
      revertVia
    );
  }
  const rollbackPartial = updatePartialReason(revertResult);
  if (putBackSkipped) {
    // The skip's warning is the op's line.
  } else if (rollbackPartial !== undefined) {
    // Keep the mask: `updatePartialMessage` renders provider-authored prose about a bag this
    // replay resolved to plaintext.
    logger.warn(
      mask(`  Rollback: ${safe(op.logicalId)} restored, ${updatePartialMessage(rollbackPartial)}`)
    );
  } else {
    logger.info(`  Rollback: ${safe(op.logicalId)} restored ${revertedHow(op)}`);
  }
  await afterOp?.(op.logicalId);
  // The skip is the op's recorded outcome.
  if (putBackSkipped) return;
  ctx.recordEvent?.({
    eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
    stackName,
    operation: 'UPDATE',
    logicalId: op.logicalId,
    resourceType: op.resourceType,
    ...(op.provisionedBy && { provisionedBy: op.provisionedBy }),
    ...(rollbackPartial !== undefined && {
      reason: mask(rollbackPartial),
    }),
  });
  return;
}

/** An in-place update that answered another id than the one it was sent moved the resource. */
function answeredMove(
  result: { physicalId?: unknown } | undefined,
  addressed: string
): string | undefined {
  return typeof result?.physicalId === 'string' &&
    result.physicalId !== '' &&
    result.physicalId !== addressed
    ? result.physicalId
    : undefined;
}

export function onRecordedCopy(
  restored: ResourceState,
  current: ResourceState,
  answered: string | undefined
): ResourceState {
  const {
    attributes: _journaled,
    nameGeneration: _generation,
    nameGenerationHigh: _high,
    ...rest
  } = restored;
  return {
    ...rest,
    physicalId: answered ?? current.physicalId,
    ...(current.attributes !== undefined && { attributes: current.attributes }),
    ...(current.nameGeneration !== undefined && { nameGeneration: current.nameGeneration }),
    ...(current.nameGenerationHigh !== undefined && {
      nameGenerationHigh: current.nameGenerationHigh,
    }),
  };
}
