import { keptForRevert } from '../kept-members.js';
import { failedCreateNoEchoValues } from './failed-create-noecho.js';
import { failedCopyOf, seedMayBeLive } from './left-live-seed.js';
import { collectingTagSends, type TagSend } from '../../provisioning/tag-sends.js';
import { noteRegeneratedNow } from './regenerated-scope.js';
import { regeneratedSecretAddresses, regeneratesOnRevert } from './regenerated-secrets.js';
import { deleteMinTimeoutMs, withOwnDeleteDeadline } from '../own-delete-deadline.js';
import { undoSent } from '../refused-undo.js';
import {
  excludedAsEarlier,
  undoScope,
  leftUnsettledLine,
  nameBothSides,
  revertStartLine,
  unsettledOf,
} from './replay-failed-undo.js';
import { createMayReturnTokenHolder } from './orphan-identity.js';
import { recordAfterMovedFailure } from '../../provisioning/cloud-control/moved-identifier.js';
import { getStackRecords } from '../stack-records-scope.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { identityWarner } from '../../provisioning/recorded-identity.js';
import { revertUpdatePolicyContext } from '../deploy-engine/update-policy.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import {
  failedOpSettledItsRecord,
  journaledOrphanKeepReason,
  nonEmptyOrUndefined,
  ownMarksLost,
  ownRecord,
  protectionRemovalProven,
  withKeysFrom,
  type ReplayFailedOperationsOptions,
} from './replay-failed-checks.js';
import { withoutCreatedHeldBefore } from '../../provisioning/cloud-control/elb-classic-held-before.js';
import { nameGenerationOf, withNameGenerationReached } from '../../state/name-generation.js';
import { noteRolledBackCreate, replayStackMask } from './replay-scope.js';
import { confirmGone, gatedDeleteSend, settleRevertedAttempt } from './delete-gate.js';
import { noneUnsettled } from './attempt-reads.js';
import { convertDeleteBag } from '../scalar-coerce.js';
import type { ResourceState } from '../../types/state.js';
import { effectiveDeletionPolicy } from '../../provisioning/final-snapshot.js';
import {
  createSecretMasker,
  maskedLeafCoordinatesOf,
  recordNestedStackParameterExpressions,
  recordNoEchoAttributeValues,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import { updatePartialMessage, updatePartialReason } from '../update-outcome.js';
import { RollbackInlinePolicyWriters } from '../inline-policy-claims.js';
import { restoreHeldInlinePolicies } from './replay-inline-policy-restore.js';
import { refuseHeldBehindFailedOp } from './unrestored-replacements.js';
import { replayInUpdateRepoint } from './in-update-repoint.js';
import type { RollbackExecutorContext, FailedOperation, FailedOpReplayResult } from './types.js';
import { ReplayResolvers, redactRollbackRecord } from './replay-secrets.js';
import {
  deepEqual,
  classifyFailedOp,
  failedOpOwnRecord,
  keptAccessKeyRecord,
  recordUnderIdIsNotOwn,
  recheckMismatchedFailedCreate,
} from './plan.js';
import {
  createOpMasker,
  addRecordNames,
  prepareCreateRollbackFinalSnapshot,
  requireRestorableBaseline,
  replayPrefixScope,
  ABSENT_BASELINE_SKIP_CAUSE,
} from './names.js';
import {
  safe,
  effectiveProvisionedBy,
  throwIfDeleteSkipped,
  refusalResourceType,
  shownLogicalId,
  recordRollbackSkip,
  rollbackCannotAddress,
  skipUnaddressableReplay,
  keptForAnotherHolder,
} from './messages.js';
import {
  attemptedRecordOf,
  resolveReplayProps,
  refuseMaskedReplayBaseline,
  withRegeneratedVersions,
  withUnsentReferences,
} from './replay-props.js';
import { updateWithRollbackRetry, recordAfterRollbackUpdate } from './replay-retry.js';
import {
  earlierValuesOfRefusedRemovals,
  sendEarlierOrKeep,
  sentByFailedUpdate,
  withoutValues,
  withValues,
} from './replay-earlier-values.js';
import { keepLiveCcRemovals, refuseKeptPlaintextSecrets } from './replay-cc-removal-keep.js';
import { withRefreshedObservedBaseline } from './replay-observed-refresh.js';
import { putBackAfter, restoredObservedContext } from './replay-put-back.js';
import {
  noteRetainedCreate,
  queueMovedIdCleanup,
  type MovedIdCleanupQueue,
} from './replay-moved-id-cleanup.js';
import { maskRestoredNoEchoRecord, substituteMarkedNoEchoLeaves } from './replay-noecho.js';
import { safeMsg } from '../../utils/display-safe.js';
import { noteKnownCopy } from './revision-readers.js';
import { deleteLeftInPlace } from '../delete-outcome.js';
import {
  itemsNotReported,
  owedMarks,
  unsettledContextOf,
  unsettledItemsOf,
  unsettledPropertiesOf,
  withUnsettledItems,
  withUnsettledProperties,
  owedDeleteContext,
} from '../../state/unsettled-properties.js';
import { namesToConfirm } from '../confirmed-lists.js';
import { restoredBaseline, withUnprovenUnsettled } from '../unsettled-convergence.js';
import { withForwardRemovals } from './forward-removals.js';
import { assertOldResourceIntact, replacedOldResource } from '../deleted-outside-cdkd.js';
import { settleFailedOpRevertError } from './replay-deleted-outside.js';
import { noteRetainedResource } from '../../provisioning/providers/create-token-ledger.js';
import { restoredOnUpdatedId } from './replay-retry.js';
import {
  NewCopyTracker,
  removeLeftoverMarker,
  replayReplacedDeleted,
} from './replay-failed-replaced-deleted.js';
import { skipFailedMismatch, skipFailedNoop } from './replay-failed-skips.js';
import { skipNameTakenCreate } from './replay-failed-name-taken.js';
import { keepRetainedAccessKeys } from '../stack-access-keys.js';
import { classicElbForwardValues, classicElbPreWrite, revertUnsettledValues } from './replay-failed-classic-elb.js'; // prettier-ignore

export async function replayFailedOperationsUnbound(
  journaled: FailedOperation[],
  stateResources: Record<string, ResourceState>,
  stackName: string,
  ctx: RollbackExecutorContext,
  options: ReplayFailedOperationsOptions & { movedIdCleanups: MovedIdCleanupQueue }
): Promise<FailedOpReplayResult> {
  options.movedIdCleanups.records = stateResources;
  seedMayBeLive(options.movedIdCleanups, stateResources, { failed: journaled });
  // Replayed last to first. A secret whose revert generates a new value goes before its readers.
  const failedOps = [
    ...journaled.filter((op) => !regeneratesOnRevert(op)),
    ...journaled.filter(regeneratesOnRevert),
  ];
  const inlinePolicyWriters = options.inlinePolicyWriters ?? new RollbackInlinePolicyWriters();
  const result: FailedOpReplayResult = {
    failures: 0,
    warnings: 0,
    skipped: 0,
    interrupted: false,
    remainingFailedOps: [],
    skippedOps: [],
    orphaned: [],
    rolledBackCreates: [],
    leftInPlace: 0,
  };
  const { logger } = ctx;
  const rolledBack = { result, onRolledBackCreate: options.onRolledBackCreate };
  const resolver = new ReplayResolvers(ctx.region);
  const emitEnvelope = options.emitEnvelope === true && failedOps.length > 0;
  if (emitEnvelope) ctx.recordEvent?.({ eventType: 'ROLLBACK_STARTED', stackName });
  // Still pending = revert threw or never reached; reverted, deleted and skipped ops leave the journal.
  const pending = new Set<FailedOperation>();
  const newCopies = new NewCopyTracker(failedOps, pending);

  for (let i = failedOps.length - 1; i >= 0; i--) {
    if (options.isInterrupted?.()) {
      result.interrupted = true;
      for (let j = i; j >= 0; j--) pending.add(failedOps[j]!);
      break;
    }
    const op = failedOps[i]!;
    const classified = classifyFailedOp(op, stateResources, failedOps, options.revisionMoves);
    let action =
      ctx.foreignHolder === undefined
        ? classified
        : await recheckMismatchedFailedCreate(op, classified, stateResources, failedOps, ctx);
    if (classified === 'skip-failed-mismatch' && options.isInterrupted?.()) {
      result.interrupted = true;
      for (let j = i; j >= 0; j--) pending.add(failedOps[j]!);
      break;
    }
    // Per iteration and outside the try: the shared catch masks with it, and one op's secrets must
    // not mask another's.
    const secrets: RecordedSecretValues = new Map();
    const opMasker = createOpMasker(logger, secrets, ctx.logOnlyNeedlesFor?.(op.logicalId));
    const mask = opMasker.mask;
    const warnIdentity = identityWarner(logger, mask, op);
    const skipScope = { ctx, stackName, result, mask, stateResources };
    let createRollbackRoute: 'sdk' | 'cc-api' | undefined;
    const recordBefore = ownRecord(stateResources, op.logicalId);
    const skippedBefore = result.skipped;
    let landed = false;
    try {
      addRecordNames(opMasker, op, stateResources[op.logicalId]);
      refuseHeldBehindFailedOp(op, action, options.unrestoredReplacements, stackName, ctx);
      switch (action) {
        case 'skip-failed-noop':
          await skipFailedNoop(skipScope, op, options);
          await removeLeftoverMarker({ ...skipScope, op, secrets, resolver, options });
          break;
        case 'skip-failed-mismatch':
          skipFailedMismatch(skipScope, op);
          break;
        case 'skip-failed-replaced-deleted':
        case 'recreate-failed-replaced-deleted': {
          const restored = await replayReplacedDeleted(action, {
            ...skipScope,
            op,
            secrets,
            resolver,
            options,
            newCopy: options.newCopyOf?.(op) ?? newCopies.of(op),
            keepPending: () => pending.add(op),
          });
          if (restored === 'restored') {
            action = 'skip-failed-noop';
            await skipFailedNoop(skipScope, op, options);
          }
          break;
        }

        case 'skip-failed-superseded': {
          // Left alone under Retain it stays recorded: a later user delete strips unrecorded keys.
          if (
            effectiveDeletionPolicy(op.resourceType, op.deletionPolicy, op.attemptedProperties) ===
            'Retain'
          ) {
            await keepRetainedAccessKeys(op.resourceType, op.logicalId, op.physicalId);
          }
          logger.warn(
            safeMsg`  Rollback: Skipping failed CREATE of ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}) — it created ${mask(String(displayPhysicalId(op.resourceType, op.physicalId)))} before failing, and a later deploy or rollback may own a resource under that id now; if it is not in use, delete it manually`
          );
          recordRollbackSkip(
            skipScope,
            op,
            'The failed CREATE created its resource before failing, but a later deploy or rollback may own a resource under that id now, so the rollback left it as it is; manual attention may be required.'
          );
          noteKnownCopy(options.revisionMoves, op.physicalId);
          break;
        }

        case 'skip-failed-unknown': {
          if (skipNameTakenCreate(skipScope, logger, op)) break;
          logger.warn(
            `  Rollback: failed CREATE of ${safe(op.logicalId)} (${safe(op.resourceType)}) recorded no ` +
              `physical id — if it was partially created in AWS, delete it manually`
          );
          recordRollbackSkip(
            skipScope,
            op,
            'The failed CREATE recorded no physical id, so the rollback cannot address it; if it was partially created in AWS, delete it manually.'
          );
          break;
        }

        case 'skip-failed-absent': {
          logger.warn(
            `  Rollback: cannot revert failed UPDATE of ${safe(op.logicalId)} — no previous state ` +
              `available, skipping`
          );
          recordRollbackSkip(
            skipScope,
            op,
            'No previous state is available for the failed UPDATE, so there is nothing to revert it to.'
          );
          break;
        }

        case 'skip-failed-type-change': {
          logger.warn(
            `  Rollback: cannot revert failed UPDATE of ${shownLogicalId(op.logicalId)} in place — it was a ` +
              `Type change (${refusalResourceType(op.previousState?.resourceType)} -> ` +
              `${refusalResourceType(op.resourceType)}), ` +
              `which is a replacement, and its remote state is unknown. Inspect it with ` +
              `${proseQuoted(cdkdRemedy('cdkd drift'), '`')} and re-converge with ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')}. Skipping.`
          );
          recordRollbackSkip(
            skipScope,
            op,
            `The failed UPDATE was a Type change (${String(op.previousState?.resourceType)} -> ` +
              `${String(op.resourceType)}), which is a replacement, and its remote state is unknown, ` +
              `so it cannot be reverted in place.`
          );
          break;
        }

        case 'orphan-failed-create-retain': {
          // A replacement orphan's id holds what it replaced: never orphan or drop that record.
          const failedCreateRecord = failedOpOwnRecord(op, stateResources);
          const orphanProvisionedBy = effectiveProvisionedBy(failedCreateRecord, op.provisionedBy);
          createRollbackRoute = orphanProvisionedBy;
          // A kept access key with no record still gets one: delete guards read only recorded keys.
          const keptKey = failedCreateRecord === undefined ? keptAccessKeyRecord(op) : undefined;
          await noteRetainedResource(
            op.resourceType,
            op.logicalId,
            failedCreateRecord?.physicalId,
            op.physicalId
          );
          noteKnownCopy(options.revisionMoves, op.physicalId);
          noteRetainedCreate(options.movedIdCleanups.leftLiveReaders, op, failedCreateRecord);
          const orphanRecord = failedCreateRecord ?? keptKey;
          if (orphanRecord) {
            const orphaned = {
              logicalId: op.logicalId,
              orphanedAt: Date.now(),
              state: orphanRecord,
            };
            result.orphaned.push(orphaned);
            options.onOrphan?.(orphaned);
          }
          if (!recordUnderIdIsNotOwn(op, stateResources)) {
            delete stateResources[op.logicalId];
            noteRolledBackCreate(rolledBack, op, failedCreateRecord);
          }
          logger.info(
            `  Rollback: leaving partially-created ${safe(op.logicalId)} (${safe(op.resourceType)}) in AWS ` +
              `(DeletionPolicy: Retain)${op.physicalId ? safeMsg` as ${mask(String(displayPhysicalId(op.resourceType, op.physicalId)))}` : ''}` +
              (failedCreateRecord
                ? ' — removed from state'
                : keptKey
                  ? ' — it was never in state; recorded as a rollback orphan'
                  : ' — it was never in state')
          );
          await options.afterOp?.(op.logicalId);
          ctx.recordEvent?.({
            eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
            stackName,
            operation: 'CREATE',
            logicalId: op.logicalId,
            resourceType: op.resourceType,
            ...(orphanProvisionedBy && { provisionedBy: orphanProvisionedBy }),
          });
          break;
        }

        case 'delete-failed-create':
        case 'delete-failed-create-with-final-snapshot': {
          const failedCreateRecord = failedOpOwnRecord(op, stateResources);
          const deleteProvisionedBy = effectiveProvisionedBy(failedCreateRecord, op.provisionedBy);
          // Must precede the final-snapshot preparation, which names the snapshot after the id.
          if (
            rollbackCannotAddress(
              failedCreateRecord,
              op.resourceType,
              deleteProvisionedBy,
              op.physicalId
            )
          ) {
            skipUnaddressableReplay(
              skipScope,
              logger,
              op,
              'delete partially-created resource',
              failedCreateRecord ? 'record' : 'journal'
            );
            break;
          }
          if (await keptForAnotherHolder(skipScope, logger, op, op.physicalId!)) {
            pending.add(op);
            break;
          }
          if (ctx.foreignHolder === undefined && createMayReturnTokenHolder(op)) {
            logger.warn(
              safeMsg`  Rollback: Keeping created resource ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}) ` +
                safeMsg`\u2014 the template declares a ClientToken, so AWS may have returned ${mask(String(displayPhysicalId(op.resourceType, op.physicalId)))}, which existed before this deploy. If this deploy created it and it is not in use, delete it by hand; the rollback journal keeps it.`
            );
            recordRollbackSkip(
              skipScope,
              op,
              'The template declares a ClientToken, so AWS may have returned an existing resource, and the rollback did not delete it.'
            );
            pending.add(op);
            break;
          }
          // Must precede the final snapshot and `deleting` line: a kept resource gets neither.
          const orphanDeleteChecked =
            op.physicalIdRecoveredFromError === true &&
            ctx.foreignHolder !== undefined &&
            ctx.orphanDeleteProven?.has(op) !== true;
          if (orphanDeleteChecked) {
            const verdict = await journaledOrphanKeepReason(
              { ...op, physicalId: op.physicalId! },
              ctx.foreignHolder!,
              ctx
            );
            // The checks above can take a while; a stop asked for meanwhile must not start a delete.
            if (options.isInterrupted?.()) {
              result.interrupted = true;
              pending.add(op);
              break;
            }
            if (verdict === 'gone') {
              confirmGone(options.movedIdCleanups, op.logicalId, failedCopyOf(op));
              logger.info(
                safeMsg`  Rollback: partially-created ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}) is already gone — nothing to delete`
              );
              if (!recordUnderIdIsNotOwn(op, stateResources)) {
                delete stateResources[op.logicalId];
                noteRolledBackCreate(rolledBack, op, failedCreateRecord);
              }
              await options.afterOp?.(op.logicalId);
              ctx.recordEvent?.({
                eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
                stackName,
                operation: 'CREATE',
                logicalId: op.logicalId,
                resourceType: op.resourceType,
                ...(deleteProvisionedBy && { provisionedBy: deleteProvisionedBy }),
              });
              break;
            }
            if (verdict !== undefined && 'retry' in verdict) {
              throw new Error(
                `${String(displayPhysicalId(op.resourceType, op.physicalId))} is not deleted: ${verdict.retry}. The journal keeps it for ` +
                  `a re-run; ${proseQuoted(cdkdRemedy('cdkd rollback', '--drop-failed'), '`')} removes only that record and leaves the ` +
                  `resource in AWS`
              );
            }
            if (verdict !== undefined) {
              const keep = verdict.keep;
              const finish = verdict.finish ?? 'if it is not in use, delete it by hand';
              logger.warn(
                safeMsg`  Rollback: Skipping failed CREATE of ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}) — it created ${mask(String(displayPhysicalId(op.resourceType, op.physicalId)))} before failing, but ${keep}. It is left in AWS: ${finish}`
              );
              recordRollbackSkip(
                skipScope,
                op,
                `The failed CREATE created its resource before failing, but ${keep}, so it is left in AWS; ${finish}.`
              );
              noteKnownCopy(options.revisionMoves, op.physicalId);
              break;
            }
          }
          createRollbackRoute = deleteProvisionedBy;
          // An unsnapshottable shape is refused, never plain-deleted: a half-created resource may
          // become snapshot-able for a re-run.
          const snapshotPolicy = action === 'delete-failed-create-with-final-snapshot';
          const takeFinalSnapshot = snapshotPolicy && ctx.skipFinalSnapshot !== true;
          let finalSnapshotIdentifier: string | undefined;
          if (takeFinalSnapshot) {
            finalSnapshotIdentifier = await prepareCreateRollbackFinalSnapshot(
              op,
              deleteProvisionedBy,
              ctx,
              mask,
              op.attemptedProperties,
              {
                ...(failedCreateRecord === undefined &&
                  stateResources[op.logicalId] !== undefined && { recordNamesAnother: true }),
                recordedAttributes: failedCreateRecord?.attributes,
              }
            );
          }
          logger.info(
            `  Rollback: deleting partially-created ${safe(op.logicalId)} (${safe(op.resourceType)})` +
              (takeFinalSnapshot ? ' — DeletionPolicy: Snapshot' : '') +
              (snapshotPolicy && !takeFinalSnapshot
                ? ' — DeletionPolicy: Snapshot NOT taken (--skip-final-snapshot)'
                : '')
          );
          const { provider, provisionedBy: deleteRoutedVia } = ctx.providerRegistry.getProviderFor({
            resourceType: op.resourceType,
            provisionedBy: deleteProvisionedBy,
          });
          // Delete reads template guard opt-ins (auto-delete tags, EmptyOnDelete) from these
          // properties; not re-resolved, as no secret is needed.
          const failedCreateClaimed = inlinePolicyWriters.claimedFor(
            op.resourceType,
            op.logicalId,
            stateResources
          );
          // Only on a resource proven to be the failed CREATE's: AWS's protection refusal is the
          // last guard on a reused name.
          const removeProtection =
            ctx.removeProtection === true &&
            protectionRemovalProven(
              op,
              orphanDeleteChecked || ctx.orphanDeleteProven?.has(op) === true
            );
          const failedCreateDeleteProps = await convertDeleteBag(
            op.resourceType,
            op.attemptedProperties,
            [secrets, ctx.logOnlyNeedlesFor?.(op.logicalId)],
            failedCreateRecord
          );
          const maskedLeaves = maskedLeafCoordinatesOf(op.attemptedProperties ?? {});
          const noEchoValues = await failedCreateNoEchoValues(ctx, op, maskedLeaves);
          const sendFailedCreateDelete = gatedDeleteSend({
            target: {
              kind: 'failed-create',
              logicalId: op.logicalId,
              physicalId: op.physicalId!,
              resourceType: op.resourceType,
              properties: op.attemptedProperties ?? {},
              provisionedBy: op.provisionedBy,
            },
            registry: options.movedIdCleanups,
            provider,
            resourceType: op.resourceType,
            properties: failedCreateDeleteProps,
            context: {
              expectedRegion: ctx.region,
              maskStackSecretNames: replayStackMask({ ctx, op, secrets }),
              stackHoldersStillAttached: true,
              ...(removeProtection && { removeProtection: true }),
              ...(failedCreateClaimed && { inlinePolicyClaimed: failedCreateClaimed }),
              ...(finalSnapshotIdentifier !== undefined && { finalSnapshotIdentifier }),
              ...(ctx.skipFinalSnapshot === true && { skipFinalSnapshot: true }),
              deletionPolicy: snapshotPolicy ? 'Snapshot' : 'Delete',
              ...(failedCreateRecord === undefined &&
                (stateResources[op.logicalId] !== undefined || ctx.recordNamesAnother === true) && {
                  recordNamesAnother: true,
                }),
              recordedAttributes: failedCreateRecord?.attributes,
              recordedCreateOnlyDrops: failedCreateRecord?.acceptedCreateOnlyDrops,
              recordedNoEchoLeaves: nonEmptyOrUndefined([
                ...maskedLeaves,
                ...(failedCreateRecord?.noEchoLeaves ?? []),
              ]),
              recordedTypedPayloadLeaves:
                failedCreateRecord?.typedPayloadLeaves ?? op.typedPayloadLeaves,
              recordedCustomResourceStackId:
                failedCreateRecord?.customResourceStackId ?? op.customResourceStackId,
              ...(noEchoValues && { noEchoDeleteValues: noEchoValues }),
              ...owedDeleteContext(failedCreateRecord),
              ...(op.physicalIdRecoveredFromError === true && {
                failedCreateOrphan: true,
                ...(op.resourceType === 'AWS::DynamoDB::Table' &&
                  op.createdResourceIdentity && {
                    failedCreateTableId: op.createdResourceIdentity,
                  }),
                resolveAttemptedProperties: () =>
                  resolveReplayProps(op.attemptedProperties, resolver, secrets, ctx, op.logicalId, attemptedRecordOf(op)), // prettier-ignore
                ...(ctx.writtenThisRun !== undefined && { writtenThisRun: ctx.writtenThisRun }),
              }),
              maskSecrets: mask,
            },
            printing: { ctx, op, secrets },
            retry: { logger, isInterrupted: options.isInterrupted, mask, removeProtection },
            marks: { marks: failedCreateRecord && ctx.deleteMarks },
          });
          const failedCreateDelete = await (options.ownDeadline === true
            ? withOwnDeleteDeadline(
                {
                  logicalId: op.logicalId,
                  resourceType: op.resourceType,
                  region: ctx.region,
                  minTimeoutMs: deleteMinTimeoutMs({
                    providerRegistry: ctx.providerRegistry,
                    provider,
                    resourceType: op.resourceType,
                    provisionedBy: deleteProvisionedBy,
                    context: {
                      ...(finalSnapshotIdentifier !== undefined && { finalSnapshotIdentifier }),
                      ...(ctx.skipFinalSnapshot === true && { skipFinalSnapshot: true }),
                      ...(removeProtection && { removeProtection: true }),
                      deletionPolicy: snapshotPolicy ? 'Snapshot' : 'Delete',
                    },
                  }),
                  label: `Partially-created ${shownLogicalId(op.logicalId)}`,
                  warn: (message) => logger.warn(mask(message)),
                },
                sendFailedCreateDelete
              )
            : sendFailedCreateDelete());
          throwIfDeleteSkipped(
            failedCreateDelete,
            op.logicalId,
            op.physicalId!,
            'while deleting the partially-created resource',
            {
              ctx,
              stackName,
              resourceType: op.resourceType,
              provisionedBy: deleteRoutedVia,
              mask,
            }
          );
          const leftInPlace = deleteLeftInPlace(failedCreateDelete);
          if (leftInPlace !== undefined) {
            logger.warn(
              safeMsg`  Rollback: deleted partially-created ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}) only in part — ${leftInPlace}; manual attention may be required`
            );
            result.warnings++;
            result.leftInPlace++;
          } else
            logger.info(safeMsg`  Rollback: ${shownLogicalId(op.logicalId)} deleted successfully`);
          if (!recordUnderIdIsNotOwn(op, stateResources)) {
            delete stateResources[op.logicalId];
            noteRolledBackCreate(rolledBack, op, failedCreateRecord);
          }
          await options.afterOp?.(op.logicalId);
          ctx.recordEvent?.({
            eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
            stackName,
            operation: 'CREATE',
            logicalId: op.logicalId,
            resourceType: op.resourceType,
            ...(deleteProvisionedBy && { provisionedBy: deleteProvisionedBy }),
          });
          break;
        }

        case 'revert-failed-update': {
          const current = stateResources[op.logicalId]!;
          let prev = op.previousState!;
          if (
            !requireRestorableBaseline(prev.properties, logger, {
              logicalId: op.logicalId,
              consequence:
                'be applied as a complete desired state: a patch provider removes every property, and an SDK provider may reset a subset or replace the resource',
              remedy:
                `Inspect it with ${proseQuoted(cdkdRemedy('cdkd drift'), '`')} (this op died mid-flight, so its remote state is ` +
                `unknown) and re-converge with ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'), '`')} or ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')}.`,
              retry: `re-running ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')} retries this op (a plain \`cdkd rollback\` replays only the COMPLETED ops and then pops the whole segment, discarding this record)`,
            })
          ) {
            recordRollbackSkip(skipScope, op, ABSENT_BASELINE_SKIP_CAUSE);
            break;
          }
          if (
            rollbackCannotAddress(
              current,
              op.resourceType,
              op.provisionedBy ?? current.provisionedBy,
              current.physicalId
            )
          ) {
            skipUnaddressableReplay(skipScope, logger, op, 'force-revert failed UPDATE of');
            break;
          }
          const own = options.previousFromRecord?.get(op.logicalId);
          const fromRecord = own !== undefined;
          const sentOwn = options.ownUpdateAsSent?.get(op.logicalId);
          const asSent = sentOwn !== undefined;
          const neverAttempted = replacedOldResource(op);
          const attemptedBag = fromRecord || neverAttempted ? undefined : op.attemptedProperties;
          const undoneOp = neverAttempted ? { ...op, attemptedProperties: undefined } : op;
          if (neverAttempted) await assertOldResourceIntact(ctx, op, current, fromRecord);
          const preWrite = classicElbPreWrite(op, fromRecord, ctx.region);
          const revertUnsettled = fromRecord
            ? { ...unsettledOf(own), ...classicElbForwardValues(op, own, preWrite) }
            : asSent
              ? unsettledOf(sentOwn)
              : unsettledContextOf(current, prev);
          logger.info(revertStartLine(op, own, asSent));
          const { provider, provisionedBy: revertVia } = ctx.providerRegistry.getProviderFor({
            resourceType: op.resourceType,
            provisionedBy: op.provisionedBy ?? current.provisionedBy,
          });
          const keptWarnings: string[] = [];
          const kept: string[] = [];
          const keepOp = { ...undoneOp, revertVia, unsettledNames: own?.names };
          const keepLive = (state: ResourceState, warn: (message: string) => void) =>
            keepLiveCcRemovals(provider, keepOp, current.physicalId, state, { removedFrom: attemptedBag ?? current.properties, current, mask, held: kept, warn }); // prettier-ignore
          const earlier = await earlierValuesOfRefusedRemovals({
            ...{ provider, logicalId: op.logicalId, resourceType: op.resourceType },
            ...{ restored: prev, current, revertVia },
            removedFrom: sentByFailedUpdate(current, undoneOp, own),
          });
          const sending = await keepLive(withValues(prev, earlier), (message) => {
            keptWarnings.push(message);
          });
          prev = withoutValues(sending, earlier);
          const converge = withForwardRemovals(revertUnsettled, prev, attemptedBag ?? current.properties, revertVia, () => ctx.ownsEveryAttempt?.(op.logicalId) === true && op.attemptedProperties !== undefined && !ownMarksLost(op, current)); // prettier-ignore
          // The provider's previous side is the ATTEMPTED properties, not `prev`, so a patch-based
          // provider generates ops that undo what was partially applied.
          const noEcho = await substituteMarkedNoEchoLeaves({
            desired: await resolveReplayProps(sending.properties, resolver, secrets, ctx, op.logicalId, sending), // prettier-ignore
            baseline: sending,
            live: current,
            logicalId: op.logicalId,
            ctx,
            secrets,
            routedVia: [op.provisionedBy ?? current.provisionedBy, revertVia],
            stackName,
          });
          const resolvedProps = noEcho.desired;
          refuseMaskedReplayBaseline(resolvedProps, op.logicalId, noEcho.inert);
          const undone = attemptedBag ?? current.properties;
          const undoneRecord = attemptedBag === undefined ? current : attemptedRecordOf(op);
          const resolvedPrevious = await withUnsentReferences(
            op.resourceType,
            noEcho.onPreviousSide(
              await resolveReplayProps(undone, resolver, secrets, ctx, op.logicalId, undoneRecord)
            ),
            resolvedProps,
            { previous: undone, restored: sending.properties }
          );
          // Keys an earlier failed deploy left unsettled are excluded on both sides, so this
          // revert undoes nothing of that deploy's.
          const excludedKeys = excludedAsEarlier(prev, sentOwn, own?.lateSuccess === true);
          const attemptedProps =
            resolvedPrevious && withKeysFrom(resolvedPrevious, resolvedProps, excludedKeys);
          if (excludedKeys.length > 0) logger.warn(leftUnsettledLine(op, excludedKeys));
          recordNestedStackParameterExpressions(
            secrets,
            op.resourceType,
            resolvedProps,
            prev.properties,
            'state-derived'
          );
          nameBothSides(opMasker, op, [
            [resolvedProps, [prev.physicalId]],
            [attemptedProps, [current.physicalId, op.physicalId]],
          ]);
          refuseKeptPlaintextSecrets(resolvedProps, kept, mask, op.logicalId);
          for (const message of keptWarnings) logger.warn(mask(message));
          const revertFailedClaimed = inlinePolicyWriters.claimedFor(
            op.resourceType,
            op.logicalId,
            stateResources
          );
          // The update must run under the prefix setting that derives this resource's own id.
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
          const owed = owedMarks();
          let replacing = false;
          let keptRecord: Promise<ResourceState> | undefined;
          const inUpdate = replayInUpdateRepoint({ logicalId: op.logicalId, stateResources, current, restored: () => keptRecord ?? prev, finish: (record) => withNameGenerationReached(record, op.logicalId, op.nameGeneration), ctx, hooks: options.movedIdCleanups, afterOp: options.afterOp, secrets, stackName, inlinePolicyClaimed: revertFailedClaimed, onReplace: () => (replacing = true) }); // prettier-ignore
          const tagSends: TagSend[] = [];
          const sendRevert = (desired: Record<string, unknown>) =>
            inOriginalPrefix(() =>
              collectingTagSends(tagSends, () =>
                undoSent(
                  {
                    provider,
                    ...{ logicalId: op.logicalId, resourceType: op.resourceType },
                    physicalId: current.physicalId,
                    recordedProperties: current.properties ?? {},
                    previous: attemptedProps ?? {},
                    desired,
                    ...undoScope(op, current, sentOwn, attemptedProps, resolvedProps),
                    mayResend: () => !replacing && options.isInterrupted?.() !== true,
                    warn: (message) => logger.warn(mask(message)),
                  },
                  (previousSide) =>
                    updateWithRollbackRetry(
                      provider,
                      [
                        op.logicalId,
                        current.physicalId,
                        op.resourceType,
                        desired,
                        previousSide,
                        {
                          maskSecrets: createSecretMasker(secrets),
                          maskStackSecretNames: replayStackMask({ ctx, op, secrets }),
                          expectedRegion: ctx.region,
                          replayingState: true,
                          ...(attemptedBag !== undefined && { previousIsAttempted: ownMarksLost(op, current) ? ('marks-lost' as const) : (true as const) }), // prettier-ignore
                          markAttempted: owed.markAttempted,
                          ...inUpdate.hooks,
                          recordedAttributes: current.attributes,
                          recordedCreateOnlyDrops: current.acceptedCreateOnlyDrops,
                          ...(revertFailedClaimed && { inlinePolicyClaimed: revertFailedClaimed }),
                          ...converge,
                          ...revertUnsettledValues({ op, prev, attemptedBag, current, fromRecord, names: converge.unsettledProperties }), // prettier-ignore
                          typedPayloadLeaves: prev.typedPayloadLeaves,
                          recordedCustomResourceStackId: current.customResourceStackId,
                          ...restoredObservedContext(prev),
                          ...(kept.length > 0 && { replayKeptProperties: new Set(kept) }),
                          ...revertUpdatePolicyContext(op.updatePolicy),
                        },
                      ],
                      op.logicalId,
                      logger,
                      options.isInterrupted,
                      secrets,
                      mask,
                      ctx.logOnlyNeedlesFor?.(op.logicalId)
                    )
                )
              )
            );
          const sentOnce = inUpdate.repoint.around(sendRevert);
          const reverted = await sendEarlierOrKeep({
            ...{ logicalId: op.logicalId, resourceType: op.resourceType, earlier },
            ...{ desired: resolvedProps, record: prev },
            ...{ isInterrupted: options.isInterrupted, mask, logger, send: sentOnce },
            keep: (record) =>
              (keptRecord = keepLive(record, (message) => {
                if (!keptWarnings.includes(message)) logger.warn(mask(message));
              })),
            refuseSecrets: (bag) => refuseKeptPlaintextSecrets(bag, kept, mask, op.logicalId),
          }).catch((error: unknown) => {
            stateResources[op.logicalId] = owed.keptOn(stateResources[op.logicalId]!);
            throw error;
          });
          const { result: revertFailedResult, desired: desiredProps } = reverted;
          prev = reverted.record;
          // NoEcho needles from returned attributes must be recorded before the redaction below.
          if (revertFailedResult)
            recordNoEchoAttributeValues(revertFailedResult, secrets, desiredProps);
          stateResources[op.logicalId] = maskRestoredNoEchoRecord(
            redactRollbackRecord(
              withNameGenerationReached(
                await withRefreshedObservedBaseline(
                  withRegeneratedVersions(
                    recordAfterRollbackUpdate(
                      restoredOnUpdatedId(prev, current),
                      revertFailedResult,
                      warnIdentity,
                      { held: op.previousState!, sent: desiredProps }
                    ),
                    resolver,
                    secrets,
                    ctx.region
                  ),
                  {
                    provider,
                    routedTo: revertVia,
                    providerRegistry: ctx.providerRegistry,
                    op: undoneOp,
                    sent: own && { from: current.properties, names: own.names },
                    tagSends,
                    leftOut: revertFailedResult?.leftOutProperties,
                    desiredProps: reverted.template,
                    sentBeside: reverted.beside,
                    restored: prev,
                    stateResources,
                    secrets,
                    noEcho,
                    mask,
                    logger,
                    inScope: inOriginalPrefix,
                    capture: ctx.captureObservedState,
                    otherStacks: ctx.otherStacks,
                    publicTokens: new Set([ctx.region, stackName]),
                    ...putBackAfter(revertFailedResult, {
                      provider,
                      op: undoneOp,
                      physicalId: current.physicalId,
                      forwardProps: attemptedProps,
                      applied: false,
                      restored: prev,
                      current,
                      maskStackSecretNames: replayStackMask({ ctx, op, secrets }),
                      shared: {},
                      ctx,
                      isInterrupted: options.isInterrupted,
                      secrets,
                      mask,
                      inScope: inOriginalPrefix,
                    }),
                  }
                ),
                op.logicalId,
                op.nameGeneration
              ),
              secrets,
              new Set([ctx.region, stackName]),
              prev.properties,
              prev.attributes
            ),
            prev,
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
                revertFailedResult
              ),
              desired: desiredProps,
              ...(converge.unsettledItems !== undefined && {
                attemptedItems: itemsNotReported(converge.unsettledItems, revertFailedResult),
              }),
              restoredObserved: prev.observedProperties,
              baseline: restoredBaseline(op.previousState!, desiredProps),
              heldNames: revertFailedResult?.heldNames,
              keptMembers: keptForRevert(
                revertFailedResult?.keptMembers,
                desiredProps,
                op.previousState
              ),
              forwardProperties: attemptedBag ?? current.properties,
            },
            (message) => logger.warn(mask(message))
          );
          const provenWhole = noneUnsettled(stateResources[op.logicalId]);
          // Names an earlier failed deploy left unsettled were not converged here, so they stay,
          // even ones this run shares.
          if (fromRecord || asSent) {
            stateResources[op.logicalId] = withUnsettledItems(
              withUnsettledProperties(stateResources[op.logicalId]!, unsettledPropertiesOf(prev)),
              withoutCreatedHeldBefore(
                op.resourceType,
                unsettledItemsOf(prev),
                op.attemptedProperties,
                preWrite
              )
            );
          }
          getStackRecords()?.ccCreateKeys?.record(op.logicalId, stateResources[op.logicalId]);
          if (updatePartialReason(revertFailedResult) === undefined) {
            inlinePolicyWriters.record(
              op.logicalId,
              'update',
              stateResources[op.logicalId]!,
              !deepEqual(
                prev.properties?.['Policies'],
                (attemptedBag ?? current.properties)?.['Policies']
              ),
              revertVia
            );
          }
          const revertFailedPartial = updatePartialReason(revertFailedResult);
          if (revertFailedPartial !== undefined) {
            logger.warn(
              mask(
                `  Rollback: ${safe(op.logicalId)} reverted, ${updatePartialMessage(revertFailedPartial)}`
              )
            );
          } else {
            logger.info(`  Rollback: ${safe(op.logicalId)} reverted successfully`);
            landed = provenWhole;
          }
          if (regeneratesOnRevert(op)) noteRegeneratedNow(regeneratedSecretAddresses(op));
          if (stateResources[op.logicalId]?.physicalId !== current.physicalId) {
            noteKnownCopy(options.revisionMoves, current.physicalId);
          }
          await queueMovedIdCleanup(
            options.movedIdCleanups,
            skipScope,
            op,
            current,
            revertFailedResult,
            {
              provider,
              provisionedBy: revertVia,
              secrets,
            }
          );
          await options.afterOp?.(op.logicalId);
          ctx.recordEvent?.({
            eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
            stackName,
            operation: 'UPDATE',
            logicalId: op.logicalId,
            resourceType: op.resourceType,
            ...(op.provisionedBy && { provisionedBy: op.provisionedBy }),
            ...(revertFailedPartial !== undefined && {
              reason: mask(revertFailedPartial),
            }),
          });
          break;
        }
      }
    } catch (revertError) {
      if (op.changeType === 'UPDATE' && stateResources[op.logicalId] !== undefined) {
        stateResources[op.logicalId] = recordAfterMovedFailure(
          stateResources[op.logicalId]!,
          revertError,
          op.logicalId,
          op.previousState?.properties
        );
      }
      const scope = { ...skipScope, secrets, resolver, options, createRollbackRoute };
      await settleFailedOpRevertError(action, op, revertError, scope, pending);
    }
    if (result.skipped > skippedBefore) result.skippedOps!.push(op);
    const revertLanded = (landed || action === 'skip-failed-noop') && !pending.has(op);
    settleRevertedAttempt(options.movedIdCleanups, op, revertLanded, landed);
    newCopies.noteOutcome(op, action, result.skipped > skippedBefore);
    inlinePolicyWriters.noteOutcome(
      op,
      failedOpSettledItsRecord(op, action, stateResources, recordBefore, pending)
    );
  }
  // No put-back here: the caller's `replayRollback` does it next, unless interrupted: warn now.
  if (result.interrupted) {
    await restoreHeldInlinePolicies(inlinePolicyWriters, stateResources, stackName, ctx, result, {
      refuseAll: true,
    });
  }
  if (emitEnvelope) ctx.recordEvent?.({ eventType: 'ROLLBACK_FINISHED', stackName });
  result.remainingFailedOps = journaled.filter((op) => pending.has(op));
  result.newCopyOf = (op) => newCopies.of(op);
  return result;
}
