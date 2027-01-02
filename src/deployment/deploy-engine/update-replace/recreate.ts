import { samePhysicalId } from '../../replacement-name-holder/name-keys.js';
import { leavingSharedIds } from '../../same-id-holder.js';
import { owedDeleteContext } from '../../../state/unsettled-properties.js';
import {
  refuseCreateAfterReadsBeforeDelete,
  refuseCreateBeforeDelete,
  replacedCopy,
} from '../../../provisioning/refuse-create.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { protectionRefusalNote } from '../../../provisioning/protection-refusal.js';
import { guardedReplacementCreate } from '../create.js';
import { InterruptedError, type DeployEngine } from '../../deploy-engine.js';
import { printingSecretsFor, secretNameBagFor } from '../masking.js';
import { prepareFinalSnapshotForDelete, replacementDeleteContext } from '../replacement.js';
import type { ResourceDeleteResult } from '../../../types/resource.js';
import { green } from '../../../utils/colors.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { renameMakesRecreateCreateFirst } from '../../replacement-name-holder.js';
import { isInUseOrConflictRefusal } from '../../superseded-resources.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { deleteSkipReason, deleteSkippedMessage } from '../../delete-outcome.js';
import { reportDeleteGuards } from '../../delete-guard-scope.js';
import { withCurrentResourceSecrets, withPrintingSecrets } from '../../resource-secrets-scope.js';
import { withRetry } from '../../retry.js';
import { isRecreateRetryableError, markRedactedCause } from '../../retryable-errors.js';
import {
  createSecretMasker,
  createUnionSecretMasker,
  maskSecretsInError,
  maskSecretsInText,
  unionOfSecretBags,
} from '../../secret-redaction.js';
import { convertDeleteBag } from '../../scalar-coerce.js';
import { noteRetainedResource } from '../../../provisioning/providers/create-token-ledger.js';
import { refuseRestoreFromItself } from '../../../provisioning/restore-source-guard.js';
import { recreatedAsContext } from '../../../provisioning/inline-parent-holders.js';
import { verifyRestoreSourceIdentity } from '../../restore-source-identity.js';
import type { ReplacementArmInput } from './arm-input.js';
import { replaysCreatedResource } from '../../idempotent-create.js';

export async function recreateDestroyThenCreate(
  engine: DeployEngine,
  {
    currentResource,
    equalIdIsSameResource,
    logicalId,
    noEchoDeleteValues,
    oldDeleteProvider,
    oldDeleteRoute,
    oldResourceType,
    replaceDecision,
    replaceProps,
    replaceProvider,
    resolvedProps,
    resourceType,
    stackName,
    updateReplacePolicy,
    updateSecrets,
    recreateViaCcApi,
    typedPayloadLeaves,
    customResourceStackId,
    sameStackDependents = [],
  }: ReplacementArmInput & {
    recreateViaCcApi: boolean;
    sameStackDependents?: readonly string[];
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- shape varies by ResourceProvider impl
): Promise<any> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- shape varies by ResourceProvider impl
  let createResult: any;
  refuseRestoreFromItself(resourceType, replaceProps, currentResource.physicalId, logicalId, {
    region: engine.stackRegion,
    account: engine.options.consumerAccount,
    attributes: currentResource.attributes,
  });
  await verifyRestoreSourceIdentity({
    resourceType,
    logicalId,
    physicalId: currentResource.physicalId,
    properties: replaceProps,
    attributes: currentResource.attributes,
    stackName,
    region: engine.stackRegion,
    provider: () => engine.providerRegistry.getProvider(resourceType),
  });
  const createContext = {
    maskSecrets: createSecretMasker(updateSecrets),
    ...(typedPayloadLeaves !== undefined && { typedPayloadLeaves }),
    ...(customResourceStackId !== undefined && { customResourceStackId }),
  };
  // Run create pre-flights in the create's secret scope and BEFORE the delete, so a refused create
  // keeps the old resource.
  withCurrentResourceSecrets(updateSecrets, () =>
    refuseCreateBeforeDelete(replaceProvider, logicalId, resourceType, replaceProps, createContext)
  );
  await withCurrentResourceSecrets(updateSecrets, () =>
    refuseCreateAfterReadsBeforeDelete(
      replaceProvider,
      logicalId,
      resourceType,
      replaceProps,
      createContext,
      replacedCopy(currentResource, oldResourceType),
      (operation) => engine.withRetry(operation, logicalId, undefined, undefined, replaceProvider)
    )
  );
  const recreateFlagName = recreateViaCcApi
    ? '--recreate-via-cc-api'
    : '--recreate-via-sdk-provider';
  if (updateReplacePolicy === 'Retain') {
    engine.replacementRun.retainedOldOnReplacement.add(logicalId);
    await noteRetainedResource(oldResourceType, logicalId, currentResource.physicalId);
    engine.logger.warn(
      safeMsg`  ⚠ ${logicalId} has UpdateReplacePolicy: Retain — ${recreateFlagName} will ` +
        safeMsg`leak the old physical resource (${displayPhysicalId(currentResource.resourceType, currentResource.physicalId)}). The new ` +
        `resource shares the same name where applicable; if the type ` +
        `has user-supplied names (e.g. functionName, bucketName), the create will ` +
        `deterministically collide with the retained orphan.`
    );
  } else {
    engine.logger.info(
      safeMsg`  Destroying old ${logicalId} (${displayPhysicalId(currentResource.resourceType, currentResource.physicalId)}) before recreate...`
    );
    // Snapshot outside the try so its typed FINAL_SNAPSHOT_* error is not rewrapped as a delete
    // failure.
    const recreateFinalSnapshotId = await prepareFinalSnapshotForDelete(
      engine.replacementDeps(),
      logicalId,
      oldResourceType,
      currentResource,
      updateReplacePolicy,
      createUnionSecretMasker([updateSecrets, secretNameBagFor(engine.secretsRun, logicalId)])
    );
    const recreateDeleteProps = await convertDeleteBag(
      oldResourceType,
      currentResource.properties,
      [updateSecrets, secretNameBagFor(engine.secretsRun, logicalId)]
    );
    let recreateDeleteResult: void | ResourceDeleteResult;
    await engine.replacementRun.markBeforeOldDelete(logicalId);
    engine.replacementRun.noteOldDeleteSent(logicalId);
    try {
      recreateDeleteResult = await withPrintingSecrets(updateSecrets, () =>
        leavingSharedIds(oldDeleteProvider, currentResource).delete(
          logicalId,
          currentResource.physicalId,
          oldResourceType,
          recreateDeleteProps,
          {
            expectedRegion: engine.stackRegion,
            forceDataDelete: engine.options.forceStatefulRecreation === true,
            ...(recreateFinalSnapshotId !== undefined && {
              finalSnapshotIdentifier: recreateFinalSnapshotId,
            }),
            ...replacementDeleteContext(engine.replacementDeps(), updateReplacePolicy),
            stackHoldersStillAttached: true,
            ...recreatedAsContext(oldResourceType, replaceProps),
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
      engine.replacementRun.noteOldDeleteFailed(logicalId, deleteError);
      // Mask before flattening (safeMsg), with the printing bag too: a later mask misses a needle
      // holding a newline. Mask `cause` as well.
      const shownSecrets = unionOfSecretBags([
        updateSecrets,
        printingSecretsFor(engine.secretsRun, logicalId),
      ]);
      const dependentHint =
        sameStackDependents.length > 0 && isInUseOrConflictRefusal(deleteError)
          ? '\n' +
            safeMsg`  ${maskSecretsInText(logicalId, shownSecrets)}'s replacement is not known to take a new name, so ` +
            safeMsg`${recreateFlagName} deletes the old resource before it creates the new ` +
            safeMsg`one, while resources of this stack still depend on it ` +
            safeMsg`(${sameStackDependents.map((id) => maskSecretsInText(id, shownSecrets)).join(', ')}); ` +
            `AWS refuses that delete while one of them uses it. ` +
            (renameMakesRecreateCreateFirst({
              resourceType,
              oldResourceType,
              recorded: currentResource.properties,
              observed: currentResource.observedProperties,
            })
              ? `Give it a new name in the template, so that the recreate creates the new ` +
                `resource first and deletes the old one once its dependents have moved, or ` +
                `remove`
              : `Remove`) +
            ` those dependents from the template, deploy, recreate it, and add them back.`
          : '';
      const deleteFailure = describeAwsFailure(deleteError);
      const destroyFailureText = (text: string): string =>
        safeMsg`Failed to destroy old resource ${maskSecretsInText(logicalId, shownSecrets)} ` +
        safeMsg`(${maskSecretsInText(String(displayPhysicalId(currentResource.resourceType, currentResource.physicalId)), shownSecrets)}) during ${recreateFlagName}` +
        protectionRefusalNote(deleteError, currentResource.physicalId) +
        ': ' +
        safeMsg`${asIsMessage(maskSecretsInText(text, shownSecrets))}` +
        dependentHint;
      if (deleteFailure.redacted) {
        engine.logger.debug(destroyFailureText(deleteFailure.detail));
      }
      const destroyFailure = new Error(
        destroyFailureText(deleteFailure.redacted ? deleteFailure.summary : deleteFailure.detail),
        {
          cause:
            deleteError instanceof Error
              ? maskSecretsInError(deleteError, updateSecrets)
              : undefined,
        }
      );
      throw deleteFailure.redacted && deleteError instanceof Error
        ? markRedactedCause(destroyFailure)
        : destroyFailure;
    }
    reportDeleteGuards(recreateDeleteResult, {
      physicalId: currentResource.physicalId,
      resourceType: oldResourceType,
      provisionedBy: oldDeleteRoute.provisionedBy,
    });
    const recreateSkipReason = deleteSkipReason(recreateDeleteResult);
    if (recreateSkipReason !== undefined) {
      engine.replacementRun.deleteMarking.settle(logicalId);
      throw new Error(
        deleteSkippedMessage(
          logicalId,
          displayPhysicalId(currentResource.resourceType, currentResource.physicalId),
          recreateSkipReason,
          `during ${recreateFlagName}`
        )
      );
    }
    if (engine.replacementRun.noteOldDeleted(logicalId, recreateDeleteResult)) {
      engine.logger.info(safeMsg`  ${green('✓')} Old resource deleted`);
      await oldDeleteProvider.waitForNameReleased?.(
        logicalId,
        currentResource.physicalId,
        oldResourceType,
        {
          isInterrupted: () => engine.userInterrupted,
          maskSecrets: createSecretMasker(updateSecrets),
        }
      );
    }
  }

  engine.logger.info(safeMsg`  Creating new ${logicalId}...`);
  // Outer retry also covers late name release ("already exists"), which the inner default
  // classifier rejects; the two loops compound.
  createResult = await guardedReplacementCreate(
    engine,
    {
      logicalId,
      resourceType,
      stackName,
      createdVia: replaceDecision.provisionedBy,
      resolvedProps,
    },
    () =>
      withRetry(
        () =>
          engine.withRetry(
            () =>
              withCurrentResourceSecrets(updateSecrets, () =>
                replaceProvider.create(logicalId, resourceType, replaceProps, createContext)
              ),
            logicalId,
            undefined,
            undefined,
            replaceProvider,
            true,
            resourceType
          ),
        logicalId,
        {
          stopAtResourceDeadline: true,
          ...(replaysCreatedResource(replaceProvider, resourceType) && {
            replayCreatedResource: true,
          }),
          maxRetries: 8,
          initialDelayMs: 2_000,
          maxDelayMs: 10_000,
          logger: engine.maskingRetryLoggerFor(updateSecrets),
          isInterrupted: () => engine.userInterrupted,
          onInterrupted: () => new InterruptedError('user'),
          isRetryable: isRecreateRetryableError,
        }
      )
  );

  // Under Retain the old resource survives, so a name-idempotent Create can return it as "new";
  // fail before state bookkeeping.
  if (
    equalIdIsSameResource &&
    updateReplacePolicy === 'Retain' &&
    samePhysicalId(resourceType, createResult.physicalId, currentResource.physicalId)
  ) {
    throw new CdkdError(
      safeMsg`${logicalId} (${resourceType}) recreate returned the existing resource ` +
        safeMsg`(${displayPhysicalId(currentResource.resourceType, currentResource.physicalId)}) instead of creating a new one — its Create ` +
        `API is name-idempotent — and UpdateReplacePolicy: Retain means the old ` +
        `resource was never destroyed, so the new properties were not applied. ` +
        `Rename the resource in your CDK code (or remove the explicit physical ` +
        `name) so the recreate can produce a genuinely new resource.`,
      'NAMED_REPLACEMENT_IDEMPOTENT_CREATE'
    );
  }
  return createResult;
}
