import { samePhysicalId } from '../../replacement-name-holder/name-keys.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import {
  ccRoutedFinalSnapshotError,
  finalSnapshotMechanism,
  unsupportedFinalSnapshotError,
} from '../../../provisioning/final-snapshot.js';
import { protectionRefusalNote } from '../../../provisioning/protection-refusal.js';
import { cloudControlReplacementRefusal } from '../update-policy.js';
import { markRefusedBeforeApplying } from '../../prior-attempt-scope.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import { guardedReplacementCreate } from '../create.js';
import { type DeployEngine } from '../../deploy-engine.js';
import { printingSecretsFor, secretNameBagFor } from '../masking.js';
import {
  deleteReplacedAfterCreate,
  prepareCreateFirstFinalSnapshot,
  replaceDeleteFirstAndRecreate,
} from '../replacement.js';
import {
  applyDefaultNameForFallback,
  getCurrentStackInstanceId,
} from '../../../provisioning/resource-name.js';
import { generatedReplacementHolderAdvice, replacementNameOrigin } from '../name-collision.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  asIsMessage,
  displayAwsMessage,
  displaySafe,
  safeMsg,
} from '../../../utils/display-safe.js';
import { CdkdError } from '../../../utils/error-handler.js';
import {
  type ReplacementNameChange,
  renderNameHeldElsewhere,
  replacementOldHoldsSentName,
  replacementRequestsDifferentName,
} from '../../replacement-name-holder.js';
import { withCurrentResourceSecrets, withPrintingSecrets } from '../../resource-secrets-scope.js';
import { getStackRecords, withReplacementHolder } from '../../stack-records-scope.js';
import { deleteSkipReason } from '../../delete-outcome.js';
import { recordedIdsNameDifferentResources } from '../../type-change-guard.js';
import type { ResourceCreateResult, ResourceProvider } from '../../../types/resource.js';
import { isNameCollisionErrorFrom, markNonRetryable } from '../../retryable-errors.js';
import {
  createSecretMasker,
  createUnionSecretMasker,
  maskSecretsInText,
  unionOfSecretBags,
} from '../../secret-redaction.js';
import { convertDeleteBag } from '../../scalar-coerce.js';
import { noteRetainedResource } from '../../../provisioning/providers/create-token-ledger.js';
import {
  deletesFirstOnCollision,
  replacesDeleteFirst,
  type ReplacementBags,
} from '../../delete-first-replacement-types.js';
import type { ReplacementArmInput } from './arm-input.js';
import { keptDeclaredName, nameChangeAdvice } from './declared-name.js';
import { ownNameHolderAdvice } from '../../own-name-holder.js';
import { refusedBeforeApplyingUnlessReplayed } from '../../own-name-holder.js';
import { keepRetainedAccessKeys } from '../../stack-access-keys.js';

export async function replaceCreateFirst(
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
    typedPayloadLeaves,
    customResourceStackId,
    lostWithParent,
    nameChange,
    awaitInService,
  }: ReplacementArmInput & {
    lostWithParent: string | undefined;
    nameChange: ReplacementNameChange | undefined;
    awaitInService?: boolean;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- shape varies by ResourceProvider impl
): Promise<any> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- shape varies by ResourceProvider impl
  let createResult: any;
  const slotBags: ReplacementBags = {
    recorded: currentResource.properties,
    observed: currentResource.observedProperties,
    desired: resolvedProps,
  };
  const replacesOnCollision =
    engine.options.replace === true ||
    deletesFirstOnCollision(oldResourceType, resourceType, slotBags);
  if (awaitInService === true && replaceDecision.provisionedBy !== 'sdk') {
    throw markRefusedBeforeApplying(
      markNonRetryable(
        new CdkdError(
          cloudControlReplacementRefusal(logicalId),
          'UPDATE_POLICY_REPLACEMENT_REFUSED'
        )
      )
    );
  }
  // AWS lets the old link block the new one, so delete first; via the --replace helper so rollback
  // can re-create the old one.
  if (
    lostWithParent === undefined &&
    updateReplacePolicy !== 'Retain' &&
    replacesDeleteFirst(oldResourceType, resourceType, slotBags)
  ) {
    engine.logger.info(
      safeMsg`  ${resourceType} allows one copy at a time — deleting old ${logicalId} ` +
        safeMsg`(${displayPhysicalId(currentResource.resourceType, currentResource.physicalId)}) before creating its replacement...`
    );
    return replaceDeleteFirstAndRecreate(
      engine.replacementRun,
      engine.replacementDeps(),
      logicalId,
      resourceType,
      oldResourceType,
      currentResource,
      oldDeleteProvider,
      replaceProvider,
      replaceProps,
      updateSecrets,
      updateReplacePolicy,
      oldDeleteRoute.provisionedBy,
      noEchoDeleteValues,
      'the delete-first replacement',
      { typedPayloadLeaves, customResourceStackId }
    );
  }
  // A create can itself consume the old link, so surface snapshot refusals before it; live reads
  // and snapshot timing stay on the cleanup path.
  if (
    lostWithParent === undefined &&
    updateReplacePolicy === 'Snapshot' &&
    engine.options.skipFinalSnapshot !== true
  ) {
    const mechanism = finalSnapshotMechanism(
      oldResourceType,
      currentResource.provisionedBy,
      currentResource.properties
    );
    if (mechanism === 'refuse-unsupported-type' || mechanism === 'refuse-cc-routed') {
      const refusal =
        mechanism === 'refuse-cc-routed'
          ? ccRoutedFinalSnapshotError
          : unsupportedFinalSnapshotError;
      throw markRefusedBeforeApplying(
        markNonRetryable(refusal(logicalId, oldResourceType, '--skip-final-snapshot'))
      );
    }
  }
  engine.logger.info(safeMsg`  Creating new ${logicalId}...`);
  let deletedOldFirst = lostWithParent !== undefined;
  if (lostWithParent !== undefined) {
    engine.replacementRun.oldDeletedBeforeCreate.add(logicalId);
    engine.logger.info(
      safeMsg`  ${logicalId} went with ${lostWithParent}, which was destroyed and re-created under the same id: re-creating it`
    );
  }
  // A kept key is recorded before its successor exists, so a failed write strands no new key.
  if (lostWithParent === undefined && updateReplacePolicy === 'Retain') {
    await keepRetainedAccessKeys(oldResourceType, logicalId, currentResource.physicalId);
  }
  try {
    createResult = await guardedReplacementCreate(
      engine,
      {
        logicalId,
        resourceType,
        stackName,
        createdVia: replaceDecision.provisionedBy,
        resolvedProps,
        keepsName: lostWithParent !== undefined,
      },
      () =>
        engine.withRetry(
          () =>
            withReplacementHolder(
              logicalId,
              resourceType,
              lostWithParent === undefined && updateReplacePolicy !== 'Retain'
                ? currentResource
                : undefined,
              () =>
                withCurrentResourceSecrets(updateSecrets, () =>
                  replaceProvider.create(logicalId, resourceType, replaceProps, {
                    maskSecrets: createSecretMasker(updateSecrets),
                    ...(typedPayloadLeaves !== undefined && { typedPayloadLeaves }),
                    ...(customResourceStackId !== undefined && { customResourceStackId }),
                    ...(awaitInService === true && { awaitInService: true }),
                  })
                )
            ),
          logicalId,
          undefined,
          undefined,
          replaceProvider,
          lostWithParent !== undefined,
          resourceType
        )
    );
  } catch (createError) {
    // Mask first (the create got resolved values), then make display-safe: AWS text can echo
    // template values, and refusals are persisted.
    const createFailure = describeAwsFailure(createError);
    const createAwsMsg = displayAwsMessage(maskSecretsInText(createFailure.detail, updateSecrets));
    const createMsg = createFailure.redacted
      ? displaySafe(maskSecretsInText(createFailure.summary, updateSecrets))
      : createAwsMsg;
    const createSentence = createMsg.endsWith('.') ? createMsg.slice(0, -1) : createMsg;
    // "Already exists" detection is heuristic: delete-first only under --replace and once the old
    // resource is proven to hold the sent name.
    const nameCollision = isNameCollisionErrorFrom(createError, logicalId);
    if (!nameCollision) throw createError;
    if (createFailure.redacted) {
      engine.logger.debug(
        safeMsg`${maskSecretsInText(logicalId, updateSecrets)}: the create-first attempt collided: ${asIsMessage(createAwsMsg)}`
      );
    }
    const nameOrigin = replacementNameOrigin(
      logicalId,
      currentResource.physicalId,
      currentResource.resourceType
    );
    // If the template's name differs, another resource holds it: refuse under every flag, since
    // deleting the old one would only destroy it.
    const nameHeldElsewhere = replacementRequestsDifferentName({
      oldResourceType,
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
            safeMsg`${logicalId} (${resourceType}) requires replacement, but the create-first ` +
              safeMsg`attempt collided: ${createSentence}. ${renderNameHeldElsewhere(nameHeldElsewhere, currentResource.resourceType)}` +
              (engine.options.replace === true
                ? ` — so --replace was NOT applied and nothing was deleted.`
                : updateReplacePolicy === 'Retain'
                  ? ` — so removing UpdateReplacePolicy: Retain and re-running with ` +
                    `\`cdkd deploy --replace\` would delete this resource and still collide.`
                  : ` — so \`cdkd deploy --replace\` would delete this resource and still ` +
                    `collide.`) +
              ` ` +
              (ownNameHolderAdvice(
                engine.replacementRun.supersededHost,
                stackName,
                logicalId,
                resourceType,
                resolvedProps
              ) ??
                `Choose a name no other resource holds, or delete the resource holding it if ` +
                  `it is yours.`),
            'NAMED_REPLACEMENT_COLLISION',
            createError instanceof Error ? createError : undefined
          )
        )
      );
    }
    // The old id can spell a secret only the old record names. One pass over both: masking the new
    // ones first would cut the old value and leave its rest.
    const maskOldAndNew = (value: string): string =>
      maskSecretsInText(
        value,
        unionOfSecretBags([updateSecrets, printingSecretsFor(engine.secretsRun, logicalId)])
      );
    // Prove the old resource holds the name the create SENT (in the create's async scope), else
    // --replace could delete a resource that never held it.
    const holder = replacementOldHoldsSentName({
      createType: resourceType,
      holderType: oldResourceType,
      requested: replaceProps,
      generated: applyDefaultNameForFallback(logicalId, resourceType, resolvedProps, 'omit'),
      recorded: currentResource.properties,
      observed: currentResource.observedProperties,
      physicalId: currentResource.physicalId,
      logicalId,
      createdVia: replaceDecision.provisionedBy,
      holderVia: currentResource.provisionedBy,
      mask: maskOldAndNew,
    });
    const cloudFormationDeletesFirst =
      !holder.holds &&
      !holder.known &&
      updateReplacePolicy !== 'Retain' &&
      deletesFirstOnCollision(oldResourceType, resourceType, slotBags);
    if (!holder.holds && !cloudFormationDeletesFirst) {
      // With an instance id the next generation's name is newer than any old copy.
      const ownCopyAdvice =
        nameChange?.generated === true && getCurrentStackInstanceId() !== undefined
          ? undefined
          : ownNameHolderAdvice(
              engine.replacementRun.supersededHost,
              stackName,
              logicalId,
              resourceType,
              resolvedProps
            );
      const keptName = keptDeclaredName(
        {
          desiredProperties: resolvedProps,
          propertyChanges: Object.keys(resolvedProps).map((path) => ({
            path,
            oldValue: currentResource.properties?.[path],
            newValue: resolvedProps[path],
          })),
        },
        oldResourceType,
        resourceType
      );
      const flagClause =
        engine.options.replace === true
          ? ` --replace was NOT applied and nothing was deleted.`
          : updateReplacePolicy === 'Retain'
            ? ` Nothing was deleted. UpdateReplacePolicy: Retain keeps the resource ` +
              `being replaced in place; removing it and re-running with ` +
              `\`cdkd deploy --replace\` would refuse the same way rather than delete it.`
            : ` Nothing was deleted, and \`cdkd deploy --replace\` would refuse the ` +
              `same way rather than delete it.`;
      throw markNonRetryable(
        new CdkdError(
          maskSecretsInText(
            `${displaySafe(logicalId)} (${displaySafe(resourceType)}) requires ` +
              `replacement, but the create-first attempt collided: ${holder.diagnosis} — ` +
              (holder.known
                ? `so another resource holds the colliding name (an orphan of an ` +
                  `earlier attempt, or one made outside this stack), and deleting the ` +
                  `resource being replaced would destroy it and collide again.` +
                  flagClause +
                  (ownCopyAdvice !== undefined
                    ? ` ${ownCopyAdvice}`
                    : ` Remove or rename the resource holding that name if it is yours, ` +
                      `then re-run the deploy.`)
                : `so if another resource holds it (an orphan of an ` +
                  `earlier attempt, or one made outside this stack), deleting the ` +
                  `resource being replaced would destroy it and collide again.` +
                  flagClause +
                  (ownCopyAdvice !== undefined
                    ? ` ${ownCopyAdvice}`
                    : (keptName !== undefined
                        ? safeMsg` The template keeps ${keptName}, so the replacement asks for the ` +
                          safeMsg`name the old resource was created with: ` +
                          safeMsg`${nameChangeAdvice(resourceType, keptName)} ${keptName} as well, ` +
                          `as CloudFormation requires for a custom-named resource. Or, to keep the name, ` +
                          `remove or rename whatever holds it if it is yours — if `
                        : ` Remove or rename whatever holds that name if it is yours — if `) +
                      `that is the resource being replaced itself, delete it by hand — ` +
                      `then re-run the deploy.`)) +
              generatedReplacementHolderAdvice({
                stackName,
                logicalId,
                change: ownCopyAdvice === undefined ? nameChange : undefined,
                oldPhysicalId: currentResource.physicalId,
                oldResourceType: currentResource.resourceType,
                mask: maskOldAndNew,
              }) +
              ` Underlying collision: ${createMsg}`,
            updateSecrets
          ),
          'NAMED_REPLACEMENT_COLLISION',
          createError instanceof Error ? createError : undefined
        )
      );
    }
    if (updateReplacePolicy === 'Retain') {
      throw new CdkdError(
        safeMsg`${logicalId} (${resourceType}) requires replacement, but its physical name ` +
          `is still held by the existing resource AND UpdateReplacePolicy: Retain ` +
          safeMsg`pins that resource in place. ${nameOrigin.descriptor}. ` +
          safeMsg`${nameOrigin.remedy} — with Retain, the old resource keeps the name, so a ` +
          `same-name replacement can never proceed.`,
        'NAMED_REPLACEMENT_COLLISION'
      );
    }
    if (!replacesOnCollision) {
      throw new CdkdError(
        safeMsg`${logicalId} (${resourceType}) requires replacement, but the create-first ` +
          safeMsg`attempt collided with the existing resource: ${createSentence}. ` +
          safeMsg`${nameOrigin.descriptor}, so the CloudFormation-style safe replacement ` +
          `order (create the new resource before deleting the old) cannot reuse the ` +
          `occupied name — CloudFormation refuses this shape with "cannot update a ` +
          `stack when a custom-named resource requires replacing". ` +
          safeMsg`${nameOrigin.remedy}, or re-run with ${deployReplaceCommand()} to delete ` +
          `the old resource FIRST and recreate it under the same name (the resource ` +
          `is briefly unavailable while it is recreated).`,
        'NAMED_REPLACEMENT_COLLISION'
      );
    }
    engine.logger.info(
      `  Create-first collided with the existing resource and ` +
        safeMsg`${deleteFirstReason(engine, resourceType)} — deleting old ${logicalId} (${displayPhysicalId(currentResource.resourceType, currentResource.physicalId)}) first...`
    );
    deletedOldFirst = true;
    createResult = await replaceDeleteFirstAndRecreate(
      engine.replacementRun,
      engine.replacementDeps(),
      logicalId,
      resourceType,
      oldResourceType,
      currentResource,
      oldDeleteProvider,
      replaceProvider,
      replaceProps,
      updateSecrets,
      updateReplacePolicy,
      oldDeleteRoute.provisionedBy,
      noEchoDeleteValues,
      engine.options.replace === true ? undefined : 'the delete-first replacement',
      { typedPayloadLeaves, customResourceStackId }
    );
  }

  // A name-idempotent Create (e.g. SQS) returns the OLD resource as new, so deleting old would
  // destroy it. An equal id across types is not the same one.
  if (
    equalIdIsSameResource &&
    !deletedOldFirst &&
    samePhysicalId(resourceType, createResult.physicalId, currentResource.physicalId)
  ) {
    const idempotentNameOrigin = replacementNameOrigin(
      logicalId,
      currentResource.physicalId,
      currentResource.resourceType
    );
    // A create that minted another id made a new resource: delete it before refusing (and before
    // --replace deletes the old), leaving nothing untracked.
    const createdAnotherNote = await retireCreatedAnother(engine, {
      logicalId,
      resourceType,
      currentResource,
      createResult,
      replaceProvider,
      replaceProps,
      updateSecrets,
      customResourceStackId,
    });
    if (updateReplacePolicy === 'Retain') {
      throw new CdkdError(
        safeMsg`${logicalId} (${resourceType}) requires replacement, but its Create API is ` +
          `name-idempotent: the create-first attempt returned the existing resource ` +
          safeMsg`(${displayPhysicalId(currentResource.resourceType, currentResource.physicalId)}) instead of creating a new one, and ` +
          `UpdateReplacePolicy: Retain pins that resource in place. ` +
          safeMsg`${idempotentNameOrigin.descriptor}. ${idempotentNameOrigin.remedy} — with ` +
          `Retain, the old resource keeps the name, so a same-name replacement can ` +
          `never proceed.` +
          createdAnotherNote,
        'NAMED_REPLACEMENT_IDEMPOTENT_CREATE'
      );
    }
    if (!replacesOnCollision) {
      throw new CdkdError(
        safeMsg`${logicalId} (${resourceType}) requires replacement, but its Create API is ` +
          `name-idempotent: the create-first attempt returned the EXISTING resource ` +
          safeMsg`(${displayPhysicalId(currentResource.resourceType, currentResource.physicalId)}) instead of creating a new one, so deleting ` +
          `the "old" resource would silently destroy the resource the deploy just ` +
          safeMsg`reported as created. ${idempotentNameOrigin.descriptor}; ` +
          safeMsg`${idempotentNameOrigin.remedy}, or re-run with ` +
          `${deployReplaceCommand()} to delete the old resource FIRST and recreate ` +
          `it under the same name (the resource is briefly unavailable while it is ` +
          `recreated). Note: this branch is also reached when the old resource was ` +
          `deleted out-of-band and the physical id is name-derived — there the ` +
          `create was a genuine fresh create; \`--replace\` converges that case too.` +
          createdAnotherNote,
        'NAMED_REPLACEMENT_IDEMPOTENT_CREATE'
      );
    }
    if (createdAnotherNote !== '' && !createdAnotherNote.includes('deleted again')) {
      engine.logger.warn(safeMsg`  ⚠ ${logicalId}:${asIsMessage(createdAnotherNote)}`);
    }
    engine.logger.info(
      `  Create-first returned the existing resource (name-idempotent Create API) ` +
        safeMsg`and ${deleteFirstReason(engine, resourceType)} — deleting old ${logicalId} ` +
        safeMsg`(${displayPhysicalId(currentResource.resourceType, currentResource.physicalId)}) first...`
    );
    deletedOldFirst = true;
    createResult = await replaceDeleteFirstAndRecreate(
      engine.replacementRun,
      engine.replacementDeps(),
      logicalId,
      resourceType,
      oldResourceType,
      currentResource,
      oldDeleteProvider,
      replaceProvider,
      replaceProps,
      updateSecrets,
      updateReplacePolicy,
      oldDeleteRoute.provisionedBy,
      noEchoDeleteValues,
      engine.options.replace === true ? undefined : 'the delete-first replacement',
      { typedPayloadLeaves, customResourceStackId }
    );
  }

  if (deletedOldFirst) {
    // Old resource is already gone (delete-first fallback above).
  } else if (updateReplacePolicy === 'Retain') {
    engine.replacementRun.retainedOldOnReplacement.add(logicalId);
    await noteRetainedResource(oldResourceType, logicalId, currentResource.physicalId);
    engine.logger.info(
      safeMsg`  Retaining old ${logicalId} (${displayPhysicalId(currentResource.resourceType, currentResource.physicalId)}) - UpdateReplacePolicy: Retain`
    );
  } else {
    // Snapshot refusals propagate; a transient snapshot failure warns and SKIPS the delete, never
    // deleting without the promised snapshot.
    let cleanupFinalSnapshotId: string | undefined;
    let snapshotBlockedDelete = false;
    try {
      cleanupFinalSnapshotId = await prepareCreateFirstFinalSnapshot(
        engine.replacementDeps(),
        logicalId,
        oldResourceType,
        currentResource,
        updateReplacePolicy,
        createUnionSecretMasker([updateSecrets, secretNameBagFor(engine.secretsRun, logicalId)])
      );
    } catch (snapshotError) {
      if (
        snapshotError instanceof CdkdError &&
        snapshotError.code === 'FINAL_SNAPSHOT_UNSUPPORTED'
      ) {
        throw snapshotError;
      }
      snapshotBlockedDelete = true;
      engine.replacementRun.replacedOldMaySurvive.set(logicalId, 'kept');
      engine.logger.warn(
        safeMsg`  ⚠ Final snapshot for old ${logicalId} (${displayPhysicalId(currentResource.resourceType, currentResource.physicalId)}) ` +
          safeMsg`failed: ${asIsMessage(describeAwsFailure(snapshotError).detail)}. ` +
          `The old resource was NOT deleted (UpdateReplacePolicy: Snapshot) — delete it ` +
          `manually once you have a snapshot; it is no longer tracked in state.`
      );
    }
    if (!snapshotBlockedDelete) {
      await deleteReplacedAfterCreate(
        engine.replacementRun,
        engine.replacementDeps(),
        logicalId,
        oldResourceType,
        currentResource,
        oldDeleteProvider,
        currentResource.properties,
        cleanupFinalSnapshotId,
        updateReplacePolicy,
        updateSecrets,
        oldDeleteRoute.provisionedBy,
        noEchoDeleteValues,
        false,
        createResult.physicalId === currentResource.physicalId && resourceType === oldResourceType
      );
    }
  }
  return createResult;
}

/** Never delete an id another live state record holds, or when that cannot be told. */
async function retireCreatedAnother(
  engine: DeployEngine,
  input: {
    logicalId: string;
    resourceType: string;
    currentResource: { attributes?: Record<string, unknown> | undefined };
    createResult: ResourceCreateResult;
    replaceProvider: ResourceProvider;
    replaceProps: Record<string, unknown>;
    updateSecrets: Parameters<typeof withPrintingSecrets>[0];
    customResourceStackId?: string | undefined;
  }
): Promise<string> {
  const { logicalId, resourceType, currentResource, createResult } = input;
  const createdAttributes = createResult.attributes;
  if (
    !recordedIdsNameDifferentResources(resourceType, currentResource.attributes, createdAttributes)
  ) {
    return '';
  }
  const createdId = String(createdAttributes!['Id']);
  const leftNote = (why: string): string =>
    safeMsg` The resource this create made (${createdId}) was left in place: ${why}; ` +
    `delete it in AWS if no other resource of this stack uses it.`;
  const view = getStackRecords();
  if (view === undefined) return leftNote("cdkd could not read the stack's other records");
  for (const [otherId, record] of view.live()) {
    if (otherId !== logicalId && record?.attributes?.['Id'] === createdId) {
      return safeMsg` The resource this create returned (${createdId}) is ${otherId}'s, so it was kept.`;
    }
  }
  try {
    const sentProps = await convertDeleteBag(resourceType, input.replaceProps, [
      input.updateSecrets,
      secretNameBagFor(engine.secretsRun, logicalId),
    ]);
    const result = await withPrintingSecrets(input.updateSecrets, () =>
      input.replaceProvider.delete(logicalId, createResult.physicalId, resourceType, sentProps, {
        expectedRegion: engine.stackRegion,
        recordNamesAnother: true,
        recordedAttributes: createdAttributes,
        recordedCustomResourceStackId: input.customResourceStackId,
        maskSecrets: createUnionSecretMasker([
          input.updateSecrets,
          secretNameBagFor(engine.secretsRun, logicalId),
        ]),
      })
    );
    const skipped = deleteSkipReason(result);
    if (skipped !== undefined)
      return leftNote(safeMsg`its delete was not confirmed (${asIsMessage(skipped)})`);
    return ' The resource this create made under the same id was deleted again.';
  } catch (error) {
    const detail = maskSecretsInText(describeAwsFailure(error).summary, input.updateSecrets);
    return leftNote(
      safeMsg`its delete failed (${asIsMessage(detail)})` +
        protectionRefusalNote(error, createResult.physicalId)
    );
  }
}

function deleteFirstReason(engine: { options: { replace?: boolean } }, type: string): string {
  return engine.options.replace === true
    ? '--replace is set'
    : `CloudFormation replaces ${type} delete-first`;
}
