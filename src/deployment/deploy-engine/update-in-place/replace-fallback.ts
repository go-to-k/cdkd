import { owedDeleteContext } from '../../../state/unsettled-properties.js';
import {
  refuseCreateAfterReadsBeforeDelete,
  refuseCreateBeforeDelete,
  replacedCopy,
} from '../../../provisioning/refuse-create.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { noEchoDeleteValuesFromResolved } from '../../noecho-delete-reresolution.js';
import { guardedReplacementCreate } from '../create.js';
import { noEchoPositionSources } from '../noecho.js';
import { printingSecretsFor, secretNameBagFor } from '../masking.js';
import { type DeployEngine } from '../../deploy-engine.js';
import {
  checkedReplacementNameChange,
  createFirstThenDeleteOld,
  prepareFinalSnapshotForDelete,
  replacementDeleteContext,
} from '../replacement.js';
import { preparePropertiesForCcApi } from '../routing.js';
import { replacementNameOrigin } from '../name-collision.js';
import { markRethrownDeleteFailure } from '../../../provisioning/protection-refusal.js';
import {
  recordedProtectionEvidence,
  recordedProtectionNote,
} from '../../../provisioning/recorded-protection.js';
import {
  isStatefulRecreateTargetForReplace,
  renderStatefulReason,
} from '../../../provisioning/stateful-types.js';
import type {
  CloudFormationTemplate,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
} from '../../../types/resource.js';
import { type ResourceState } from '../../../types/state.js';
import { mayReadAsAlreadyDeleted } from '../../already-deleted.js';
import {
  messageReadsAsAlreadyDeleted,
  REPLACEMENT_FALLBACK_NEEDLES,
  withoutNeedleNames,
} from '../../../provisioning/already-deleted-message.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { deleteSkipReason, deleteSkippedMessage } from '../../delete-outcome.js';
import { reportDeleteGuards } from '../../delete-guard-scope.js';
import {
  renderNameHeldElsewhere,
  replacementRequestsDifferentName,
} from '../../replacement-name-holder.js';
import { withCurrentResourceSecrets, withPrintingSecrets } from '../../resource-secrets-scope.js';
import {
  isNameCollisionErrorFrom,
  markNonRetryable,
  markRedactedCause,
} from '../../retryable-errors.js';
import {
  createSecretMasker,
  createUnionSecretMasker,
  maskSecretsInText,
  unionOfSecretBags,
} from '../../secret-redaction.js';
import { equalIdNamesDifferentResources } from '../../type-change-guard.js';
import type { ExportClearance } from '../late-export-check.js';
import type { RecordedSecretValues } from '../../secret-redaction.js';
import { convertDeleteBag } from '../../scalar-coerce.js';
import { noteRetainedResource } from '../../../provisioning/providers/create-token-ledger.js';
import { assertNoUnmeasuredProtection } from '../../../provisioning/unmeasured-protection.js';
import { refuseRestoreFromItself } from '../../../provisioning/restore-source-guard.js';
import { recreatedAsContext } from '../../../provisioning/inline-parent-holders.js';
import { verifyRestoreSourceIdentity } from '../../restore-source-identity.js';
import { maskedInputSources } from '../resolver-context.js';
import type { ProviderRoutingDecision } from '../../../provisioning/provider-registry.js';
import { ownNameHolderAdvice } from '../../own-name-holder.js';
import { refusedBeforeApplyingUnlessReplayed } from '../../own-name-holder.js';

export async function replaceFallbackFor(
  engine: DeployEngine,
  {
    currentProps,
    currentResource,
    logicalId,
    replaceOptIn,
    resolvedProps,
    resourceType,
    stackName,
    stateResources,
    template,
    updateDecision,
    updateError,
    updateProvider,
    updateReplacePolicy,
    updateSecrets,
  }: {
    currentProps: Record<string, unknown>;
    currentResource: ResourceState;
    logicalId: string;
    replaceOptIn: boolean;
    resolvedProps: Record<string, unknown>;
    resourceType: string;
    stackName: string;
    stateResources: Record<string, ResourceState>;
    template: CloudFormationTemplate | undefined;
    updateDecision: ProviderRoutingDecision;
    updateError: unknown;
    updateProvider: ProviderRoutingDecision['provider'];
    updateReplacePolicy: 'Delete' | 'Retain' | 'Snapshot' | undefined;
    updateSecrets: RecordedSecretValues;
    /** Type-only: a caller cannot replace without checking the exports first. */
    exportClearance: ExportClearance;
  }
) {
  // Retain makes this create-only: the old resource is kept, and rollback relies on that to
  // re-adopt it. Read the policy from the template only.
  const retainOldOnReplace = updateReplacePolicy === 'Retain';
  if (!retainOldOnReplace) {
    assertNoUnmeasuredProtection(
      resourceType,
      currentProps,
      currentResource.properties,
      currentResource.observedProperties
    );
  }
  // Stateful guard covers BOTH triggers (CC auto-fallback and --replace); Retain is exempt since
  // nothing is lost, Snapshot is not.
  const statefulReason = retainOldOnReplace
    ? null
    : isStatefulRecreateTargetForReplace(
        resourceType,
        currentProps,
        currentResource.observedProperties
      );
  if (statefulReason && engine.options.forceStatefulRecreation !== true) {
    const protection = recordedProtectionEvidence(
      resourceType,
      currentProps,
      currentResource.observedProperties,
      engine.stackRegion
    );
    throw markNonRetryable(
      new CdkdError(
        replaceOptIn
          ? safeMsg`--replace would DELETE + CREATE the stateful resource ${logicalId} ` +
              safeMsg`(${resourceType}) — ${renderStatefulReason(statefulReason)}. ` +
              (protection
                ? safeMsg`${recordedProtectionNote(protection, '--replace --force-stateful-recreation')} ` +
                  `Or change the resource's definition to avoid the immutable-property change.`
                : `Re-run with --force-stateful-recreation to confirm the data loss, or ` +
                  `change the resource definition to avoid the immutable-property change.`)
          : safeMsg`${logicalId} (${resourceType}) cannot be updated in place by the ` +
              `provisioning layer it routes through, so applying this change would ` +
              `DELETE + CREATE it — but it is a stateful resource: ` +
              safeMsg`${renderStatefulReason(statefulReason)}. ` +
              (protection
                ? safeMsg`${recordedProtectionNote(protection, '--force-stateful-recreation')} ` +
                  `Or change the resource's definition to avoid the update.`
                : `Re-run with --force-stateful-recreation to confirm the data loss, or ` +
                  `change the resource definition to avoid the update.`),
        'STATEFUL_REPLACE_BLOCKED',
        // Chaining the cause is safe only because the refusal is markNonRetryable.
        updateError instanceof Error ? updateError : undefined
      )
    );
  }
  const replDecision = engine.providerRegistry.getProviderFor({
    resourceType,
    properties: resolvedProps,
    previousProperties: currentResource.properties,
  });
  const replProvider = replDecision.provider;
  const createContext = {
    maskSecrets: createSecretMasker(updateSecrets),
    ...(currentResource.customResourceStackId !== undefined && {
      customResourceStackId: currentResource.customResourceStackId,
    }),
  };
  const replProps =
    replDecision.provisionedBy === 'cc-api'
      ? preparePropertiesForCcApi(engine.providerRegistry, resourceType, resolvedProps, logicalId)
      : resolvedProps;
  const fallbackNameChange = await checkedReplacementNameChange(engine.replacementDeps(), {
    logicalId,
    resourceType,
    oldResourceType: resourceType,
    stackName,
    currentResource,
    desiredProperties: resolvedProps,
    createProvider: replProvider,
    createdVia: replDecision.provisionedBy,
    createProps: replProps,
    secrets: updateSecrets,
  });
  const createFirst = !retainOldOnReplace && fallbackNameChange !== undefined;
  const noEchoDeleteValues = await noEchoDeleteValuesFromResolved({
    record: currentResource,
    templateResource: template?.Resources?.[logicalId],
    resolvedProperties: resolvedProps,
    noEchoParameters:
      noEchoPositionSources(engine.noEchoRun, stateResources, template)?.parameters ?? new Set(),
    conditions: engine.noEchoRun.noEchoConditions,
    secrets: updateSecrets,
    inputSources:
      template &&
      maskedInputSources(
        engine.resolverContextDeps(),
        template,
        stateResources,
        engine.noEchoRun.noEchoConditions,
        stackName
      ),
  });
  engine.logger.info(
    retainOldOnReplace
      ? safeMsg`UPDATE not supported for ${logicalId} (${resourceType}), replacing ` +
          `(CREATE only — UpdateReplacePolicy: Retain keeps the old resource)`
      : createFirst
        ? safeMsg`UPDATE not supported for ${logicalId} (${resourceType}), replacing (CREATE → DELETE — the new name differs from the old resource's)`
        : safeMsg`UPDATE not supported for ${logicalId} (${resourceType}), replacing (DELETE → CREATE)`
  );
  if (retainOldOnReplace) {
    await noteRetainedResource(resourceType, logicalId, currentResource.physicalId);
  }
  let handedOver = false;
  if (!retainOldOnReplace && !createFirst) {
    refuseRestoreFromItself(resourceType, replProps, currentResource.physicalId, logicalId, {
      region: engine.stackRegion,
      account: engine.options.consumerAccount,
      attributes: currentResource.attributes,
    });
    await verifyRestoreSourceIdentity({
      resourceType,
      logicalId,
      physicalId: currentResource.physicalId,
      properties: replProps,
      attributes: currentResource.attributes,
      stackName,
      region: engine.stackRegion,
      provider: () => engine.providerRegistry.getProvider(resourceType),
    });
    withCurrentResourceSecrets(updateSecrets, () =>
      refuseCreateBeforeDelete(replProvider, logicalId, resourceType, replProps, createContext)
    );
    await withCurrentResourceSecrets(updateSecrets, () =>
      refuseCreateAfterReadsBeforeDelete(
        replProvider,
        logicalId,
        resourceType,
        replProps,
        createContext,
        replacedCopy(currentResource, resourceType),
        (operation) => engine.withRetry(operation, logicalId, undefined, undefined, replProvider)
      )
    );
    // Snapshot policy deliberately falls back to state when the template omits it: losing a
    // promised snapshot is destructive.
    const fallbackUpdateReplacePolicy =
      template?.Resources?.[logicalId]?.UpdateReplacePolicy ?? currentResource.updateReplacePolicy;
    const fallbackFinalSnapshotId = await prepareFinalSnapshotForDelete(
      engine.replacementDeps(),
      logicalId,
      resourceType,
      currentResource,
      fallbackUpdateReplacePolicy,
      createUnionSecretMasker([updateSecrets, secretNameBagFor(engine.secretsRun, logicalId)])
    );
    const fallbackDeleteProps = await convertDeleteBag(resourceType, currentProps, [
      updateSecrets,
      secretNameBagFor(engine.secretsRun, logicalId),
    ]);
    let fallbackDeleteResult: void | ResourceDeleteResult = undefined;
    engine.replacementRun.noteOldDeleteSent(logicalId);
    try {
      fallbackDeleteResult = await withPrintingSecrets(updateSecrets, () =>
        updateProvider.delete(
          logicalId,
          currentResource.physicalId,
          resourceType,
          fallbackDeleteProps,
          {
            expectedRegion: engine.stackRegion,
            forceDataDelete: engine.options.forceStatefulRecreation === true,
            ...(fallbackFinalSnapshotId !== undefined && {
              finalSnapshotIdentifier: fallbackFinalSnapshotId,
            }),
            ...replacementDeleteContext(engine.replacementDeps(), fallbackUpdateReplacePolicy),
            stackHoldersStillAttached: true,
            ...recreatedAsContext(resourceType, replProps),
            recordedAttributes: currentResource.attributes,
            recordedCreateOnlyDrops: currentResource.acceptedCreateOnlyDrops,
            recordedNoEchoLeaves: currentResource.noEchoLeaves,
            recordedTypedPayloadLeaves: currentResource.typedPayloadLeaves,
            recordedCustomResourceStackId: currentResource.customResourceStackId,
            ...owedDeleteContext(currentResource),
            ...(noEchoDeleteValues !== undefined && { noEchoDeleteValues }),
            maskSecrets: createUnionSecretMasker([
              updateSecrets,
              secretNameBagFor(engine.secretsRun, logicalId),
            ]),
          }
        )
      );
    } catch (deleteError) {
      const deleteMsg = describeAwsFailure(deleteError).detail;
      // Typed guards first: reading a still-running delete as already gone creates a duplicate,
      // and logical ids can contain "NotFound".
      if (
        mayReadAsAlreadyDeleted(deleteError) &&
        messageReadsAsAlreadyDeleted(
          withoutNeedleNames(
            deleteMsg,
            [logicalId, currentResource.physicalId],
            REPLACEMENT_FALLBACK_NEEDLES
          ),
          REPLACEMENT_FALLBACK_NEEDLES
        )
      ) {
        engine.logger.debug(
          safeMsg`Old resource ${logicalId} already gone, proceeding with CREATE`
        );
      } else {
        engine.replacementRun.noteOldDeleteFailed(logicalId, deleteError);
        throw markRethrownDeleteFailure(deleteError);
      }
    }
    // A skipped delete must fail here, outside the catch, or the old resource is left alive and
    // untracked.
    reportDeleteGuards(fallbackDeleteResult, {
      physicalId: currentResource.physicalId,
      resourceType,
      provisionedBy: updateDecision.provisionedBy,
    });
    const fallbackSkipReason = deleteSkipReason(fallbackDeleteResult);
    if (fallbackSkipReason !== undefined) {
      throw new Error(
        deleteSkippedMessage(
          logicalId,
          displayPhysicalId(currentResource.resourceType, currentResource.physicalId),
          fallbackSkipReason,
          'during the UPDATE-not-supported replacement'
        )
      );
    }
    handedOver = !engine.replacementRun.noteOldDeleted(logicalId, fallbackDeleteResult);
    if (!handedOver) {
      await updateProvider.waitForNameReleased?.(
        logicalId,
        currentResource.physicalId,
        resourceType,
        {
          isInterrupted: () => engine.userInterrupted,
          maskSecrets: createSecretMasker(updateSecrets),
        }
      );
    }
  }
  let retainedSurvivorReason: string | undefined;
  let createResult: ResourceCreateResult;
  try {
    createResult =
      createFirst && fallbackNameChange !== undefined
        ? await createFirstThenDeleteOld(engine.replacementRun, engine.replacementDeps(), {
            stackName,
            createdVia: replDecision.provisionedBy,
            resolvedProps,
            logicalId,
            resourceType,
            oldResourceType: resourceType,
            currentResource,
            createProvider: replProvider,
            createProps: replProps,
            deleteProvider: updateProvider,
            deleteProvisionedBy: updateDecision.provisionedBy,
            deleteProperties: currentProps,
            secrets: updateSecrets,
            customResourceStackId: currentResource.customResourceStackId,
            change: fallbackNameChange,
            equalIdIsSameResource: !equalIdNamesDifferentResources({
              resourceType,
              physicalId: currentResource.physicalId,
              oldProperties: currentResource.properties,
              newProperties: resolvedProps,
              oldLayer: currentResource.provisionedBy,
              newLayer: replDecision.provisionedBy,
            }),
            snapshotPolicy:
              template?.Resources?.[logicalId]?.UpdateReplacePolicy ??
              currentResource.updateReplacePolicy,
            deletePolicy:
              template?.Resources?.[logicalId]?.UpdateReplacePolicy ??
              currentResource.updateReplacePolicy,
            trigger: 'the provisioning layer cannot update it in place',
            noEchoDeleteValues,
          })
        : await guardedReplacementCreate(
            engine,
            {
              logicalId,
              resourceType,
              stackName,
              createdVia: replDecision.provisionedBy,
              resolvedProps,
            },
            () =>
              engine.withRetry(
                () =>
                  withCurrentResourceSecrets(updateSecrets, () =>
                    replProvider.create(logicalId, resourceType, replProps, createContext)
                  ),
                logicalId,
                undefined,
                undefined,
                replProvider,
                !retainOldOnReplace,
                resourceType
              )
          );
  } catch (createError) {
    if (createFirst || handedOver) throw createError;
    if (!retainOldOnReplace) {
      // The old resource is already gone here, maybe not by cdkd: name no actor. Mask secrets at
      // construction; keep the cause chained.
      const shownSecrets = unionOfSecretBags([
        updateSecrets,
        printingSecretsFor(engine.secretsRun, logicalId),
      ]);
      const createFailure = describeAwsFailure(createError);
      const createFailureText = (text: string): string =>
        // Mask each value before safeMsg flattens it, not after.
        safeMsg`Failed to create ${maskSecretsInText(logicalId, shownSecrets)} after the ` +
        safeMsg`UPDATE-not-supported replacement: the old resource (${maskSecretsInText(String(displayPhysicalId(currentResource.resourceType, currentResource.physicalId)), shownSecrets)}) ` +
        // Keep the cause LAST and unflattened: it can end in remedy command lines.
        safeMsg`is now gone. Re-run the deploy to create it fresh. Cause: ${asIsMessage(maskSecretsInText(text, shownSecrets))}`;
      if (createFailure.redacted) {
        engine.logger.debug(createFailureText(createFailure.detail));
      }
      const createFailed = new Error(
        createFailureText(createFailure.redacted ? createFailure.summary : createFailure.detail),
        { cause: createError instanceof Error ? createError : undefined }
      );
      throw createFailure.redacted && createError instanceof Error
        ? markRedactedCause(createFailed)
        : createFailed;
    }
    if (!isNameCollisionErrorFrom(createError, logicalId)) throw createError;
    const nameHeldElsewhere = replacementRequestsDifferentName({
      oldResourceType: resourceType,
      newResourceType: resourceType,
      desiredProperties: resolvedProps,
      recorded: currentResource.properties,
      observed: currentResource.observedProperties,
      physicalId: currentResource.physicalId,
    });
    if (nameHeldElsewhere !== undefined) {
      throw refusedBeforeApplyingUnlessReplayed(
        createError,
        markNonRetryable(
          new CdkdError(
            safeMsg`${logicalId} (${resourceType}) requires replacement because the ` +
              `provisioning layer cannot update it in place, but the create collided. ` +
              safeMsg`${renderNameHeldElsewhere(nameHeldElsewhere, currentResource.resourceType)} — so removing ` +
              `UpdateReplacePolicy: Retain would delete this resource and still ` +
              `collide. ` +
              (ownNameHolderAdvice(
                engine.replacementRun.supersededHost,
                stackName,
                logicalId,
                resourceType,
                resolvedProps
              ) ??
                `Choose a name no other resource holds, or delete the resource ` +
                  `holding it if it is yours.`),
            'NAMED_REPLACEMENT_COLLISION',
            createError instanceof Error ? createError : undefined
          )
        )
      );
    }
    const nameOrigin = replacementNameOrigin(
      logicalId,
      currentResource.physicalId,
      currentResource.resourceType
    );
    // Keep markNonRetryable: the chained name-collision text would otherwise be retried as a name
    // cooldown.
    throw markNonRetryable(
      new CdkdError(
        safeMsg`${logicalId} (${resourceType}) requires replacement because the ` +
          `provisioning layer cannot update it in place — but its physical name ` +
          `is still held by the existing resource AND ` +
          `UpdateReplacePolicy: Retain pins that resource in place. ` +
          safeMsg`${nameOrigin.descriptor}. ${nameOrigin.remedy} — with Retain, the old ` +
          `resource keeps the name, so a same-name replacement can never proceed. ` +
          `Removing UpdateReplacePolicy: Retain lets cdkd delete the old resource ` +
          `first, which destroys it and any data it holds.`,
        'NAMED_REPLACEMENT_COLLISION',
        createError instanceof Error ? createError : undefined
      )
    );
  }
  if (
    !retainOldOnReplace &&
    !createFirst &&
    createResult.physicalId === currentResource.physicalId &&
    !equalIdNamesDifferentResources({
      resourceType,
      physicalId: currentResource.physicalId,
      oldProperties: currentResource.properties,
      newProperties: resolvedProps,
      oldLayer: currentResource.provisionedBy,
      newLayer: replDecision.provisionedBy,
    })
  ) {
    engine.replacementRun.recreatedUnderSameId.add(logicalId);
  }
  if (retainOldOnReplace) {
    // A name-idempotent create (e.g. SQS CreateQueue) can return the retained resource itself;
    // fail before recording it as new.
    if (
      createResult.physicalId === currentResource.physicalId &&
      !equalIdNamesDifferentResources({
        resourceType,
        physicalId: currentResource.physicalId,
        oldProperties: currentResource.properties,
        newProperties: resolvedProps,
        oldLayer: currentResource.provisionedBy,
        newLayer: replDecision.provisionedBy,
      })
    ) {
      const idempotentNameOrigin = replacementNameOrigin(
        logicalId,
        currentResource.physicalId,
        currentResource.resourceType
      );
      throw markNonRetryable(
        new CdkdError(
          safeMsg`${logicalId} (${resourceType}) requires replacement, but its Create ` +
            `API is name-idempotent: the create returned the existing resource ` +
            safeMsg`(${displayPhysicalId(currentResource.resourceType, currentResource.physicalId)}) instead of creating a new one, and ` +
            `UpdateReplacePolicy: Retain pins that resource in place, so the new ` +
            safeMsg`properties were not applied. ${idempotentNameOrigin.descriptor}. ` +
            safeMsg`${idempotentNameOrigin.remedy} — with Retain, the old resource keeps ` +
            `the name, so a same-name replacement can never proceed.`,
          'NAMED_REPLACEMENT_IDEMPOTENT_CREATE'
        )
      );
    }
    engine.replacementRun.retainedOldOnReplacement.add(logicalId);
    engine.logger.warn(
      safeMsg`  ⚠ ${logicalId} has UpdateReplacePolicy: Retain — the old physical ` +
        safeMsg`resource (${displayPhysicalId(currentResource.resourceType, currentResource.physicalId)}) is RETAINED and is no longer ` +
        `tracked by cdkd: it keeps running and incurring cost, and ` +
        `\`cdkd destroy\` will not remove it. Delete it yourself once you no ` +
        `longer need its data.`
    );
    retainedSurvivorReason =
      `UpdateReplacePolicy: Retain kept the old ${resourceType} ` +
      `(${displayPhysicalId(currentResource.resourceType, currentResource.physicalId)}), now untracked by cdkd`;
  }
  const replacementResult: ResourceUpdateResult = {
    physicalId: createResult.physicalId,
    wasReplaced: true,
    ...(createResult.attributes && { attributes: createResult.attributes }),
    // This literal replaces the update result: drop the NoEcho declaration and sensitive
    // attributes are persisted unmasked.
    ...(createResult.noEchoAttributes === true && { noEchoAttributes: true }),
    ...(createResult.noEchoAttributeNames && {
      noEchoAttributeNames: createResult.noEchoAttributeNames,
    }),
    ...(createResult.secretNamedAttributeNames && {
      secretNamedAttributeNames: createResult.secretNamedAttributeNames,
    }),
    ...(retainedSurvivorReason !== undefined
      ? ({ outcome: 'partial', reason: retainedSurvivorReason } as const)
      : ({ outcome: 'updated' } as const)),
  };
  // Carry effectiveProperties over, or the desired bag is recorded and shows phantom drift.
  if (createResult.effectiveProperties) {
    replacementResult.effectiveProperties = createResult.effectiveProperties;
  }
  return {
    result: replacementResult,
    provisionedBy: replDecision.provisionedBy,
    captureProvider: replProvider,
  };
}
