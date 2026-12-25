import { noteRegeneratedNow } from './regenerated-scope.js';
import { regeneratedSecretAddresses, regeneratesOnRevert } from './regenerated-secrets.js';
import { deleteMinTimeoutMs, withOwnDeleteDeadline } from '../own-delete-deadline.js';
import { undoSent } from '../refused-undo.js';
import { createMayReturnTokenHolder } from './orphan-identity.js';
import { recordAfterMovedFailure } from '../../provisioning/cloud-control/moved-identifier.js';
import { getStackRecords } from '../stack-records-scope.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { identityWarner } from '../../provisioning/recorded-identity.js';
import { revertUpdatePolicyContext } from '../deploy-engine/update-policy.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import {
  journaledOrphanKeepReason,
  nonEmptyOrUndefined,
  ownMarksLost,
  ownRecord,
  protectionRemovalProven,
  withKeysFrom,
  type ReplayFailedOperationsOptions,
} from './replay-failed-checks.js';
import { CLASSIC_ELB_RESOURCE_TYPE } from '../../provisioning/cloud-control/elb-classic-policy-detach.js';
import { takePreWriteAttachments } from '../../provisioning/cloud-control/elb-classic-pre-write.js';
import { withoutCreatedHeldBefore } from '../../provisioning/cloud-control/elb-classic-held-before.js';
import { nameGenerationOf, withNameGenerationReached } from '../../state/name-generation.js';
import { noteRolledBackCreate, replayStackMask, withReplayDeletePrinting } from './replay-scope.js';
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
import type { RollbackExecutorContext, FailedOperation, FailedOpReplayResult } from './types.js';
import { ReplayResolvers, redactRollbackRecord } from './replay-secrets.js';
import {
  deepEqual,
  classifyFailedOp,
  failedOpOwnRecord,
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
  resolveReplayProps,
  refuseMaskedReplayBaseline,
  withRegeneratedVersions,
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
import { queueMovedIdCleanup } from './replay-moved-id-cleanup.js';
import { maskRestoredNoEchoRecord, substituteMarkedNoEchoLeaves } from './replay-noecho.js';
import { safeMsg } from '../../utils/display-safe.js';
import { deleteLeftInPlace } from '../delete-outcome.js';
import {
  itemsNotReported,
  owedMarks,
  unsettledContextOf,
  unsettledItemsOf,
  recordedUnsettledValues,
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
import { deleteWithRollbackRetry, restoredOnUpdatedId } from './replay-retry.js';
import { NewCopyTracker, replayReplacedDeleted } from './replay-failed-replaced-deleted.js';
import { skipFailedMismatch, skipFailedNoop } from './replay-failed-skips.js';
import { skipNameTakenCreate } from './replay-failed-name-taken.js';
import { keepRetainedAccessKeys } from '../stack-access-keys.js';
import { classicElbForwardValues, classicElbOwnedAttempt } from './replay-failed-classic-elb.js';

export async function replayFailedOperationsUnbound(
  journaled: FailedOperation[],
  stateResources: Record<string, ResourceState>,
  stackName: string,
  ctx: RollbackExecutorContext,
  options: ReplayFailedOperationsOptions = {}
): Promise<FailedOpReplayResult> {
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

  // Still pending = revert threw or never reached (interrupt). Reverted, deleted and skipped ops
  // leave the journal.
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
    const action =
      ctx.foreignHolder === undefined
        ? classified
        : await recheckMismatchedFailedCreate(op, classified, stateResources, failedOps, ctx);
    if (classified === 'skip-failed-mismatch' && options.isInterrupted?.()) {
      result.interrupted = true;
      for (let j = i; j >= 0; j--) pending.add(failedOps[j]!);
      break;
    }
    /**
     * Per iteration and outside the try: the shared catch masks with it, and one op's secrets must
     * not mask another's.
     */
    const secrets: RecordedSecretValues = new Map();
    const opMasker = createOpMasker(logger, secrets, ctx.logOnlyNeedlesFor?.(op.logicalId));
    const mask = opMasker.mask;
    const warnIdentity = identityWarner(logger, mask, op);
    const skipScope = { ctx, stackName, result, mask, stateResources };
    let createRollbackRoute: 'sdk' | 'cc-api' | undefined;
    const recordBefore = ownRecord(stateResources, op.logicalId);
    const skippedBefore = result.skipped;
    try {
      addRecordNames(opMasker, op, stateResources[op.logicalId]);
      switch (action) {
        case 'skip-failed-noop':
          skipFailedNoop(skipScope, op, options);
          break;

        case 'skip-failed-mismatch':
          skipFailedMismatch(skipScope, op);
          break;

        case 'skip-failed-replaced-deleted':
        case 'recreate-failed-replaced-deleted': {
          await replayReplacedDeleted(action, {
            ...skipScope,
            op,
            secrets,
            resolver,
            options,
            newCopy: options.newCopyOf?.(op) ?? newCopies.of(op),
            keepPending: () => pending.add(op),
          });
          break;
        }

        case 'skip-failed-superseded': {
          // Left alone under Retain, it is still recorded: a later user delete strips
          // unrecorded keys.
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
          // A replacement orphan's logical id holds the resource it was replacing: never orphan or
          // drop that record.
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
          // Must precede the final snapshot and `deleting` line: a kept resource is neither
          // snapshotted nor announced.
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
          const deleteFailedCreate = (): ReturnType<typeof provider.delete> =>
            withReplayDeletePrinting({ ctx, op, secrets }, () =>
              provider.delete(
                op.logicalId,
                op.physicalId!,
                op.resourceType,
                failedCreateDeleteProps,
                {
                  expectedRegion: ctx.region,
                  maskStackSecretNames: replayStackMask({ ctx, op, secrets }),
                  stackHoldersStillAttached: true,
                  ...(removeProtection && { removeProtection: true }),
                  ...(failedCreateClaimed && { inlinePolicyClaimed: failedCreateClaimed }),
                  ...(finalSnapshotIdentifier !== undefined && { finalSnapshotIdentifier }),
                  ...(ctx.skipFinalSnapshot === true && { skipFinalSnapshot: true }),
                  deletionPolicy: snapshotPolicy ? 'Snapshot' : 'Delete',
                  ...(failedCreateRecord === undefined &&
                    stateResources[op.logicalId] !== undefined && { recordNamesAnother: true }),
                  recordedAttributes: failedCreateRecord?.attributes,
                  recordedCreateOnlyDrops: failedCreateRecord?.acceptedCreateOnlyDrops,
                  recordedNoEchoLeaves: nonEmptyOrUndefined([
                    ...maskedLeafCoordinatesOf(op.attemptedProperties ?? {}),
                    ...(failedCreateRecord?.noEchoLeaves ?? []),
                  ]),
                  recordedTypedPayloadLeaves: failedCreateRecord?.typedPayloadLeaves,
                  recordedCustomResourceStackId: failedCreateRecord?.customResourceStackId,
                  ...owedDeleteContext(failedCreateRecord),
                  ...(op.physicalIdRecoveredFromError === true && {
                    failedCreateOrphan: true,
                    ...(op.resourceType === 'AWS::DynamoDB::Table' &&
                      op.createdResourceIdentity && {
                        failedCreateTableId: op.createdResourceIdentity,
                      }),
                    resolveAttemptedProperties: () =>
                      resolveReplayProps(
                        op.attemptedProperties,
                        resolver,
                        secrets,
                        ctx,
                        op.logicalId
                      ),
                    ...(ctx.writtenThisRun !== undefined && { writtenThisRun: ctx.writtenThisRun }),
                  }),
                  maskSecrets: mask,
                }
              )
            );
          const sendFailedCreateDelete = (): ReturnType<typeof provider.delete> =>
            deleteWithRollbackRetry(provider, deleteFailedCreate, op.logicalId, {
              logger,
              isInterrupted: options.isInterrupted,
              mask,
              removeProtection,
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
          // Ownership needs ELB's read just before the update wrote: a saved observation can be stale.
          const preWrite =
            fromRecord &&
            op.resourceType === CLASSIC_ELB_RESOURCE_TYPE &&
            op.physicalId !== undefined
              ? takePreWriteAttachments(ctx.region, op.physicalId)
              : undefined;
          const revertUnsettled = fromRecord
            ? own.names.size === 0
              ? {}
              : {
                  unsettledProperties: own.names,
                  ...(own.items.size > 0 && { unsettledItems: own.items }),
                  ...classicElbForwardValues(op, own, preWrite),
                }
            : asSent
              ? sentOwn.names.size === 0
                ? {}
                : {
                    unsettledProperties: sentOwn.names,
                    ...(sentOwn.items.size > 0 && { unsettledItems: sentOwn.items }),
                  }
              : unsettledContextOf(current, prev);
          logger.info(
            asSent
              ? `  Rollback: reverting the failed UPDATE of ${safe(op.logicalId)} (${safe(op.resourceType)}), ` +
                  `which AWS had accepted in part or in full, to its pre-deploy properties`
              : !fromRecord
                ? `  Rollback: force-reverting failed UPDATE of ${safe(op.logicalId)} (${safe(op.resourceType)}) ` +
                  `to its pre-deploy properties (--revert-failed; remote state is unknown)`
                : own.lateSuccess
                  ? `  Rollback: reverting the failed UPDATE of ${safe(op.logicalId)} (${safe(op.resourceType)}), ` +
                    `whose call completed after the deploy gave up on it, to its pre-deploy properties`
                  : `  Rollback: reverting what the failed UPDATE of ${safe(op.logicalId)} (${safe(op.resourceType)}) ` +
                    `left unsettled (${[...own.names].map(safe).join(', ')}) to its pre-deploy properties`
          );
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
          const converge = withForwardRemovals(revertUnsettled, prev, attemptedBag ?? current.properties, revertVia); // prettier-ignore
          // The provider's previous side is the ATTEMPTED properties, not `prev`, so a patch-based
          // provider generates ops that undo what was partially applied.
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
            routedVia: [op.provisionedBy ?? current.provisionedBy, revertVia],
            stackName,
          });
          const resolvedProps = noEcho.desired;
          refuseMaskedReplayBaseline(resolvedProps, op.logicalId, noEcho.inert);
          const resolvedPrevious = noEcho.onPreviousSide(
            await resolveReplayProps(
              attemptedBag ?? current.properties,
              resolver,
              secrets,
              ctx,
              op.logicalId,
              attemptedBag === undefined ? current : undefined
            )
          );
          // Keys an earlier failed deploy left unsettled are excluded on both sides, so this
          // revert undoes nothing of that deploy's.
          const excludedKeys =
            own?.lateSuccess === true || asSent
              ? [...unsettledPropertiesOf(prev)].filter((name) => !sentOwn?.names.has(name))
              : [];
          const attemptedProps =
            excludedKeys.length === 0 || resolvedPrevious === undefined
              ? resolvedPrevious
              : withKeysFrom(resolvedPrevious, resolvedProps, excludedKeys);
          if (excludedKeys.length > 0) {
            const one = excludedKeys.length === 1;
            logger.warn(
              safeMsg`  Rollback: ${safe(op.logicalId)} (${safe(op.resourceType)}): ${excludedKeys.map(safe).join(', ')} ${one ? 'was' : 'were'} left unsettled by an earlier failed deploy, so this revert leaves ${one ? 'it' : 'them'} as AWS holds ${one ? 'it' : 'them'}; the next deploy converges ${one ? 'it' : 'them'}.`
            );
          }
          recordNestedStackParameterExpressions(
            secrets,
            op.resourceType,
            resolvedProps,
            prev.properties,
            'state-derived'
          );
          opMasker.addNamed({
            resourceType: op.resourceType,
            properties: resolvedProps,
            logicalId: op.logicalId,
            physicalIds: [prev.physicalId],
          });
          opMasker.addNamed({
            resourceType: op.resourceType,
            properties: attemptedProps,
            logicalId: op.logicalId,
            physicalIds: [current.physicalId, op.physicalId],
          });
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
          const undone = new Set(
            op.acceptedWrite === true || asSent
              ? [...Object.keys(attemptedProps ?? {}), ...Object.keys(resolvedProps ?? {})].filter(
                  (key) =>
                    sentOwn?.names.has(key) !== true &&
                    !deepEqual(attemptedProps?.[key], resolvedProps?.[key])
                )
              : []
          );
          const sendRevert = (desired: Record<string, unknown>) =>
            inOriginalPrefix(() =>
              undoSent(
                {
                  provider,
                  logicalId: op.logicalId,
                  physicalId: current.physicalId,
                  resourceType: op.resourceType,
                  recordedProperties: current.properties ?? {},
                  previous: attemptedProps ?? {},
                  desired,
                  keys: undone,
                  mayResend: () => options.isInterrupted?.() !== true,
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
                        recordedAttributes: current.attributes,
                        recordedCreateOnlyDrops: current.acceptedCreateOnlyDrops,
                        ...(revertFailedClaimed && { inlinePolicyClaimed: revertFailedClaimed }),
                        ...converge,
                        unsettledRecordedValues: classicElbOwnedAttempt(op, prev, attemptedBag, recordedUnsettledValues(attemptedBag ?? current.properties, converge.unsettledProperties, attemptedBag === undefined ? current.awsReadRecordedKeys : undefined)), // prettier-ignore
                        // A Classic ELB revert's forward values carry only what that update owned.
                        ...(fromRecord &&
                          op.resourceType !== CLASSIC_ELB_RESOURCE_TYPE && {
                            unsettledForwardValues: op.attemptedProperties,
                          }),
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
            );
          const reverted = await sendEarlierOrKeep({
            ...{ logicalId: op.logicalId, resourceType: op.resourceType, earlier },
            ...{ desired: resolvedProps, record: prev },
            ...{ isInterrupted: options.isInterrupted, mask, logger, send: sendRevert },
            keep: (record) =>
              keepLive(record, (message) => {
                if (!keptWarnings.includes(message)) logger.warn(mask(message));
              }),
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
              forwardProperties: attemptedBag ?? current.properties,
            },
            (message) => logger.warn(mask(message))
          );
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
          }
          if (regeneratesOnRevert(op)) noteRegeneratedNow(regeneratedSecretAddresses(op));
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
    newCopies.noteOutcome(op, action, result.skipped > skippedBefore);
    inlinePolicyWriters.noteOutcome(
      op,
      action === 'skip-failed-noop' ||
        action === 'skip-failed-mismatch' ||
        action === 'skip-failed-superseded' ||
        action === 'skip-failed-replaced-deleted' ||
        ownRecord(stateResources, op.logicalId) !== recordBefore ||
        (recordUnderIdIsNotOwn(op, stateResources) &&
          !pending.has(op) &&
          (action === 'delete-failed-create' ||
            action === 'delete-failed-create-with-final-snapshot' ||
            action === 'orphan-failed-create-retain'))
    );
  }
  // No put-back here: the caller's `replayRollback` does it next. An interrupt returns before
  // that, so warn now.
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

function keptAccessKeyRecord(op: FailedOperation): ResourceState | undefined {
  if (op.resourceType !== 'AWS::IAM::AccessKey') return undefined;
  if (typeof op.physicalId !== 'string' || op.physicalId === '') return undefined;
  return {
    physicalId: op.physicalId,
    resourceType: op.resourceType,
    properties: {},
    ...(op.provisionedBy && { provisionedBy: op.provisionedBy }),
  };
}
