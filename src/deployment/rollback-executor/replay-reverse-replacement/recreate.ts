import { owedDeleteContext } from '../../../state/unsettled-properties.js';
import { getStackRecords } from '../../stack-records-scope.js';
import {
  refuseCreateAfterReadsBeforeDelete,
  refuseCreateBeforeDelete,
  replacedCopy,
} from '../../../provisioning/refuse-create.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { markRethrownDeleteFailure } from '../../../provisioning/protection-refusal.js';
import { newCopyDeleteAttributes } from '../../recorded-identity-attributes.js';
import { refuseRemovingOrphanReadersCopy, replayStackMask } from '../replay-scope.js';
import { confirmsRemoval, sendGatedDelete } from '../delete-gate.js';
import type { ResourceCreateResult } from '../../../types/resource.js';
import { reverseReplacementNewHoldsName } from '../../replacement-name-holder.js';
import { withCurrentResourceSecrets } from '../../resource-secrets-scope.js';
import { applyDefaultNameForFallback } from '../../../provisioning/resource-name.js';
import { replacementDeletePolicy } from '../../../provisioning/final-snapshot.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import { maskSecretsInError } from '../../secret-redaction.js';
import {
  isNameCollisionErrorFrom,
  isNameCooldownError,
  isRecreateRetryableError,
  markNonRetryable,
} from '../../retryable-errors.js';
import {
  safe,
  throwIfDeleteSkipped,
  rollbackRetainsNewResource,
  retainedSurvivorId,
  rollbackFinalSnapshotId,
  rerunRollbackPhrase,
  replayingStateCreateContext,
  orphanRemedy,
  refusalPhysicalId,
  ownRemedyError,
  refusalLogicalId,
  refusalResourceType,
  describedPhysicalIdPointer,
  collisionLine,
} from '../messages.js';
import { createWithRollbackRetry, preflightWithRollbackRetry } from '../replay-retry.js';
import type { ReplayOpScope } from '../replay-scope.js';
import { convertDeleteBag } from '../../scalar-coerce.js';
import { refuseRestoreFromItself } from '../../../provisioning/restore-source-guard.js';
import { recreatedAsContext } from '../../../provisioning/inline-parent-holders.js';
import { deleteMarkedRecreate, embeddedFailureText, stampRedacted } from './failures.js';
import type { ReverseReplacementScope } from './scope.js';
import { awaitPendingLambdaFunctionsReferencedBy } from '../../../provisioning/lambda-pending-functions.js';
import { keepRetainedAccessKeys } from '../../stack-access-keys.js';
import { noteDeletedCopy, refuseRemovingFailedReadersCopy } from '../delete-first-readers.js';

export async function recreateOldResource(
  s: ReplayOpScope,
  r: ReverseReplacementScope
): Promise<{ createResult: ResourceCreateResult; deletedNewFirst: boolean }> {
  const { op, stateResources, ctx, afterOp, isInterrupted, logger, secrets, mask } = s;
  const {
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
  } = r;
  // The kept new copy is recorded before the old one is re-created over its record.
  if (rollbackRetainsNewResource(current)) {
    await keepRetainedAccessKeys(
      op.resourceType,
      op.logicalId,
      retainedSurvivorId(current, op),
      current.physicalId
    );
  }
  // A failed or skipped delete must throw BEFORE the record is dropped, so state still names the
  // live resource and a re-run works.
  const deleteNewResourceFirst = async (purpose: string): Promise<void> => {
    refuseRemovingFailedReadersCopy(s, current, true);
    refuseRemovingOrphanReadersCopy(s, current, true);
    // Must run before the delete, which would destroy the source the old record restores from.
    refuseRestoreFromItself(oldType, replayCreateProps(), current.physicalId, op.logicalId, {
      region: ctx.region,
      attributes: current.attributes,
    });
    const finalSnapshotIdentifier = rollbackFinalSnapshotId(
      op.resourceType,
      current,
      op.provisionedBy
    );
    const deleteNewFirstRoute = resolveNewDeleteRoute();
    const newFirstDeleteProps = await convertDeleteBag(op.resourceType, current.properties, [
      secrets,
      ctx.logOnlyNeedlesFor?.(op.logicalId),
    ]);
    const deleteNewFirst = await sendGatedDelete({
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
      provider: deleteNewFirstRoute.provider,
      resourceType: op.resourceType,
      properties: newFirstDeleteProps,
      context: {
        expectedRegion: ctx.region,
        maskStackSecretNames: replayStackMask(s),
        ...(newCopyClaimed && { inlinePolicyClaimed: newCopyClaimed }),
        ...(finalSnapshotIdentifier !== undefined && { finalSnapshotIdentifier }),
        deletionPolicy: replacementDeletePolicy(current.updateReplacePolicy),
        stackHoldersStillAttached: true,
        ...recreatedAsContext(op.resourceType, replayCreateProps()),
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
      beforeSend: () => ctx.noteSending?.(op.logicalId),
    }).catch((error: unknown) => {
      throw markRethrownDeleteFailure(error, current.physicalId);
    });
    throwIfDeleteSkipped(
      deleteNewFirst,
      op.logicalId,
      current.physicalId,
      purpose,
      newDeleteGuardScope(deleteNewFirstRoute.provisionedBy)
    );
    getStackRecords()?.ccCreateKeys?.confirmDeleted(op.logicalId, current);
    delete stateResources[op.logicalId];
    if (confirmsRemoval(deleteNewFirst)) noteDeletedCopy(stateResources, op, 'first');
    await afterOp?.(op.logicalId);
    await deleteNewFirstRoute.provider.waitForNameReleased?.(
      op.logicalId,
      current.physicalId,
      current.resourceType,
      { isInterrupted: () => isInterrupted?.() === true, maskSecrets: mask }
    );
  };

  const recreateAfterNewDeleted = async (): Promise<ResourceCreateResult> => {
    await awaitPendingLambdaFunctionsReferencedBy(op.logicalId, oldType, replayCreateProps());
    try {
      return await createWithRollbackRetry(
        createProvider,
        () => {
          ctx.noteSending?.(op.logicalId);
          return inOriginalPrefix(() =>
            withCurrentResourceSecrets(secrets, () =>
              createProvider.create(
                op.logicalId,
                oldType,
                replayCreateProps(),
                replayingStateCreateContext(
                  secrets,
                  prev.typedPayloadLeaves,
                  prev.customResourceStackId,
                  prev.observedProperties
                )
              )
            )
          );
        },
        op.logicalId,
        logger,
        isInterrupted,
        mask,
        {
          isRetryable: isRecreateRetryableError,
          interruptedMessage:
            'Rollback interrupted while waiting for the new resource to release its name or slot',
          resourceType: oldType,
        }
      );
    } catch (recreateError) {
      await deleteMarkedRecreate(recreateError, recreateCleanup);
      const recreateFailure = (text: string): string =>
        mask(
          `Failed to re-create the old ${safe(op.logicalId)} after the new resource ` +
            `(${mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}) was already deleted: ` +
            `${displaySafe(text)}${text.endsWith('.') ? '' : '.'} ` +
            `The resource is now absent — fix forward by re-deploying the stack.`
        );
      const recreateText = embeddedFailureText(recreateError, (detail) =>
        logger.debug(displaySafe(recreateFailure(detail)))
      );
      throw stampRedacted(
        new Error(recreateFailure(recreateText.text), {
          cause: maskSecretsInError(
            recreateError instanceof Error ? recreateError : undefined,
            secrets
          ),
        }),
        recreateText.redacted
      );
    }
  };

  // The catch below may delete the new resource only on a name collision AND proof it holds that
  // name: an orphan or outside resource collides identically.
  const preflightCreate = () =>
    inOriginalPrefix(() =>
      withCurrentResourceSecrets(secrets, () =>
        refuseCreateBeforeDelete(
          createProvider,
          op.logicalId,
          oldType,
          replayCreateProps(),
          replayingStateCreateContext(
            secrets,
            prev.typedPayloadLeaves,
            prev.customResourceStackId,
            prev.observedProperties
          )
        )
      )
    );
  let deletedNewFirst = false;
  let createResult: ResourceCreateResult;
  if (reverseDeleteFirst) {
    logger.info(
      `  Rollback: the replacement deleted the old resource before creating the new one — ` +
        safeMsg`deleting the new resource (${mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}) first...`
    );
    // Pre-flight the re-create before deleting the new resource, so a record the create refuses
    // keeps it.
    preflightCreate();
    await inOriginalPrefix(() =>
      withCurrentResourceSecrets(secrets, () =>
        refuseCreateAfterReadsBeforeDelete(
          createProvider,
          op.logicalId,
          oldType,
          replayCreateProps(),
          replayingStateCreateContext(
            secrets,
            prev.typedPayloadLeaves,
            prev.customResourceStackId,
            prev.observedProperties
          ),
          replacedCopy(current, current.resourceType),
          (preflight) =>
            preflightWithRollbackRetry(
              createProvider,
              preflight,
              op.logicalId,
              logger,
              isInterrupted,
              mask
            )
        )
      )
    );
    await deleteNewResourceFirst(
      'while clearing the new resource before re-creating the old one (the replacement deleted the old one first)'
    );
    deletedNewFirst = true;
    createResult = await recreateAfterNewDeleted();
  } else {
    await awaitPendingLambdaFunctionsReferencedBy(op.logicalId, oldType, replayCreateProps());
    try {
      // The outer retry covers only the SQS name cooldown; a real collision must fall through to
      // the delete-new-first fallback.
      createResult = await createWithRollbackRetry(
        createProvider,
        () => {
          ctx.noteSending?.(op.logicalId);
          return inOriginalPrefix(() =>
            withCurrentResourceSecrets(secrets, () =>
              createProvider.create(
                op.logicalId,
                oldType,
                replayCreateProps(),
                replayingStateCreateContext(
                  secrets,
                  prev.typedPayloadLeaves,
                  prev.customResourceStackId,
                  prev.observedProperties
                )
              )
            )
          );
        },
        op.logicalId,
        logger,
        isInterrupted,
        mask,
        {
          isRetryable: isNameCooldownError,
          interruptedMessage: 'Rollback interrupted while waiting out the name cooldown',
          resourceType: oldType,
        }
      );
    } catch (createError) {
      const deletedMade = await deleteMarkedRecreate(createError, recreateCleanup);
      // Classify the error object, not its message: the provider wrap can drop the exception name
      // that signals a collision.
      const nameCollision = isNameCollisionErrorFrom(createError, op.logicalId);
      // `deletedMade`: the collision was with this create's own earlier attempt, so do not blame
      // another holder.
      if (!nameCollision || deletedMade) {
        const failureText = (text: string): string =>
          mask(`Failed to re-create the old ${safe(op.logicalId)}: ${displaySafe(text)}`);
        const createText = embeddedFailureText(createError, (detail) =>
          logger.debug(failureText(detail))
        );
        if (!createText.redacted) throw createError;
        throw stampRedacted(
          new Error(failureText(createText.text), {
            cause: maskSecretsInError(
              createError instanceof Error ? createError : undefined,
              secrets
            ),
          }),
          true
        );
      }
      const msg = embeddedFailureText(createError, (detail) =>
        logger.debug(
          mask(
            `  Rollback: the re-create of ${safe(op.logicalId)} collided: ${displaySafe(detail)}`
          )
        )
      ).text;
      const holder = inOriginalPrefix(() =>
        reverseReplacementNewHoldsName({
          oldResourceType: oldType,
          newResourceType: op.resourceType,
          requested: replayCreateProps(),
          generated:
            typeof op.logicalId === 'string'
              ? // Use 'omit': a name only Cloud Control needs must not throw here, since the create may have used the SDK.
                applyDefaultNameForFallback(op.logicalId, oldType, resolvedPrevProps, 'omit')
              : undefined,
          logicalId: op.logicalId,
          createdVia: createProvisionedBy,
          holderVia: current.provisionedBy ?? op.provisionedBy,
          mask,
          recorded: current.properties,
          observed: current.observedProperties,
          physicalId: current.physicalId,
        })
      );
      if (!holder.holds) {
        const remedy = orphanRemedy(op.logicalId, ctx);
        const oldShown = refusalPhysicalId(
          mask(String(displayPhysicalId(prev.resourceType, prev.physicalId)))
        );
        throw ownRemedyError(
          markNonRetryable(
            new CdkdError(
              mask(
                `Cannot reverse the replacement of ${refusalLogicalId(op.logicalId)} ` +
                  `(${refusalResourceType(op.resourceType)}): ` +
                  // Keep the diagnosis off the line naming `cdkd rollback`: its quoted names could
                  // execute if pasted into zsh.
                  `the re-create of the old resource (${oldShown}) collided (why is on the ` +
                  `Collision diagnosis line below) — so ` +
                  (holder.known
                    ? `another resource holds the colliding name`
                    : `if another resource holds the name it collided on`) +
                  ` (an orphan of an earlier attempt, or one made outside this stack), ` +
                  `deleting the new resource would destroy it and collide again. Nothing was ` +
                  `deleted. Remove or rename whatever holds that name if it is yours — if that is ` +
                  `the new resource itself, delete it by hand — then re-run `
              ) +
                rerunRollbackPhrase(ctx, cdkdRemedy('cdkd rollback')) +
                mask(
                  `, which proceeds: the journal is kept, so the revert resumes from here.` +
                    (remedy.offered
                      ? ` To leave THIS resource alone and let the rest of the rollback ` +
                        `proceed, re-run with the command below.`
                      : '') +
                    `${remedy.clause}${describedPhysicalIdPointer(oldShown)}` +
                    `\nCollision diagnosis: ${holder.diagnosis}` +
                    `\nUnderlying collision: ${collisionLine(mask(msg))}`
                ) +
                // Keep commands and the remedy line outside `mask`: a short secret needle would
                // cut into the pasteable command.
                remedy.line,
              'NAMED_REPLACEMENT_COLLISION',
              maskSecretsInError(createError instanceof Error ? createError : undefined, secrets)
            )
          )
        );
      }
      if (rollbackRetainsNewResource(current)) {
        const remedy = orphanRemedy(op.logicalId, ctx);
        const oldShown = refusalPhysicalId(
          mask(String(displayPhysicalId(prev.resourceType, prev.physicalId)))
        );
        const newShown = refusalPhysicalId(
          mask(String(displayPhysicalId(current.resourceType, current.physicalId)))
        );
        throw ownRemedyError(
          markNonRetryable(
            new CdkdError(
              mask(
                `Cannot reverse the replacement of ${refusalLogicalId(op.logicalId)} ` +
                  `(${refusalResourceType(op.resourceType)}): ` +
                  // Show physical ids only when plain: a planted id could forge an `--orphan`
                  // remedy or run a shell substitution if pasted.
                  `the re-create of the old resource (${oldShown}) collided with the ` +
                  `name still held by the new one (${newShown}), and ` +
                  `UpdateReplacePolicy: Retain pins that new resource in place, so cdkd will ` +
                  `not delete it to free the name. Delete the new resource yourself, or ` +
                  `remove UpdateReplacePolicy: Retain, then re-run `
              ) +
                rerunRollbackPhrase(ctx, cdkdRemedy('cdkd rollback')) +
                mask(
                  ` — the journal is kept, so the revert resumes from here.` +
                    (remedy.offered
                      ? ` To leave THIS resource alone and let the rest of the rollback ` +
                        `proceed, re-run with the command below: one op failure stops the ` +
                        `segment loop, so a single pinned resource otherwise halts every ` +
                        `OLDER segment too.`
                      : '') +
                    `${remedy.clause}${describedPhysicalIdPointer(oldShown, newShown)}` +
                    `\nUnderlying collision: ${collisionLine(mask(msg))}`
                ) +
                remedy.line,
              'NAMED_REPLACEMENT_COLLISION',
              maskSecretsInError(createError instanceof Error ? createError : undefined, secrets)
            )
          )
        );
      }
      if (deleteFirstBlocked !== undefined) {
        const remedy = orphanRemedy(op.logicalId, ctx);
        const oldShown = refusalPhysicalId(
          mask(String(displayPhysicalId(prev.resourceType, prev.physicalId)))
        );
        const newShown = refusalPhysicalId(
          mask(String(displayPhysicalId(current.resourceType, current.physicalId)))
        );
        throw ownRemedyError(
          markNonRetryable(
            new CdkdError(
              mask(
                `Cannot reverse the replacement of ${refusalLogicalId(op.logicalId)} ` +
                  `(${refusalResourceType(op.resourceType)}): ` +
                  `the re-create of the old resource (${oldShown}) collided with the ` +
                  `name still held by the new one (${newShown}), and the old resource's ` +
                  `properties name what ${refusalLogicalId(deleteFirstBlocked.logicalId)} was ` +
                  `before the same deploy replaced or deleted it, which this rollback may not ` +
                  `be able to restore, so cdkd will not delete the new resource to free the ` +
                  `name. Nothing was deleted. Re-deploy to fix forward, or re-run `
              ) +
                rerunRollbackPhrase(ctx, cdkdRemedy('cdkd rollback')) +
                mask(
                  ` once the old resource can be re-created — the journal is kept.` +
                    (remedy.offered
                      ? ` To leave THIS resource alone and let the rest of the rollback ` +
                        `proceed, re-run with the command below.`
                      : '') +
                    `${remedy.clause}${describedPhysicalIdPointer(oldShown, newShown)}` +
                    `\nUnderlying collision: ${collisionLine(mask(msg))}`
                ) +
                remedy.line,
              'NAMED_REPLACEMENT_COLLISION',
              maskSecretsInError(createError instanceof Error ? createError : undefined, secrets)
            )
          )
        );
      }
      logger.info(
        `  Rollback: re-create collided with the new resource's name — deleting the new ` +
          `resource (${displaySafe(mask(String(displayPhysicalId(current.resourceType, current.physicalId))))}) first...` +
          (typeChanged
            ? ` (this op changed the resource's Type, ${safe(op.resourceType)} -> ` +
              `${safe(oldType)}, which share a name space)`
            : '')
      );
      // Re-run the pre-flight first: re-check sibling holders and reserve the CC key before
      // deleting.
      if (createProvisionedBy === 'cc-api') preflightCreate();
      await deleteNewResourceFirst(
        'while clearing the new resource so the old one could be re-created'
      );
      deletedNewFirst = true;
      createResult = await recreateAfterNewDeleted();
    }
  }
  return { createResult, deletedNewFirst };
}
