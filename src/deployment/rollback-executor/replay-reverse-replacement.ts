import { confirmGone } from './delete-gate.js';
import {
  crossRunIdentities,
  crossRunIdentityMatches,
  noteLinkSkip,
} from './recreated-copy-vouch.js';
import { readLiveIdentity, RECREATED_COPY_READ_TIMEOUT_MS } from './recreated-copy-read.js';
import { replayCreateBags } from '../../provisioning/cloud-control/shared-data-lake-settings.js';
import { currentAttemptGuard } from './attempt-guard.js';
import { getStackRecords } from '../stack-records-scope.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { assertNoUnmeasuredProtection } from '../../provisioning/unmeasured-protection.js';
import { convertReplayedScalars } from '../scalar-coerce.js';
import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import { reversalOrder } from './plan/new-copy-readers.js';
import { namesSameResource } from '../superseded-resources.js';
import { nameGenerationOf } from '../../state/name-generation.js';
import { cdkdRemedy, deployReplaceCommand, proseQuoted } from '../../utils/pasteable-command.js';
import type { ResourceProvider } from '../../types/resource.js';
import { STATEFUL_TYPES } from '../../provisioning/stateful-types.js';
import { PARENT_SLOT_TYPES } from '../../provisioning/cloud-control/parent-slot.js';
import { applyDefaultNameForFallback } from '../../provisioning/resource-name.js';
import { effectiveDeletionPolicy } from '../../provisioning/final-snapshot.js';
import { CdkdError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { noEchoLeavesOf, recordNestedStackParameterExpressions } from '../secret-redaction.js';
import { markNonRetryable } from '../retryable-errors.js';
import {
  deleteFirstBlocker,
  resolveReplacementOldType,
  sameIdRecreated,
  sameIdReversalUndecidable,
  unroutableReplacementError,
} from './plan.js';
import { mayBeStoredIn } from '../child-of-recreated-parent.js';
import { earlyDeleteWhen, earlyDeletedOld } from './early-deleted-old.js';
import {
  requireRestorableBaseline,
  replayPrefixScope,
  ABSENT_BASELINE_SKIP_CAUSE,
} from './names.js';
import {
  safe,
  type RollbackDeleteGuardScope,
  rollbackRetainsNewResource,
  reversedNewCopyRecord,
  rerunRollbackPhrase,
  orphanRemedy,
  refusalPhysicalId,
  ownRemedyError,
  refusalLogicalId,
  refusalResourceType,
  describedPhysicalIdPointer,
  shownLogicalId,
  recordRollbackSkip,
  rollbackCannotAddress,
  skipUnaddressableReplay,
} from './messages.js';
import { resolveReplayProps, refuseMaskedReplayBaseline } from './replay-props.js';
import { refuseMarkedNoEchoRecreate } from './replay-noecho.js';
import { refuseRemovingOrphanReadersCopy, type ReplayOpScope } from './replay-scope.js';
import { refuseRemovingFailedReadersCopy } from './delete-first-readers.js';
import { refuseUnrecordableRetainedKey } from './readopt-keep.js';
import { replayReadopt } from './replay-revert.js';
import { hasAddressablePhysicalId } from '../../state/malformed-resources-bag.js';
import {
  SURVIVOR_IDENTITY_ATTRIBUTES,
  isForeignSurvivor,
  probeReplacedSurvivor,
  unverifiedIdentityCause,
  type ForeignSurvivorVerdict,
  type ReplacedSurvivorVerdict,
} from './replaced-survivor.js';
import { stateOrphanRecordRemedy } from '../../provisioning/state-orphan-remedy.js';
import { injectiveKey } from '../../state/record-keys.js';
import type { MarkedRecreateScope } from './replay-reverse-replacement/failures.js';
import { recreateOldResource } from './replay-reverse-replacement/recreate.js';
import { finishReverseReplacement } from './replay-reverse-replacement/finish.js';
import type { ReverseReplacementScope } from './replay-reverse-replacement/scope.js';

/**
 * Same-id re-create deletes the resource and what AWS stores in it (permissions, subscriptions,
 * inline policies): refuse first if a child would be lost.
 */
function refuseSameIdParentReversal(s: ReplayOpScope): void {
  const { op, stateResources, ctx, createdInSegment, orphanLogicalIds } = s;
  const children = Object.entries(stateResources)
    .filter(
      ([logicalId, record]) =>
        logicalId !== op.logicalId &&
        !createdInSegment.has(logicalId) &&
        !orphanLogicalIds.has(logicalId) &&
        mayBeStoredIn(record.resourceType, op.resourceType) &&
        (!Array.isArray(record.dependencies) || record.dependencies.includes(op.logicalId))
    )
    .map(([logicalId]) => logicalId)
    .sort();
  if (children.length === 0) return;
  const remedy = orphanRemedy(op.logicalId, ctx);
  const shown = children.slice(0, 5).map(refusalLogicalId).join(', ');
  const more = children.length > 5 ? ` and ${children.length - 5} more` : '';
  throw ownRemedyError(
    markNonRetryable(
      new CdkdError(
        `Cannot reverse the replacement of ${refusalLogicalId(op.logicalId)} ` +
          `(${refusalResourceType(op.resourceType)}): ` +
          `the deploy deleted it and re-created it under the same physical id, so reversing it ` +
          `deletes it again, and with it what AWS stores inside it (${shown}${more}), which this ` +
          `rollback does not re-create. Nothing was deleted. The journal is kept: fix forward ` +
          `by deploying the previous version of the template with ${deployReplaceCommand()}, which ` +
          `re-creates both` +
          (remedy.offered
            ? `, or leave this resource as it is and let the rest of the rollback proceed by ` +
              `re-running with the command below.`
            : '.') +
          `${remedy.clause}${remedy.line}`,
        'ROLLBACK_SAME_ID_PARENT'
      )
    )
  );
}

function refuseUndecidableSameIdReversal(s: ReplayOpScope): void {
  const { op, stateResources, ctx } = s;
  if (!sameIdReversalUndecidable(op, stateResources[op.logicalId])) return;
  const remedy = orphanRemedy(op.logicalId, ctx);
  throw ownRemedyError(
    markNonRetryable(
      new CdkdError(
        `Cannot reverse the replacement of ${refusalLogicalId(op.logicalId)} ` +
          `(${refusalResourceType(op.resourceType)}): ` +
          `the deploy deleted it and re-created it under the same physical id, and its state ` +
          `record cannot tell whether an earlier rollback already reversed it (its recorded ` +
          `properties read the same before and after the deploy and hold a redacted value, which ` +
          `may hide what changed, or the deploy's properties were not journaled). Nothing was deleted. ` +
          `The journal is kept: fix forward by deploying the previous version of the template ` +
          `with ${deployReplaceCommand()}` +
          (remedy.offered
            ? `, or leave this resource as it is and let the rest of the rollback proceed by ` +
              `re-running with the command below.`
            : '.') +
          `${remedy.clause}${remedy.line}`,
        'ROLLBACK_SAME_ID_UNDECIDABLE'
      )
    )
  );
}

const postponedVerdicts = new WeakMap<object, Map<string, ReplacedSurvivorVerdict>>();
const REREAD_VERDICTS: ReadonlySet<ReplacedSurvivorVerdict> = new Set([
  'unknown',
  'unreadable',
  'interrupted',
]);

const CROSS_RUN_IDENTITY_SKIP_CAUSE =
  'AWS no longer answers the identity of the copy an earlier run of this rollback re-created (ids are reused)';

export async function replayReverseReplacement(s: ReplayOpScope): Promise<void> {
  const {
    op,
    stateResources,
    stackName,
    ctx,
    resolver,
    result,
    inlinePolicyWriters,
    logger,
    secrets,
    opMasker,
    mask,
  } = s;
  const current = reversedNewCopyRecord(op, stateResources[op.logicalId]!);
  const prev = op.previousState!;
  // A replacement has two types: re-creating the old resource routes on `oldType`, deleting the
  // new one on `op.resourceType`.
  const oldTypeRouting = resolveReplacementOldType(op);
  if (!oldTypeRouting.ok) {
    throw unroutableReplacementError(op, oldTypeRouting.reason, ctx);
  }
  const oldType = oldTypeRouting.oldType;
  if (sameIdRecreated(op)) {
    refuseUndecidableSameIdReversal(s);
    refuseSameIdParentReversal(s);
  }
  // An unconfirmed old-resource delete may have left it alive: read AWS first, or re-creating
  // duplicates (auto-named) or collides (named).
  let unconfirmedFoundGone = false;
  if (op.oldResourceMaySurvive !== undefined) {
    const verdictKey = injectiveKey(op.logicalId, String(prev.physicalId));
    const held = postponedVerdicts.get(stateResources)?.get(verdictKey);
    postponedVerdicts.get(stateResources)?.delete(verdictKey);
    let survivor =
      held !== undefined && !REREAD_VERDICTS.has(held)
        ? held
        : await probeReplacedSurvivor(s, oldType);
    // When postponed, this early pass only re-creates a resource AWS reports gone; other verdicts
    // are reached again at the delete step.
    if (survivor !== 'gone' && s.deferral?.postpone !== undefined) {
      const verdicts = postponedVerdicts.get(stateResources) ?? new Map();
      verdicts.set(verdictKey, survivor);
      postponedVerdicts.set(stateResources, verdicts);
      s.deferral.postpone();
      return;
    }
    // Never re-adopt a foreign resource under the old id, nor an `'unconfirmed'` one: its delete
    // may still be running, and re-adopting would delete the new copy.
    if (isForeignSurvivor(survivor)) throw foreignSurvivorRefusal(s, oldType, survivor);
    if (survivor === 'modified') throw modifiedSurvivorRefusal(s, oldType);
    if (
      survivor === 'owner-unverified' ||
      survivor === 'free-unreadable' ||
      survivor === 'vacated' ||
      survivor === 'slot-unread'
    ) {
      throw survivorUnprovenRefusal(s, oldType, survivor);
    }
    if (survivor === 'exists-unverified') {
      logger.warn(
        safeMsg`  ⚠ Rollback: cdkd could not verify that the old resource of ${shownLogicalId(op.logicalId)} ` +
          `belongs to this account (this account's bucket list could not be read; it needs ` +
          `s3:ListAllMyBuckets), so it is re-adopted because AWS reports it.`
      );
      result.warnings++;
      survivor = 'exists';
    }
    let identityUnverified = false;
    if (survivor === 'identity-unverified') {
      identityUnverified = true;
      survivor = 'exists';
    }
    if (survivor === 'exists' && op.oldResourceMaySurvive === 'unconfirmed') {
      throw survivorUnprovenRefusal(s, oldType, 'maybe-deleting');
    }
    // A deferred parent-slot replacement overwrote the slot, so an unanswered read must never
    // re-adopt.
    if (
      op.oldResourceMaySurvive === 'deferred' &&
      Object.hasOwn(PARENT_SLOT_TYPES, oldType) &&
      (survivor === 'unknown' || survivor === 'unreadable')
    ) {
      throw survivorUnprovenRefusal(s, oldType, survivor);
    }
    if (
      op.oldResourceMaySurvive === 'deferred' &&
      survivor !== 'gone' &&
      survivor !== 'interrupted' &&
      (survivor === 'exists' || deferredDeleteStillPending(ctx.supersededResources, prev, oldType))
    ) {
      // A `'deferred'` delete was never sent, so an unanswerable read still re-adopts while state
      // lists it pending; only "gone" re-creates.
      logger.info(
        safeMsg`  Rollback: the old resource of ${safe(op.logicalId)} (${mask(String(displayPhysicalId(prev.resourceType, prev.physicalId)))}) was not deleted yet — re-adopting it`
      );
      await replayReadopt(s, {});
      // Warn only after the re-adopt succeeds.
      if (identityUnverified) warnUnverifiedSurvivor(s, oldType);
      if (survivor === 'identity-uncompared' || survivor === 'identity-unread') {
        warnUnverifiedSurvivor(s, oldType, survivor);
      }
      return;
    }
    if (survivor === 'exists') {
      const oldShown = refusalPhysicalId(
        mask(String(displayPhysicalId(prev.resourceType, prev.physicalId)))
      );
      logger.warn(
        safeMsg`  ⚠ Rollback: the old resource of ${shownLogicalId(op.logicalId)} (${oldShown}) still ` +
          `exists — the deploy's delete of it was not confirmed — so it is re-adopted instead of ` +
          `re-created. Part of it may have been removed before that delete failed: check it ` +
          safeMsg`with ${cdkdRemedy('cdkd drift')} after the rollback.${describedPhysicalIdPointer(oldShown)}`
      );
      result.warnings++;
      await replayReadopt(s, {
        reason:
          `the old resource survived a delete that was refused or never sent during the ` +
          `deploy and was re-adopted instead of re-created; the provider may have run part of ` +
          `that delete, so check it with ${cdkdRemedy('cdkd drift')}`,
      });
      if (identityUnverified) warnUnverifiedSurvivor(s, oldType);
      return;
    }
    if (survivor !== 'gone') throw survivorUnprovenRefusal(s, oldType, survivor);
    getStackRecords()?.ccCreateKeys?.confirmGone(op.logicalId, prev);
    confirmGone(s.movedIdCleanups, op.logicalId, prev);
    // Save now: a re-create that AWS refuses reaches no save of its own.
    const state = { ...prev, resourceType: oldType };
    const settled = { logicalId: op.logicalId, supersededAt: 0, state };
    if (s.movedIdCleanups.onSupersededSettled?.(settled) === true) await s.afterOp?.(op.logicalId);
    unconfirmedFoundGone = op.oldResourceMaySurvive === 'unconfirmed';
    logger.info(
      safeMsg`  Rollback: the old resource of ${safe(op.logicalId)} (${mask(String(displayPhysicalId(prev.resourceType, prev.physicalId)))}) is gone — re-creating it`
    );
  }
  const typeChanged = oldType !== op.resourceType;
  // Check before any create or delete: a `{}` baseline would create a default-configured resource and
  // then delete the live one.
  if (
    !requireRestorableBaseline(prev.properties, logger, {
      logicalId: op.logicalId,
      consequence: 'create a default-configured resource and then delete the live one',
      remedy: `Re-run ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} to re-converge it.`,
      retry: `re-running ${rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))} retries this op`,
    })
  ) {
    recordRollbackSkip(s, op, ABSENT_BASELINE_SKIP_CAUSE);
    return;
  }
  // Check before any create or delete: deleting by an unaddressable id yields `*NotFound`, letting
  // the re-create run with the new resource still alive.
  if (
    !rollbackRetainsNewResource(current) &&
    rollbackCannotAddress(
      current,
      op.resourceType,
      current.provisionedBy ?? op.provisionedBy,
      current.physicalId
    )
  ) {
    skipUnaddressableReplay(s, logger, op, 'reverse the replacement of');
    return;
  }
  // Check the new copy's delete protection before re-creating its predecessor, for either delete
  // order.
  if (!rollbackRetainsNewResource(current)) {
    assertNoUnmeasuredProtection(op.resourceType, current.properties, current.observedProperties);
  }
  // An earlier run's link allows this reversal: AWS must answer the identity it vouched on before
  // anything is created.
  if (
    crossRunIdentities(op.logicalId, current.physicalId) !== undefined &&
    !crossRunIdentityMatches(
      op.logicalId,
      current.physicalId,
      await readLiveIdentity(
        { op, ctx, secrets },
        op.resourceType,
        current.physicalId,
        RECREATED_COPY_READ_TIMEOUT_MS
      )
    )
  ) {
    logger.warn(
      safeMsg`  ⚠ Rollback: skipping ${shownLogicalId(op.logicalId)}: ${CROSS_RUN_IDENTITY_SKIP_CAUSE}. ` +
        safeMsg`Settle it with ${cdkdRemedy('cdkd deploy')} or ${cdkdRemedy('cdkd destroy')}.`
    );
    recordRollbackSkip(s, op, CROSS_RUN_IDENTITY_SKIP_CAUSE);
    noteLinkSkip(ctx, op.logicalId);
    return;
  }
  const resolvedPrevProps =
    (await resolveReplayProps(prev.properties, resolver, secrets, ctx, op.logicalId, prev)) ?? {};
  refuseMarkedNoEchoRecreate(resolvedPrevProps, noEchoLeavesOf(prev), op.logicalId);
  refuseMaskedReplayBaseline(resolvedPrevProps, op.logicalId);
  opMasker.addNamed({
    resourceType: oldType,
    properties: resolvedPrevProps,
    logicalId: op.logicalId,
    physicalIds: [prev.physicalId],
  });
  // Record only the desired-side bag (the current one poisons changed parameter names); do not
  // gate this on `isKnownSecretExpression`.
  recordNestedStackParameterExpressions(
    secrets,
    oldType,
    resolvedPrevProps,
    prev.properties,
    'state-derived'
  );
  // Delete-first avoids uniqueness collisions; not if retained or blocked (create-first keeps the
  // new one). Warn by logical id only: physical ids may hold secrets.
  const deleteFirstBlocked =
    op.oldDeletedBeforeCreate === true && !rollbackRetainsNewResource(current)
      ? deleteFirstBlocker(op)
      : undefined;
  if (deleteFirstBlocked !== undefined) {
    logger.warn(
      mask(
        safeMsg`  Rollback: not deleting the new ${shownLogicalId(op.logicalId)} first: its old properties ` +
          safeMsg`name the resource ${shownLogicalId(deleteFirstBlocked.logicalId)} had before the same deploy ` +
          `replaced or deleted it, which this rollback may not be able to restore under that id — ` +
          `re-creating the old resource first, which keeps the new one if that fails`
      )
    );
  }
  // A new key a started reader may hold is kept, so the old one is re-created beside it.
  const { deletedFirst: reverseDeleteFirst } = reversalOrder(
    op,
    current,
    s.readersOnNewCopy?.(true),
    deleteFirstBlocked
  );
  const retainsNew = rollbackRetainsNewResource(current);
  if (!retainsNew) {
    refuseRemovingFailedReadersCopy(s, current, reverseDeleteFirst);
    refuseRemovingOrphanReadersCopy(s, current, reverseDeleteFirst);
  } else {
    refuseUnrecordableRetainedKey(s.readersOnNewCopy?.(true), op.logicalId, current);
  }
  // Before any side effect: a kept new copy moves the record, a deleted one is asked as a delete.
  await currentAttemptGuard()?.admit({
    logicalId: op.logicalId,
    physicalId: current.physicalId,
    resourceType: current.resourceType,
    kind: retainsNew ? 'move' : 'delete',
    properties: [current.properties, op.previousState?.properties],
  });
  logger.info(
    `  Rollback: Reversing replacement of ${safe(op.logicalId)} ` +
      `(${typeChanged ? `${safe(op.resourceType)} -> ${safe(oldType)}` : safe(op.resourceType)}) — ` +
      (reverseDeleteFirst
        ? `deleting the new resource and re-creating the old one`
        : `re-creating the old resource and deleting the new one`)
  );
  // Advisory only: do not count in `result.warnings`, which means exit code 2.
  if (STATEFUL_TYPES.has(oldType)) {
    logger.warn(
      `  ⚠ ${safe(op.logicalId)} (${safe(oldType)}) is a stateful type — the old physical ` +
        `resource's data was destroyed by the replacement and is NOT recovered by this ` +
        `rollback; the re-created resource starts empty.`
    );
  } else {
    const early = earlyDeletedOld(op, oldType, unconfirmedFoundGone);
    if (early !== undefined) {
      logger.warn(
        mask(
          `  ⚠ ${safe(op.logicalId)} (${safe(oldType)}): the deploy ${earlyDeleteWhen(early)}, ` +
            `so this rollback re-creates it from its recorded properties — anything AWS held ` +
            `for it that the template does not declare (such as queued messages, or ` +
            `subscriptions made outside the stack) does not come back.`
        )
      );
    }
  }
  const { provider: createProvider, provisionedBy: createProvisionedBy } =
    ctx.providerRegistry.getProviderFor({
      resourceType: oldType,
      provisionedBy: prev.provisionedBy,
      ...replayCreateBags(oldType, resolvedPrevProps),
    });
  // A Cloud Control create needs the generated name the record lacks: add it to the sent bag only,
  // never the record; keep the outer spread (fresh copy).
  const sentPrevProps = await convertReplayedScalars(oldType, resolvedPrevProps, [
    secrets,
    ctx.logOnlyNeedlesFor?.(op.logicalId),
  ]);
  const replayCreateProps = (): Record<string, unknown> => ({
    ...(createProvisionedBy === 'cc-api'
      ? applyDefaultNameForFallback(op.logicalId, oldType, sentPrevProps)
      : sentPrevProps),
  });
  // Both creates and the name-holder proof must run in the OLD resource's prefix scope, or the
  // proof could get the live new resource deleted.
  const inOriginalPrefix = replayPrefixScope(
    {
      resourceType: oldType,
      properties: resolvedPrevProps,
      logicalId: op.logicalId,
      physicalId: prev.physicalId,
      via: createProvisionedBy,
      nameGeneration: nameGenerationOf(prev, op.logicalId),
    },
    logger,
    mask,
    true
  );
  // Resolve lazily: `getProviderFor` throws for unroutable types, and some paths never delete.
  const resolveNewDeleteRoute = (): {
    provider: ResourceProvider;
    provisionedBy: 'sdk' | 'cc-api' | undefined;
  } =>
    ctx.providerRegistry.getProviderFor({
      resourceType: op.resourceType,
      provisionedBy: current.provisionedBy ?? op.provisionedBy,
    });
  const newDeleteGuardScope = (
    provisionedBy: 'sdk' | 'cc-api' | undefined
  ): RollbackDeleteGuardScope => ({
    ctx,
    stackName,
    resourceType: op.resourceType,
    provisionedBy,
    mask,
  });
  const newCopyClaimed = inlinePolicyWriters.claimedFor(
    op.resourceType,
    op.logicalId,
    stateResources
  );

  const recreateCleanup: MarkedRecreateScope = {
    op,
    oldType,
    provider: createProvider,
    // Pass the persisted bag: the resolved one would carry plaintext secrets into a provider call
    // with no secret bag bound.
    properties: prev.properties,
    deletionPolicy: effectiveDeletionPolicy(oldType, prev.deletionPolicy, prev.properties),
    stateResources,
    region: ctx.region,
    logger,
    mask,
    isInterrupted: s.isInterrupted,
    ctx,
    secrets,
    noteKnown: (id) => s.moves?.noteKnown?.(id),
    movedIdCleanups: s.movedIdCleanups,
  };
  const scope: ReverseReplacementScope = {
    current,
    prev,
    oldType,
    typeChanged,
    resolvedPrevProps,
    deleteFirstBlocked,
    reverseDeleteFirst,
    createProvider,
    createProvisionedBy,
    replayCreateProps,
    inOriginalPrefix,
    resolveNewDeleteRoute,
    newDeleteGuardScope,
    newCopyClaimed,
    recreateCleanup,
  };
  const { createResult, deletedNewFirst } = await recreateOldResource(s, scope);
  await finishReverseReplacement(s, scope, createResult, deletedNewFirst);
}

/**
 * Not counted in `result.warnings` (would make ordinary rollbacks exit 2). Keep it value-free: no
 * physical id, no AWS text.
 */
function warnUnverifiedSurvivor(
  s: Pick<ReplayOpScope, 'op' | 'logger' | 'mask'>,
  oldType: string,
  uncompared?: 'identity-uncompared' | 'identity-unread'
): void {
  const { op, logger, mask } = s;
  const cause =
    uncompared === undefined
      ? unverifiedIdentityCause(oldType, op.previousState?.attributes, refusalResourceType(oldType))
      : uncomparedIdentityCause(oldType, uncompared);
  logger.warn(
    mask(
      safeMsg`  ⚠ Rollback: cdkd could not prove that the resource AWS reports under the old id of ` +
        safeMsg`${shownLogicalId(op.logicalId)} is the one cdkd created ` +
        safeMsg`(${cause}), so it was re-adopted because AWS reports it` +
        (uncompared === undefined ? '' : ` and state still lists it as awaiting its delete`) +
        `. If it is not this stack's, leave it alone and drop ` +
        safeMsg`its record after the rollback with ${stateOrphanRecordRemedy(undefined, String(op.logicalId))}.`
    )
  );
}

function uncomparedIdentityCause(
  oldType: string,
  verdict: 'identity-uncompared' | 'identity-unread'
): string {
  const key = SURVIVOR_IDENTITY_ATTRIBUTES[oldType] ?? 'identity';
  return verdict === 'identity-unread'
    ? `the read of its ${key} failed, so cdkd could not compare it with the recorded one`
    : `cdkd could not compare it with the recorded ${key}: the recorded value is redacted, or ` +
        `the read could not name the resource`;
}

function survivorUnprovenRefusal(
  s: Pick<ReplayOpScope, 'op' | 'ctx' | 'mask'>,
  oldType: string,
  verdict:
    | 'unreadable'
    | 'unknown'
    | 'interrupted'
    | 'maybe-deleting'
    | 'owner-unverified'
    | 'free-unreadable'
    | 'vacated'
    | 'identity-uncompared'
    | 'identity-unread'
    | 'slot-unread'
): Error {
  const { op, ctx, mask } = s;
  const remedy = orphanRemedy(op.logicalId, ctx);
  const oldId = displayPhysicalId(op.previousState?.resourceType, op.previousState?.physicalId);
  const oldShown = hasAddressablePhysicalId({ physicalId: oldId })
    ? refusalPhysicalId(mask(String(oldId)))
    : 'no recorded id';
  const rerun = rerunRollbackPhrase(ctx, cdkdRemedy('cdkd rollback'));
  const slotType = Object.hasOwn(PARENT_SLOT_TYPES, oldType)
    ? PARENT_SLOT_TYPES[oldType]
    : undefined;
  const identity = verdict === 'identity-uncompared' || verdict === 'identity-unread';
  const why =
    verdict === 'identity-uncompared'
      ? `AWS reports a resource under that id, but ${uncomparedIdentityCause(oldType, verdict)}, ` +
        `so cdkd cannot tell whether it is the one this stack created; a re-run meets the same ` +
        `answer. Re-adopting another owner's resource would delete the new one`
      : verdict === 'identity-unread'
        ? `AWS reports a resource under that id, but ${uncomparedIdentityCause(oldType, verdict)}; ` +
          `re-running ${rerun} reads it again. Re-adopting another owner's resource would delete ` +
          `the new one`
        : verdict === 'free-unreadable'
          ? `nothing held that name when this rollback started, and its current state could not ` +
            `be read; re-running ${rerun} reads it again`
          : verdict === 'vacated'
            ? `the name went free while this rollback read it (AWS reported it, then a second read ` +
              `found no bucket under it), so re-adopting it would delete the new resource for ` +
              `nothing; re-running ${rerun} reads it again`
            : verdict === 'slot-unread'
              ? `AWS reports it, but cdkd could not read which ${slotType?.value ?? 'value'} ` +
                `its ${slotType?.parent ?? 'parent'} is on ` +
                `(${slotType?.permission ?? 'its read permission'}). Re-adopting it ` +
                `may leave the replacement's value there, which the new resource's delete then ` +
                `removes; re-running ${rerun} reads it again`
              : verdict === 'owner-unverified'
                ? `cdkd could not read whether it does, nor whether it belongs to this account (this ` +
                  `account's bucket list could not be read; it needs s3:ListAllMyBuckets). Re-adopting ` +
                  `another owner's bucket would delete the new one; re-running ${rerun} reads both again`
                : verdict === 'unreadable'
                  ? `cdkd has no read for this resource type that can tell whether it does. Re-creating ` +
                    `it could duplicate it or collide with it`
                  : verdict === 'interrupted'
                    ? `the rollback was interrupted before cdkd could read whether it does; re-running ` +
                      `${rerun} reads it`
                    : verdict === 'unknown'
                      ? `cdkd could not read whether it does (the read failed or did not answer in time); ` +
                        `re-running ${rerun} reads it again. Re-creating it could duplicate it or collide ` +
                        `with it`
                      : `AWS still reports it, but its failed delete may have been accepted and still be ` +
                        `running, or only partly ran. Re-adopting it could leave neither resource once a ` +
                        `running delete finishes, or one that delete already stripped; once ` +
                        `AWS reports it gone, re-running ${rerun} re-creates it. A refused delete is not ` +
                        `running, so waiting does not help: if its delete was refused, delete it by hand, ` +
                        `then re-run ${rerun}`;
  return ownRemedyError(
    markNonRetryable(
      new CdkdError(
        `Cannot reverse the replacement of ${refusalLogicalId(op.logicalId)} ` +
          `(${refusalResourceType(oldType)}): ` +
          (identity || verdict === 'vacated' || verdict === 'free-unreadable'
            ? `the old resource (${oldShown}) cannot be proven the stack's: ${why}.`
            : `the deploy did not confirm that it deleted the old resource (${oldShown}), so ` +
              `it may still exist, and ${why}.`) +
          ` Nothing was sent and the journal is kept.` +
          (remedy.offered
            ? ` To keep the new resource in its place instead, re-run with the command below, ` +
              (identity || verdict === 'vacated' || verdict === 'free-unreadable'
                ? `and leave anything under the old id alone unless it is this stack's.`
                : `then delete the old resource by hand if it still exists.`)
            : '') +
          `${remedy.clause}${describedPhysicalIdPointer(oldShown)}` +
          remedy.line,
        'REPLACED_SURVIVOR_UNPROVEN'
      )
    )
  );
}

/**
 * The old resource is gone here, so this message must never tell the user to delete what is under
 * its id.
 */
function foreignSurvivorRefusal(
  s: Pick<ReplayOpScope, 'op' | 'ctx' | 'mask'>,
  oldType: string,
  verdict: ForeignSurvivorVerdict
): Error {
  const { op, ctx, mask } = s;
  const remedy = orphanRemedy(op.logicalId, ctx);
  const oldShown = refusalPhysicalId(
    mask(String(displayPhysicalId(op.previousState?.resourceType, op.previousState?.physicalId)))
  );
  const rerun = rerunRollbackPhrase(ctx, cdkdRemedy('cdkd rollback'));
  const seen =
    verdict === 'foreign-account'
      ? `it is not in this account's bucket list, so it belongs to another account`
      : verdict === 'foreign-region'
        ? `it is in another region than this stack's, and a bucket never moves region`
        : verdict === 'foreign-recreated'
          ? `its creation date differs from the one read when the deploy deferred the old ` +
            `bucket's delete, and in us-east-1 only a re-create changes it`
          : verdict === 'foreign-appeared'
            ? `nothing held that id when this rollback started`
            : `its ${SURVIVOR_IDENTITY_ATTRIBUTES[oldType] ?? 'identity'} differs`;
  return ownRemedyError(
    markNonRetryable(
      new CdkdError(
        `Cannot reverse the replacement of ${refusalLogicalId(op.logicalId)} ` +
          `(${refusalResourceType(oldType)}): AWS reports a resource under the old physical id ` +
          `(${oldShown}), but not the one this stack recorded (${seen}), so another resource ` +
          `took that name after the stack's was deleted. Re-adopting it would make it this ` +
          `stack's, and re-creating the old one would collide with it. Nothing was sent and the ` +
          `journal is kept. If that resource is not meant to be there, remove it, then re-run ` +
          `${rerun}, which re-creates the old one.` +
          (remedy.offered
            ? ` To keep the new resource in its place instead, re-run with the command below; ` +
              `leave the other resource alone.`
            : '') +
          `${remedy.clause}${describedPhysicalIdPointer(oldShown)}` +
          remedy.line,
        'REPLACED_SURVIVOR_UNPROVEN'
      )
    )
  );
}

function modifiedSurvivorRefusal(
  s: Pick<ReplayOpScope, 'op' | 'ctx' | 'mask'>,
  oldType: string
): Error {
  const { op, ctx, mask } = s;
  const remedy = orphanRemedy(op.logicalId, ctx);
  const oldShown = refusalPhysicalId(
    mask(String(displayPhysicalId(op.previousState?.resourceType, op.previousState?.physicalId)))
  );
  const rerun = rerunRollbackPhrase(ctx, cdkdRemedy('cdkd rollback'));
  return ownRemedyError(
    markNonRetryable(
      new CdkdError(
        `Cannot reverse the replacement of ${refusalLogicalId(op.logicalId)} ` +
          `(${refusalResourceType(oldType)}): the bucket under the old name (${oldShown}) ` +
          `may have been re-created or modified since the failed deploy: its creation date ` +
          `differs from the one read when the deploy deferred its delete, and outside ` +
          `us-east-1 S3 moves that date on a configuration write (tags, versioning, ` +
          `encryption, policy) as well as on a re-create, so cdkd cannot tell which. ` +
          `Re-adopting it would delete the new resource for what may be another owner's ` +
          `bucket. Nothing was sent and the journal is kept. Re-running ${rerun} refuses ` +
          `again while that bucket is there.` +
          (remedy.offered
            ? ` To keep the new resource in its place instead, re-run with the command below; ` +
              `the bucket under the old name is then outside the stack: if it is this stack's ` +
              `old bucket, delete it by hand once its contents are no longer needed, and ` +
              `otherwise leave it alone.`
            : '') +
          `${remedy.clause}${describedPhysicalIdPointer(oldShown)}` +
          remedy.line,
        'REPLACED_SURVIVOR_UNPROVEN'
      )
    )
  );
}

/** `undefined` means an in-process rollback, whose deploy sent no cleanup: still pending. */
export function deferredDeleteStillPending(
  superseded: readonly SupersededResourceRecord[] | undefined,
  prev: ResourceState,
  oldType: string
): boolean {
  if (superseded === undefined) return true;
  return superseded.some((entry) =>
    namesSameResource({ ...prev, resourceType: oldType }, entry.state)
  );
}
