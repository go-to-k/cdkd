import { HELD_COPY_REMEDY } from './credential-hold.js';
import { getStackRecords } from '../stack-records-scope.js';
import { mentionsMask } from '../secret-redaction/recorded-secrecy.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { markRethrownDeleteFailure } from '../../provisioning/protection-refusal.js';
import { ccIdentifierFromSdkRecord } from '../../provisioning/cc-identifier-from-sdk.js';
import { identityWarner } from '../../provisioning/recorded-identity.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { revertUpdatePolicyContext } from '../deploy-engine/update-policy.js';
import { replayStackMask, settledReadersWhy, withReplayDeletePrinting } from './replay-scope.js';
import { nameGenerationOf, withNameGenerationReached } from '../../state/name-generation.js';
import { replacementDeletePolicy } from '../../provisioning/final-snapshot.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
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
import { queueMovedIdCleanup } from './replay-moved-id-cleanup.js';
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
} from './messages.js';
import { refusedHolders, refusedReadersWayOut } from './invalid-refusals.js';
import { markNonRetryable } from '../retryable-errors.js';
import { journaledPreviousState } from './revision-readers.js';
import { canRecordSuperseded } from '../superseded-resources.js';
import { resolveReplayProps, refuseMaskedReplayBaseline } from './replay-props.js';
import {
  deleteWithRollbackRetry,
  updateWithRollbackRetry,
  recordAfterRollbackUpdate,
} from './replay-retry.js';
import { maskRestoredNoEchoRecord, substituteMarkedNoEchoLeaves } from './replay-noecho.js';
import { withRefreshedObservedBaseline } from './replay-observed-refresh.js';
import {
  keepRecordedCcRemovals,
  classifyRevert,
  readOnlyProofReadback,
  refuseKeptPlaintextSecrets,
} from './replay-cc-removal-keep.js';
import type { ReplayOpScope } from './replay-scope.js';
import { keptCopyIdentity, UNVERIFIED_COPY_REMEDY } from './replaced-survivor.js';
import { convertDeleteBag } from '../scalar-coerce.js';
import { recordedUnsettledValues, unsettledContextOf } from '../../state/unsettled-properties.js';
import { withForwardRemovals } from './forward-removals.js';
import { withUnprovenUnsettled } from '../unsettled-convergence.js';

/**
 * How the reverse replacement hands this arm an old resource that survived
 * an unconfirmed delete (go-to-k/cdkd#2631) rather than a retained one:
 * `reason` is recorded on the success event, the one channel that outlives
 * the terminal, so `cdkd events` keeps the "check it with cdkd drift" advice.
 * A survivor with no `reason` (a delete deferred to the cleanup phase and
 * never sent, go-to-k/cdkd#6374) has no advice to keep: its event carries
 * none, since a reason there marks a survivor record.
 */
export interface ReadoptSurvivor {
  reason?: string;
}

/**
 * `replaySingle`'s 'reverse-replacement-readopt' arm (#4426), and the reverse
 * replacement's for an old resource that survived its delete (#2631).
 */
export async function replayReadopt(s: ReplayOpScope, survivor?: ReadoptSurvivor): Promise<void> {
  const { op, stateResources, stackName, ctx, result, inlinePolicyWriters, afterOp, logger, mask } =
    s;
  // Replacement rollback whose OLD physical resource still exists: orphaned
  // under UpdateReplacePolicy: Retain (issue #1199), or left by a delete AWS
  // refused (`survivor`, #2631). Delete the NEW resource and point state back
  // at the old one — no re-create needed. The messages call the old resource
  // what it is: "retained" or "surviving".
  const oldKind = survivor === undefined ? 'retained' : 'surviving';
  const current = stateResources[op.logicalId]!;
  // go-to-k/cdkd#7746: as journaled: a re-adopt sends AWS nothing, so the
  // record keeps what the old copy holds, for the sweep to move.
  const prev = journaledPreviousState(op)!;
  // go-to-k/cdkd#4628: the delete below addresses the NEW resource by the
  // record's id. Not on the `Retain` arm, which sends nothing. Above the
  // announcement, and above the state re-point: a skipped delete must not
  // leave state naming the old resource while the new one is still alive.
  // REFUSED rather than skipped, unlike the other arms: the retained old
  // resource is named only by this journal op, which a skip would pop. The
  // remedy depends on the op's id: absent or usable, a record repaired to it
  // re-adopts on the re-run; present but unusable, no repair can prove which
  // resource is the new copy (the re-run would meet the refusal below), so it
  // gets that refusal's remedy directly.
  const oldShown = hasAddressablePhysicalId({ physicalId: prev.physicalId })
    ? displaySafe(mask(String(displayPhysicalId(prev.resourceType, prev.physicalId))))
    : 'no recorded id';
  /**
   * A refusal whose remedy is a manual check, or `--orphan` (which pops the
   * segment and with it the retained old resource's only record). Its own
   * lines (`ownRemedyError`): every value in it is masked or described here,
   * and the pasteable `--orphan` command is its last line.
   */
  const unprovenCopyRefusal = (reason: string): Error => {
    const remedy = orphanRemedy(op.logicalId, ctx);
    return ownRemedyError(
      markNonRetryable(
        new CdkdError(
          // Described when not plain: the message names `cdkd` commands
          // (go-to-k/cdkd#4214).
          safeMsg`Cannot reverse the replacement of ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}): ` +
            reason +
            ` The ${oldKind} old resource (${oldShown}) is named only by the rollback journal, ` +
            `so the JOURNAL is kept. Check both resources by hand.` +
            (remedy.offered
              ? ` To leave this one as it is, re-run ` +
                `${rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))} with the command below; that ` +
                `also drops the journal's only record of the ${oldKind} old resource ` +
                `(${oldShown}), so note that id first.`
              : // A nested child's revert: no state repair makes this op's re-run
                // succeed, whatever the clause below says about re-running.
                ` No repair of the state record makes this op succeed on a re-run.`) +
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
    // The repair must name the replacement's NEW copy: the re-run deletes the
    // resource the repaired record names. With the op's id usable, any other
    // value is a mismatch on the re-run, which pops the segment; so the target
    // is printed (masked, and shown only when plain: the line names a command).
    // With no op id, nothing checks the repair, so the message says so.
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
          // Only the journal holds it: the state record is the damaged one.
          (describedPhysicalIdPointer(target) !== ''
            ? ` That id is left out of the prose above: it is not a plain identifier — read ` +
              `it from the rollback journal.`
            : mentionsMask(target)
              ? ` That id is shown masked — read the full value from the rollback journal.`
              : '');
    throw new CdkdError(
      // Described when not plain: the message names `cdkd` commands
      // (go-to-k/cdkd#4214). The old id is masked here and again by the
      // shared catch.
      safeMsg`Cannot reverse the replacement of ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}): ` +
        `its state record has no non-empty string 'physicalId', so cdkd cannot address the new ` +
        `resource in AWS to delete it, and sent nothing. The ${oldKind} old resource ` +
        `(${oldShown}) is named only by the rollback journal, ` +
        `so the JOURNAL is kept. ` +
        repair,
      STATE_RESOURCES_MALFORMED
    );
  }
  // go-to-k/cdkd#4628: the journaled op names the replacement's new copy by an
  // id that cannot name a resource, so nothing proves the record's resource IS
  // that copy -- it may be a later attempt's. Not deleted on that guess; not
  // skipped either, which would pop the only record of the retained old
  // resource. The `Retain` arm deletes nothing and names the record's id as the
  // survivor, so it proceeds. An ABSENT op id is the pre-#4628 reading
  // (unrecorded), unchanged.
  if (
    !rollbackRetainsNewResource(current) &&
    opIdUnusable &&
    // The same value on both sides is the op's own record, as on `main`
    // (an exempt nested-stack row; any other is refused by the guard above).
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
  /**
   * Set when this arm ORPHANS the replacement's new copy. Read at the
   * `ROLLBACK_RESOURCE_SUCCEEDED` event below, which is the only channel
   * that OUTLIVES the terminal (security review of issue #2598): a
   * rollback runs during an already-failing deploy, often non-TTY with
   * the log truncated or discarded, so a `logger.warn` is the least
   * likely thing the user still has. Without this the survivor's id dies
   * with the terminal -- `cdkd events` shows a clean success and state
   * names only the OLD resource, while a live, billing, untracked copy
   * remains. `Retain` is precisely the marker users put on data-bearing
   * resources, so that is the worst population to lose the id for. A
   * `survivor`'s own reason rides the same field (#2631).
   *
   * Same shape as the `rollbackPartial` survivor record ~700 lines down
   * and as the deploy engine's `RESOURCE_SKIPPED` twin.
   */
  let survivorReason: string | undefined;
  // go-to-k/cdkd#4628: the record's id may be unaddressable here.
  const survivorId = retainedSurvivorId(current, op);
  // go-to-k/cdkd#7724: a resource whose revert failed in this replay still
  // uses the new copy, so deleting it would leave that resource on a copy AWS
  // no longer holds. Nothing is sent and nothing re-pointed: state and the
  // journal keep the new copy (the op fails, so its segment stays), and the
  // re-run that reverts those resources deletes it then. One a later attempt
  // owns (a settled skip, which no re-run reverts) keeps it too, without a
  // failure: recorded as superseded (the next deploy deletes it once nothing
  // uses it) while state goes back to the old copy; with no superseded
  // record to write, the op fails as above.
  const readers = rollbackRetainsNewResource(current) ? undefined : s.readersOnNewCopy?.();
  const settled = readers?.settled ?? [];
  const keepAsSuperseded =
    readers !== undefined &&
    readers.blocking.length === 0 &&
    settled.length > 0 &&
    readers.recordSuperseded !== undefined &&
    canRecordSuperseded(current, {});
  const holders =
    readers === undefined ? [] : [...readers.blocking, ...(keepAsSuperseded ? [] : settled)];
  if (holders.length > 0) {
    const one = holders.length === 1;
    // go-to-k/cdkd#8469: a reader `--orphan` left in place is never reverted
    // by a re-run, so the remedy names the flags, not the re-run.
    const orphaned = new Set(readers?.settledOrphaned ?? []);
    const leftByOrphan = holders.filter((id) => orphaned.has(id));
    // go-to-k/cdkd#8470: as `replayDelete`'s keep, for a reader AWS refused as invalid.
    const { refused, nestedRows, onlyRefused, unrestorable } = refusedHolders(
      stackName,
      ctx.region,
      holders,
      op.logicalId
    );
    const credential = new Set([
      ...(readers?.settledLanded ?? []),
      ...(readers?.settledUnconfirmed ?? []),
    ]);
    if (readers !== undefined && holders.every((id) => credential.has(id))) {
      throw markNonRetryable(
        new CdkdError(
          safeMsg`Not re-adopting the ${oldKind} old ${shownLogicalId(op.logicalId)}: ` +
            safeMsg`${holders.map(shownLogicalId).join(', ')}, ${settledReadersWhy({ ...readers, settled: holders })}, ` +
            safeMsg`still ${one ? 'uses' : 'use'} its new resource (${mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}), which the re-adopt would delete. ` +
            safeMsg`State and the rollback journal keep the new resource; re-run with --orphan for ${shownLogicalId(op.logicalId)} to keep it.`,
          'ROLLBACK_NEW_COPY_IN_USE'
        )
      );
    }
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
              : `State and the rollback journal keep the new resource; re-running ` +
                `${rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))} reverts ${one ? 'it' : 'them'} first, then deletes it.`) +
          refusedReadersWayOut(ctx, refused, onlyRefused, nestedRows, unrestorable),
        'ROLLBACK_NEW_COPY_IN_USE'
      )
    );
  }
  if (keepAsSuperseded) {
    const { verifiable, recorded } = await keptCopyIdentity(
      ctx,
      current.resourceType ?? op.resourceType,
      current.physicalId
    );
    const held = verifiable ? readers.credentialHold?.() : undefined;
    if (verifiable) {
      readers.recordSuperseded!({
        logicalId: op.logicalId,
        supersededAt: Date.now(),
        state: current,
        ...recorded,
        ...(held !== undefined && { heldForCredentialReaders: held }),
      });
    }
    logger.warn(
      safeMsg`  Rollback: re-adopting the ${oldKind} old ${shownLogicalId(op.logicalId)} and keeping its new resource ` +
        safeMsg`(${mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}): ` +
        safeMsg`${settled.map(shownLogicalId).join(', ')}, ${settledReadersWhy(readers)}, still ${settled.length === 1 ? 'uses' : 'use'} it. ` +
        (held !== undefined
          ? safeMsg`${HELD_COPY_REMEDY}.`
          : verifiable
            ? safeMsg`It is recorded as superseded; the next ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} deletes it once nothing uses it.`
            : safeMsg`${UNVERIFIED_COPY_REMEDY}.`)
    );
    // Nothing else outlives the terminal to name it.
    if (!verifiable) {
      survivorReason =
        `The new resource (${displayPhysicalId(current.resourceType, current.physicalId)}) was kept: ` +
        `${UNVERIFIED_COPY_REMEDY}.`;
    }
    result.warnings++;
  } else if (rollbackRetainsNewResource(current)) {
    getStackRecords()?.ccCreateKeys?.retain(op.logicalId, current);
    // On the classifier's route (`reverse-replacement-readopt`) this is
    // the always-case (review of issue #2598): `oldResourceRetained` is
    // set only when the TEMPLATE being applied declared
    // `UpdateReplacePolicy: Retain`, and the SAME template read
    // populates the new record through `extractTemplateAttributes`, so
    // `current` carries `Retain` too and the new copy is kept, as
    // CloudFormation does (the A/B's `DELETE_SKIPPED` rows). The `else`
    // below is ROUTINE since #2631: a survivor of an unconfirmed delete
    // reaches this arm whatever the new record's policy, and deletes the
    // new copy there. (A hand-edited state file reaches it too.)
    //
    // Issue #2598: the NEW copy declares `UpdateReplacePolicy: Retain`,
    // which the A/B on {@link rollbackRetainsNewResource} measured as
    // the attribute governing this very delete. CloudFormation reports
    // `DELETE_SKIPPED` here and orphans the copy out of the stack; cdkd
    // does the same, and the state re-point below leaves nothing naming
    // it. Warned rather than logged at info: the outcome is a live,
    // untracked, billing resource, the same class as the deploy engine's
    // `Retain` survivor warning.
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
  } else {
    // Resolved INSIDE this arm (review of issue #2598): the retain arm
    // above issues no AWS call at all, and `getProviderFor` THROWS for a
    // type the rollback command's registry cannot route (an
    // `--allow-unsupported-types` type, say). Hoisted, a readopt that
    // deletes nothing could fail on a lookup it never needed.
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
    // go-to-k/cdkd#4225: as on the reverse replacement's deletes below.
    const readoptClaimed = inlinePolicyWriters.claimedFor(
      op.resourceType,
      op.logicalId,
      stateResources
    );
    // go-to-k/cdkd#8038: the record in its schema's scalar types, a copy
    // under the op's masker bags; the record stays as written.
    const readoptDeleteProps = await convertDeleteBag(
      op.resourceType,
      current.properties,
      [s.secrets, ctx.logOnlyNeedlesFor?.(op.logicalId)],
      current
    );
    // go-to-k/cdkd#7532: retried as the deploy's delete is.
    const sendReadoptDelete = () =>
      withReplayDeletePrinting(s, () =>
        newDeleteProvider.delete(
          op.logicalId,
          current.physicalId,
          op.resourceType,
          readoptDeleteProps,
          {
            expectedRegion: ctx.region,
            maskStackSecretNames: replayStackMask(s), // #6772: printing only
            // go-to-k/cdkd#6770 / #6808: the new copy is the rolled-back run's,
            // so the holders the records or journal name are that run's.
            stackHoldersStillAttached: true,
            ...(readoptClaimed && { inlinePolicyClaimed: readoptClaimed }),
            ...(finalSnapshotIdentifier !== undefined && { finalSnapshotIdentifier }),
            // Issue #4029: the NEW copy's UpdateReplacePolicy governs.
            deletionPolicy: replacementDeletePolicy(current.updateReplacePolicy),
            recordedAttributes: current.attributes,
            recordedCreateOnlyDrops: current.acceptedCreateOnlyDrops,
            // go-to-k/cdkd#4043: where the record holds a NoEcho mask.
            recordedNoEchoLeaves: current.noEchoLeaves,
            // go-to-k/cdkd#6309: a custom resource's Delete payload types.
            recordedTypedPayloadLeaves: current.typedPayloadLeaves,
            recordedCustomResourceStackId: current.customResourceStackId, // #7400
            // go-to-k/cdkd#2007: the op's mask, the failed deploy's bag included.
            maskSecrets: mask,
          }
        )
      );
    // go-to-k/cdkd#8636: marked, for `rollbackFailedLine`'s protection clause.
    const readoptDelete = await deleteWithRollbackRetry(
      newDeleteProvider,
      sendReadoptDelete,
      op.logicalId,
      s
    ).catch((error: unknown) => {
      throw markRethrownDeleteFailure(error, current.physicalId);
    });
    // Issue #1762: BEFORE the state re-point, so a skip cannot leave
    // state naming the OLD resource while the NEW one is still
    // alive — two live resources with state describing one. The `Retain`
    // arm above reaches that same shape DELIBERATELY, which is why it
    // announces it rather than failing the op.
    throwIfDeleteSkipped(
      readoptDelete,
      op.logicalId,
      current.physicalId,
      `while reversing its replacement (re-adopting the ${oldKind} old resource)`,
      {
        ctx,
        stackName,
        resourceType: op.resourceType,
        // The layer the delete was routed to; a legacy record names none.
        provisionedBy: newDeleteVia,
        mask,
      }
    );
  }
  // go-to-k/cdkd#5064 phase 2: the copy this re-adopt drops held the
  // generation the replacement reached, so the next one goes past it.
  stateResources[op.logicalId] = withNameGenerationReached(prev, op.logicalId, op.nameGeneration);
  getStackRecords()?.ccCreateKeys?.record(op.logicalId, stateResources[op.logicalId]);
  logger.info(`  Rollback: ${safe(op.logicalId)} restored to the ${oldKind} old resource`);
  await afterOp?.(op.logicalId);
  // The SURVIVOR's routing layer, which is NOT the op's. Follow-up to
  // the security review of issue #2598: the layer field sitting beside
  // `physicalId` is what tells a cleanup pass WHICH API manages that id,
  // so shipping the id with a possibly-wrong layer beside it partly
  // defeats the fix -- a consumer reading the pair could dispatch the
  // wrong provider at a live, untracked resource. Before that fix these
  // events named no resource at all, so the mislabel was inert; the id
  // is what makes it bite. The deploy engine's `RESOURCE_SKIPPED` twin
  // snapshots the survivor's layer for exactly this reason.
  //
  // NO `?? op.provisionedBy` here, and that absence is deliberate: an
  // earlier revision had one and it was DEAD. When the record carries no
  // layer (a pre-v7 record) this override simply does not fire, and the
  // unconditional `op.provisionedBy` spread below already put the op's
  // layer on the event -- which is the right answer for that case and
  // the exact behaviour the fallback was written to produce. Measured:
  // deleting the `??` changed no emitted value, so nothing could ever
  // fence it. Pinned by the pre-v7 case, which fences the SPREAD.
  const survivorProvisionedBy = current.provisionedBy;
  ctx.recordEvent?.({
    eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
    stackName,
    operation: 'UPDATE',
    logicalId: op.logicalId,
    resourceType: op.resourceType,
    ...(op.provisionedBy && { provisionedBy: op.provisionedBy }),
    // The mask on `reason` below is a BELT here, and no case can tell it
    // apart: `retainedSurvivorMessages` already masked the survivor's id
    // and clause with the op's masker (issue #4037), which on this arm
    // carries no plaintext but does carry the ids of a record whose name
    // is still a `{{resolve:...}}` reference. Kept so the two twin event
    // sites stay literally identical.
    //
    // BOTH fields, and both gated on there actually BEING a survivor:
    // with no retention this event describes a completed revert, and a
    // `physicalId` here would then name the resource this rollback just
    // DELETED. The id rides as a FIELD, not only inside `reason` -- a
    // `--json` consumer should not have to parse prose, and it is the
    // one datum a cleanup pass needs. Masked because the record is
    // durable, the same reason the survivor record below masks.
    // go-to-k/cdkd#2631: a survivor's re-adopt records its reason alone when
    // the new copy was deleted (no survivor id rides then: that id was
    // deleted), and beside the retained copy's reason otherwise.
    ...(survivorReason === undefined &&
      survivor?.reason !== undefined && { reason: mask(survivor.reason) }),
    ...(survivorReason !== undefined && {
      ...(survivorId !== undefined && { physicalId: survivorId }),
      reason: mask(
        survivor?.reason === undefined ? survivorReason : `${survivorReason}; ${survivor.reason}`
      ),
      // Overrides the op's layer spread above -- a later spread wins.
      // Gated with the other two, deliberately: on a non-retain revert
      // this event describes the OP, and the op's layer is correct there.
      ...(survivorProvisionedBy && { provisionedBy: survivorProvisionedBy }),
    }),
  });
  return;
}

/** `replaySingle`'s 'revert' arm (#4426). */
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
  // Bound before the retry closure below: the narrowing from the guard
  // above does not survive into a deferred callback.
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
  // Issue #3203, BEFORE the `Restoring ...` line below: announcing a
  // restore and then refusing it reads as a failure mid-flight. The
  // desired-side `?? {}` further down is now DEAD AT RUNTIME --
  // `resolveReplayProps` returns `undefined` only for an absent bag,
  // which this rejects -- and is kept because that function's DECLARED
  // return type is unconditionally `| undefined`, so narrowing its
  // ARGUMENT says nothing about its result. (The first spelling of this
  // comment blamed the property access not narrowing; the review
  // measured that against tsc and it is false.)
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
  // go-to-k/cdkd#4628: the update below addresses AWS by the record's id.
  // Above the announcement, as the baseline guard is.
  if (rollbackCannotAddress(current, op.resourceType, op.provisionedBy, current.physicalId)) {
    skipUnaddressableReplay(s, logger, op, 'restore');
    return;
  }
  // Route via the provider that owns the resource right now per state.
  const { provider, provisionedBy: revertVia } = ctx.providerRegistry.getProviderFor({
    resourceType: op.resourceType,
    provisionedBy: op.provisionedBy,
  });
  // go-to-k/cdkd#8039: a removal AWS cannot apply is not sent; the record
  // restored below keeps the value the forward op recorded. Warned after the
  // `Restoring ...` line, once nothing below has refused.
  const keptWarnings: string[] = [];
  const kept: string[] = [];
  const readbackKept: string[] = [];
  const viaCloudControl = revertVia !== 'sdk';
  const classified = classifyRevert({
    resourceType: op.resourceType,
    restored: previousState,
    current,
    viaCloudControl,
  });
  const restored = keepRecordedCcRemovals({
    held: kept,
    readbackHeld: readbackKept,
    logicalId: op.logicalId,
    resourceType: op.resourceType,
    restored: previousState,
    current,
    warn: (message) => keptWarnings.push(message),
    viaCloudControl,
    classified,
    // go-to-k/cdkd#8811: a read-only block the forward record cannot prove.
    readOnlyProof: await readOnlyProofReadback(
      provider,
      op,
      current.physicalId,
      previousState,
      classified.readOnlyCandidates,
      mask
    ),
  });
  // go-to-k/cdkd#5380, #8493: what either record names unsettled, plus what
  // the forward update removed on a Cloud Control revert, is converged.
  const converge = withForwardRemovals(
    unsettledContextOf(current, restored),
    restored,
    current.properties,
    revertVia
  );
  // Re-resolve the redacted secret expressions in BOTH sides of the diff
  // to the concrete secret for the provider call (GHSA fix): a patch-based
  // provider diffs previous-vs-desired, so an unresolved expression on
  // either side would either replay the literal string or wrongly compute a
  // no-op. `secrets` (hoisted to the top of this function) captures
  // plaintext->expression to redact the record AND to mask every log site
  // downstream, the shared catch included.
  // go-to-k/cdkd#4043 Phase C: a leaf the baseline holds as `***` because a
  // NoEcho source served it is read back from AWS and left as AWS holds it;
  // an unreadable one refuses here, before anything is sent.
  const noEcho = await substituteMarkedNoEchoLeaves({
    desired: await resolveReplayProps(
      restored.properties,
      resolver,
      secrets,
      ctx,
      op.logicalId,
      restored
    ),
    baseline: restored,
    live: current,
    logicalId: op.logicalId,
    ctx,
    secrets,
    routedVia: [op.provisionedBy, revertVia],
    stateResources,
    stackName,
  });
  const desiredProps = noEcho.desired;
  // Issue #2274: the DESIRED side only — that is the bag `update()`
  // writes. `currentProps` below becomes `previousProperties`, where a
  // masked response identifier must also be refused before announcing the update.
  refuseMaskedReplayBaseline(desiredProps, op.logicalId, noEcho.inert);
  const currentProps = noEcho.onPreviousSide(
    await resolveReplayProps(current.properties, resolver, secrets, ctx, op.logicalId, current)
  );
  // Issue #2291, the UPDATE twin of the reverse-replacement re-create
  // arm's recording, whose note says why a CHILD engine seeded from this
  // bag needs the per-parameter table. Since issue #3754 no child engine
  // is built on THIS arm: the `update()` below passes `replayingState`,
  // so a nested-stack row returns through `NestedStackProvider`'s
  // journal-replay arm, which seeds nothing from this bag.
  //
  // The call stays anyway, for two reasons. It still writes any carried
  // framed value into `secrets` (the recorder's frame carry in
  // `secret-redaction.ts`), which `redactRollbackRecord` reads for THIS
  // row's own record. And it keeps the arm correct should an update ever
  // reach `runChildDeploy` again without `replayingState`. The notes
  // below describe what it records for a child engine that reads it.
  //
  // THE SOURCE IS THE JOURNAL, not the child's template. The journaled
  // record is the UNCOLLAPSED one -- since issue #1904 each of its leaves
  // holds its OWN `{{resolve:...}}` token -- which is exactly what the
  // position pass needs, and it is also the bag `resolveReplayProps` just
  // produced this resolved side FROM.
  //
  // `STATE_DERIVED_RULES`, not the recorder's `TEMPLATE_DERIVED_RULES`
  // default: the source is a persisted record, so it holds no PUBLIC
  // `ssm:` reference (a `String` parameter is stored resolved), and it IS
  // the same generation the bag was resolved from one statement earlier.
  // That is the identical pairing `redactRollbackRecord` makes for the
  // record it positions.
  //
  // THE FIRST HALF OF THAT PREMISE HAS A DOCUMENTED CARVE-OUT, and saying
  // it unqualified -- as this note first did -- restates something
  // `PathSourceRules`' own doc contradicts: `cdkd import` WARNS and
  // persists the RAW template intrinsic, so a public `ssm:` expression CAN
  // sit in a record's `properties`. Measured in review: the POSITION
  // pass certifies such a token here and refuses it under
  // `TEMPLATE_DERIVED_RULES`. Since issue #3090 the recorder no longer
  // RECORDS it either way -- its refusal 5 asks the pass's pair table,
  // which a public token (resolved as public, never paired) is not in --
  // so the child's leaf falls to the value scan. The cost before that
  // was bounded to the issue #1901 class (a spurious UPDATE, never a
  // disclosure: a reference either way); what remains is the ordinary
  // value-scan answer, and every replay of an imported stack's nested
  // parameters still runs.
  //
  // The WRONG fix, ruled out explicitly: do NOT gate this on
  // `isKnownSecretExpression`. That reopens refusal 2b's hole, where an
  // `ssm` reference whose verdict is unpinned falls to the value scan and
  // the losing parameter is recorded against the SIBLING's expression.
  //
  // ONLY THE DESIRED SIDE. The other bag each arm resolves (`currentProps`
  // / `attemptedProps`) is a DIFFERENT generation, and
  // `NestedStackProvider` forwards only `properties` -- the desired side --
  // as the child's `Parameters`. Recording both would POISON every
  // parameter name whose expression changed between the two generations,
  // which refuses the very population this exists to serve.
  recordNestedStackParameterExpressions(
    secrets,
    op.resourceType,
    desiredProps,
    restored.properties,
    'state-derived'
  );
  // Issue #4037: both sides are PLAINTEXT now; each name derives its own
  // record's id.
  opMasker.addNamed({
    resourceType: op.resourceType,
    properties: desiredProps,
    logicalId: op.logicalId,
    physicalIds: [restored.physicalId],
  });
  opMasker.addNamed({
    resourceType: op.resourceType,
    properties: currentProps,
    logicalId: op.logicalId,
    physicalIds: [current.physicalId],
  });
  // go-to-k/cdkd#8811: a block kept on a read-back's proof is refused if the
  // full masker shows it holds a secret, as the failed-op arm refuses.
  refuseKeptPlaintextSecrets(desiredProps, readbackKept, mask, op.logicalId);
  // Announced only once nothing above refused (go-to-k/cdkd#3203's rule):
  // the NoEcho readback, the masked-baseline refusal and the kept-secret
  // refusal (go-to-k/cdkd#8811) run first, and the masker is full.
  logger.info(
    `  Rollback: Restoring ${safe(op.logicalId)} (${safe(op.resourceType)}) to previous state`
  );
  for (const message of keptWarnings) logger.warn(mask(message));
  // go-to-k/cdkd#4225: an `AWS::IAM::Policy` revert keeps a name a
  // completed revert of this replay has put back on a principal.
  const revertClaimed = inlinePolicyWriters.claimedFor(
    op.resourceType,
    op.logicalId,
    stateResources
  );
  // Issue #4024: an IAM Role / ManagedPolicy `update()` re-derives the
  // name and REPLACES the resource when it differs from the physical id,
  // so the revert runs under the prefix setting that derives THIS id.
  const inOriginalPrefix = replayPrefixScope(
    {
      resourceType: op.resourceType,
      properties: desiredProps,
      logicalId: op.logicalId,
      physicalId: current.physicalId,
      via: revertVia,
      nameGeneration: nameGenerationOf(current, op.logicalId),
    },
    logger,
    mask,
    false
  );
  // See {@link updateWithRollbackRetry} for why this is not a bare
  // `provider.update()` and not a bare `withRetry` either.
  // go-to-k/cdkd#6976: a revert routed to Cloud Control over a record its
  // SDK provider still owns (the forward update that moved it failed) is
  // addressed by the Cloud Control identifier, as the forward update was.
  const revertAddressedId =
    revertVia === 'cc-api' && current.provisionedBy !== 'cc-api'
      ? await ccIdentifierFromSdkRecord(current)
      : current.physicalId;
  const revertResult = await inOriginalPrefix(() =>
    updateWithRollbackRetry(
      provider,
      [
        op.logicalId,
        revertAddressedId,
        op.resourceType,
        desiredProps ?? {},
        // The PREVIOUS side is deliberately NOT guarded by issue #3203's
        // check, and that is a recorded decision rather than an oversight
        // the review had to infer. A malformed `current.properties` reaches
        // the provider here verbatim, but it cannot strip a real property,
        // and the reason is the OPPOSITE of what an earlier spelling of
        // this comment said (it claimed no `remove` is derived from the
        // previous side -- false: `JsonPatchGenerator.generatePatch` walks
        // `Object.keys(previousProperties)` and every `remove` comes from
        // exactly there). A malformed previous side can only UNDER-supply
        // keys: `{}` yields no removes at all and turns the whole desired
        // bag into `add`s, while a string or an array yields only junk
        // numeric keys that name no live property. So the failure mode is a
        // wrong patch, never a stripped resource -- and guarding it would
        // refuse rollbacks that can still succeed. go-to-k/cdkd#3211 owns
        // the malformed-state-record class this belongs to.
        currentProps ?? {},
        // Issue #1932 item 3: the UPDATE twin of the re-create arms above.
        // No `desiredFromAwsReadback` — this bag is `previousState.properties`,
        // a TEMPLATE recorded earlier, and setting that flag here would delete
        // a live configuration on rollback (see `UpdateContext`'s own doc).
        //
        // `replayingState` (issue #3141) says the OTHER thing, and the two
        // are not interchangeable: this bag IS a cdkd state record, so a
        // provider refusal written for a bad TEMPLATE has no template-side
        // remedy here and must downgrade to whatever the binary that WROTE
        // the record did. It is the UPDATE twin of
        // `REPLAYING_STATE_CREATE_CONTEXT` above — same arm of the same
        // rollback, one taking `create()` and one `update()` — and until it
        // existed the `update()` half simply could not be told apart from a
        // template deploy (`logs-loggroup-provider.ts` carried the accepted
        // residual that named this issue).
        //
        // `expectedRegion` (issue #2301 item 1): the same `ctx.region` this
        // executor already puts on every `DeleteContext` it builds. This arm
        // is addressed BY `current.physicalId`, read out of the state record
        // being reverted, so it carries the same wrong-region hazard.
        //
        // `recordedAttributes` (issue #4051): the identity evidence of
        // the record `current.physicalId` came from.
        {
          maskSecrets: createSecretMasker(secrets),
          maskStackSecretNames: replayStackMask(s), // #6772: printing only
          expectedRegion: ctx.region,
          replayingState: true,
          // go-to-k/cdkd#6519: the snapshot of the record being restored.
          restoredObservedProperties: restored.observedProperties,
          ...(kept.length > 0 && { replayKeptProperties: new Set(kept) }),
          recordedAttributes: current.attributes,
          recordedCreateOnlyDrops: current.acceptedCreateOnlyDrops,
          ...(revertClaimed && { inlinePolicyClaimed: revertClaimed }),
          // go-to-k/cdkd#5380: what either record names unsettled is
          // converged against AWS, since the record built below clears it.
          ...converge,
          // go-to-k/cdkd#8724, #8726: the forward update's values, for nested removals.
          unsettledRecordedValues: recordedUnsettledValues(current.properties, converge.unsettledProperties, current.awsReadRecordedKeys), // prettier-ignore
          unsettledForwardValues: op.forwardUnsettledValues,
          // go-to-k/cdkd#6309: each side typed by the record that wrote it.
          typedPayloadLeaves: restored.typedPayloadLeaves,
          previousTypedPayloadLeaves: current.typedPayloadLeaves,
          // go-to-k/cdkd#7400: the StackId the live resource was created with.
          recordedCustomResourceStackId: current.customResourceStackId,
          // go-to-k/cdkd#6457: the rollout the forward update honored under
          // `--update-policy`, minus what CloudFormation ignores on a rollback.
          ...revertUpdatePolicyContext(op.updatePolicy),
        },
      ],
      op.logicalId,
      logger,
      isInterrupted,
      secrets,
      mask,
      ctx.logOnlyNeedlesFor?.(op.logicalId)
    )
  );
  // go-to-k/cdkd#4434: the record now takes the attributes `update()` returned,
  // so a `NoEcho` declaration on them (a custom resource's response, a nested
  // stack's masked outputs) must become needles BEFORE the redaction below,
  // exactly as the deploy engine registers them — or they persist in the clear.
  if (revertResult) recordNoEchoAttributeValues(revertResult, secrets, desiredProps);
  // go-to-k/cdkd#6120: the forward moved the resource to a new id and left
  // the old one live, so the update above went to the NEW id; an answer that
  // keeps that id records it, rather than the old one the record restores.
  const restoreBase = movedIdLeftForCleanup(op)
    ? { ...restored, physicalId: current.physicalId }
    : restored;
  // go-to-k/cdkd#6655: a recorded identity id is kept; another one answered is warned.
  const revertedRecord = recordAfterRollbackUpdate(
    restoreBase,
    revertResult,
    identityWarner(logger, mask, op)
  );
  stateResources[op.logicalId] = maskRestoredNoEchoRecord(
    redactRollbackRecord(
      // go-to-k/cdkd#6526: the baseline re-read, as a deploy's update takes it.
      await withRefreshedObservedBaseline(revertedRecord, {
        provider,
        routedTo: revertVia,
        op,
        desiredProps,
        restored: restoreBase,
        stateResources,
        secrets,
        noEcho,
        mask,
        logger,
        inScope: inOriginalPrefix,
        capture: ctx.captureObservedState,
        publicTokens: new Set([ctx.region, stackName]),
      }),
      secrets,
      new Set([ctx.region, stackName]),
      restored.properties,
      restored.attributes
    ),
    restoreBase,
    noEcho.substituted
  );
  // go-to-k/cdkd#5487: a name either record carried unsettled is settled only
  // on proof (AWS no longer changing it and holding the restored value).
  stateResources[op.logicalId] = await withUnprovenUnsettled(
    stateResources[op.logicalId]!,
    {
      provider,
      logicalId: op.logicalId,
      physicalId: stateResources[op.logicalId]!.physicalId, // #8695: the id the revert left
      resourceType: op.resourceType,
      recordedProperties: current.properties ?? {},
      names: converge.unsettledProperties ?? new Set(),
      desired: desiredProps ?? {},
      ...(converge.unsettledItems !== undefined && {
        attemptedItems: converge.unsettledItems,
      }),
      // go-to-k/cdkd#8464: the snapshot the revert may have sent from, and
      // what the forward update sent.
      restoredObserved: restored.observedProperties,
      forwardProperties: current.properties,
    },
    (message) => logger.warn(mask(message))
  );
  // go-to-k/cdkd#6120: the provider moved the resource off the id the update
  // was sent to and left that id live: it is deleted once the rollback
  // completes, as CloudFormation's rollback cleanup phase deletes it.
  getStackRecords()?.ccCreateKeys?.record(op.logicalId, stateResources[op.logicalId]);
  queueMovedIdCleanup(s.movedIdCleanups, s, op, current, revertResult, {
    provider,
    provisionedBy: revertVia,
    secrets,
  });
  // go-to-k/cdkd#4225: a PARTIAL revert is no completed writer, as on
  // the deploy side.
  if (updatePartialReason(revertResult) === undefined) {
    inlinePolicyWriters.record(
      op.logicalId,
      'update',
      stateResources[op.logicalId]!,
      !deepEqual(restored.properties?.['Policies'], current.properties?.['Policies']),
      revertVia
    );
  }
  // Issue #1819: the rollback restored the resource, but the provider may
  // have left something behind (a replacement whose old resource
  // survives). Saying "restored successfully" over that is the same
  // silence the channel exists to end — and a rollback is exactly when a
  // user is least able to go looking for an untracked resource.
  const rollbackPartial = updatePartialReason(revertResult);
  if (rollbackPartial !== undefined) {
    // Issue #2038: `updatePartialMessage` renders PROVIDER-authored prose
    // about a bag this replay resolved to plaintext — the same site
    // `drift.ts` masks on its own revert path.
    logger.warn(
      mask(`  Rollback: ${safe(op.logicalId)} restored, ${updatePartialMessage(rollbackPartial)}`)
    );
    // Deliberately NOT `result.warnings++`, matching this file's own
    // precedent for the stateful reverse-replacement advisory: warnings
    // map to `PartialFailureError` and exit 2, and the rollback op ITSELF
    // succeeded -- the resource is back at its previous state. Reporting
    // a fully-successful rollback as "skipped/unrecoverable" would be
    // false, and inventing an exit-code rule here for "left something
    // behind" is the decision issue #1960 exists to make across deploy
    // and rollback together. The survivor is still announced on the warn
    // line and, unlike a log line, durably on the event below.
  } else {
    logger.info(`  Rollback: ${safe(op.logicalId)} restored successfully`);
  }
  await afterOp?.(op.logicalId);
  ctx.recordEvent?.({
    eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
    stackName,
    operation: 'UPDATE',
    logicalId: op.logicalId,
    resourceType: op.resourceType,
    ...(op.provisionedBy && { provisionedBy: op.provisionedBy }),
    // Carry the survivor into the DURABLE record. A rollback runs during
    // an already-failing deploy, so a log line is the least likely thing
    // a user still has; without this the orphan's id dies with the
    // terminal.
    // Masked for the same reason as the warn line above, and doubly so:
    // this one is DURABLE (issue #2031 acceptance item 2).
    ...(rollbackPartial !== undefined && {
      reason: mask(rollbackPartial),
    }),
  });
  return;
}
