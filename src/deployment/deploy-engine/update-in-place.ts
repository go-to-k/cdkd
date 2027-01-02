import { newFsxRoutes } from '../../provisioning/fsx-route-tables.js';
import { updateCaptureContext } from './update-in-place/capture-context.js';
import { updateLeavingSharedIds } from '../same-id-holder.js';
import { ccBaselineOf } from '../complete-live-read.js';
import { withLatestHeldBefore } from '../../provisioning/cloud-control/elb-classic-held-before.js';
import { markRefusedBeforeApplying } from '../prior-attempt-scope.js';
import { dropMarksOfMissingResource } from './execute/own-update-marks.js';
import { rollingSignalsFor, warnUnwaitedCreationPolicy } from './signal-receiver-run.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { clearCreatedReport } from '../../provisioning/created-resource-sink.js';
import { buildObservedCaptureSiblings, ownWriteSentOf } from './observed-capture.js';
import {
  noteSecretNamedRecord,
  registerNoEchoAttributes,
  stackSecretNameMasker,
} from './masking.js';
import { type DeployEngine } from '../deploy-engine.js';
import type { ProvisionCounts, ResourceOutcomeSignal } from '../deploy-engine.js';
import {
  getCurrentStackInstanceId,
  withNameGeneration,
  withoutGeneratedFallbackName,
} from '../../provisioning/resource-name.js';
import {
  nameGenerationCarriedFrom,
  nameGenerationField,
  nextNameGeneration,
} from '../../state/name-generation.js';
import { isPinnedToCcApi, preparePropertiesForCcApi } from './routing.js';
import { extractTemplateAttributes, propertiesToRecord } from './record-shape.js';
import {
  stillUnsettledFields,
  unsettledReplacedField,
  unsettledItemsOf,
  unsettledPropertiesOf,
  joinedItems,
  leftUnsettledItemsOf,
  ownMarksLeft,
  withoutReportedItems,
  withLeftUnsettled,
} from '../../state/unsettled-properties.js';
import {
  addedByFailedUpdateWarning,
  settleUnsettledPrevious,
  splitUnhandledRemovals,
  deployedBaseline,
  unsettledAfterUpdateWithItems,
} from '../unsettled-convergence.js';
import { namesToConfirm } from '../confirmed-lists.js';
import { withUnchangedSecretPrincipalLists } from '../../provisioning/iam-policy-targets.js';
import { withRecreatedAttachmentsDropped } from '../child-of-recreated-parent.js';
import { sdkAddressedRecord } from '../../provisioning/provider-registry.js';
import { ccIdentifierFromSdkRecord } from '../../provisioning/cc-identifier-from-sdk.js';
import { sdkMigrationNotice } from './update-in-place/sdk-migration-notice.js';
import { ccAutoRouteUpdateFailureRemedy } from '../../provisioning/cc-autoroute-update-remedy.js';
import {
  prepareRemovalForUpdate,
  removalWarning,
  withoutInjectedRemovals,
} from '../../provisioning/update-removal.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import { type ResourceState, hasUnverifiableParameterRefusal } from '../../types/state.js';
import { customResourceStackIdField } from '../../provisioning/custom-resource-stack-id.js';
import { recordedTypedPayloadLeavesOf } from '../../provisioning/custom-resource-payload-types.js';
import { customResourcePayloadLeaves } from './custom-resource-payload-leaves.js';
import {
  acceptedWriteNoter,
  recordObservedContext,
  unsettledMarkSinks,
} from './update-in-place/unsettled-marks.js';
import { withAcceptedWrites } from '../../utils/accepted-writes.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { previousAsSent } from '../resent-updates.js';
import { undoSent } from '../refused-undo.js';
import { withPendingRemovalReadds } from './update-in-place/pending-removal-readds.js';
import { removedReferentsContext } from './update-in-place/removed-referents.js';
import { updatePolicyContext } from './update-policy.js';
import { acceptedCreateOnlyDropsField, secretNamedAttributesField } from './record-shape.js';
import { cachedCreateOnlyPropertyPaths } from '../../provisioning/create-only-properties.js';
import { hasPassProvenance } from '../secret-redaction/reference-provenance.js';
import { referenceProvenanceOf } from '../reference-provenance-record.js';
import { safeMsg } from '../../utils/display-safe.js';
import { CdkdError, ResourceUpdateNotSupportedError } from '../../utils/error-handler.js';
import { formatResourceLine } from '../../utils/resource-line.js';
import { withCurrentResourceSecrets } from '../resource-secrets-scope.js';
import { attributesAfterUpdate } from '../recorded-identity-attributes.js';
import { differingIdentityWarning } from '../../provisioning/recorded-identity.js';
import { isUpdateUnsupportedError, markNonRetryable } from '../retryable-errors.js';
import { createSecretMasker } from '../secret-redaction.js';
import { updatePartialMessage, updatePartialReason } from '../update-outcome.js';
import type { LiveRenderer } from '../../utils/live-renderer.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import { buildResolverContext, maskedInputSources } from './resolver-context.js';
import { noEchoDeleteValuesFromResolved } from '../noecho-delete-reresolution.js';
import { carriedNoEchoMacs, noEchoUpdateContext, noEchoPositionSources } from './noecho-macs.js';
import { collectingTagSends, type TagSend } from '../../provisioning/tag-sends.js';
import { secretPropertiesOf } from '../secret-redaction/recorded-secrecy.js';
import { deleteOldIdAfterDeploy } from './replacement/cleanup-old-id.js';
import { retainedDeleteFirstRefusal } from './replacement/in-update-repoint.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';
import { replaceFallbackFor } from './update-in-place/replace-fallback.js';
import { forwardInUpdateRepoint } from './update-in-place/repoint-on-copy.js';
import { keepRetainedInUpdateOld } from './update-in-place/retain-on-replace.js';
import { clearExportsForReplacement } from './late-export-check.js';
import { markReplacedFromInPlaceRow } from './update-in-place/replaced-readers-mark.js';
import {
  isNotUpdatableError,
  notUpdatableRemedy,
  refusedKeysOr,
  withUpdateFailureRemedy,
} from './update-in-place/update-failure-remedy.js';
import { writeOnlySecretsForUpdate } from './update-in-place/write-only-secret-skip.js';
import { baselinePendingField } from '../observed-capture-missed.js';
import { takeCurrentVersions, versionsAfterUpdate } from '../same-content-versions.js';
import { followPortMove } from '../../provisioning/db-cluster-member-port.js';

export async function updateInPlace(
  engine: DeployEngine,
  {
    changedProperties,
    noEchoOnlyChangedProperties,
    changedAsWritten,
    conditions,
    counts,
    currentProps,
    currentPropsAsWritten,
    currentResource: recordedResource,
    dependencies,
    desiredForSkipCheckAsWritten,
    logicalId,
    noEchoHeldPaths,
    parameterValues,
    progress,
    renderer,
    resolvedProps,
    resourceType,
    stackName,
    stateResources,
    template,
    updateReplacePolicy,
    updateSecrets,
    reattach,
    askBeforeUpdateReplaces,
  }: {
    changedProperties: ReadonlySet<string>;
    noEchoOnlyChangedProperties?: ReadonlySet<string>;
    changedAsWritten?: ReadonlySet<string>;
    conditions: Record<string, boolean> | undefined;
    counts: ProvisionCounts | undefined;
    currentProps: Record<string, unknown>;
    currentPropsAsWritten: Record<string, unknown>;
    currentResource: ResourceState;
    dependencies: string[] | undefined;
    desiredForSkipCheckAsWritten: Record<string, unknown>;
    logicalId: string;
    noEchoHeldPaths: Set<string>;
    parameterValues: Record<string, unknown> | undefined;
    progress: { current: number; total: number } | undefined;
    renderer: LiveRenderer;
    resolvedProps: Record<string, unknown>;
    resourceType: string;
    stackName: string;
    stateResources: Record<string, ResourceState>;
    template: CloudFormationTemplate | undefined;
    updateReplacePolicy: 'Delete' | 'Retain' | 'Snapshot' | undefined;
    updateSecrets: RecordedSecretValues;
    reattach?: boolean;
    askBeforeUpdateReplaces?: (nothingSent: boolean) => Promise<void>;
  }
): Promise<ResourceOutcomeSignal | void> {
  // A Cloud Control record stays there unless the routing decision sets sdkMigration; an SDK
  // record can move to Cloud Control for an SDK-unwired property.
  engine.logger.debug(safeMsg`Updating ${logicalId} (${resourceType})`);
  const updateDecision = engine.providerRegistry.getProviderFor({
    resourceType,
    properties: resolvedProps,
    provisionedBy: recordedResource.provisionedBy,
    // Pass the record's properties, not the diff's current side: a property applied via CC then
    // removed from the template must stay visible.
    previousProperties: recordedResource.properties,
    ...(isPinnedToCcApi(engine.options, stackName, logicalId) && { forceCcApi: true }),
  });
  // A layer change must use the target layer's physical id form everywhere; a failed update writes
  // nothing, keeping the old id and layer.
  const movesToCcApi =
    updateDecision.provisionedBy === 'cc-api' && recordedResource.provisionedBy !== 'cc-api';
  const currentResource: ResourceState =
    updateDecision.sdkMigration === true
      ? await sdkAddressedRecord(recordedResource, logicalId, engine.stackRegion)
      : movesToCcApi
        ? { ...recordedResource, physicalId: await ccIdentifierFromSdkRecord(recordedResource) }
        : recordedResource;
  if (movesToCcApi && currentResource.physicalId !== recordedResource.physicalId) {
    engine.logger.info(
      safeMsg`  ${logicalId}: moving to Cloud Control, addressed by its Cloud Control identifier`
    );
  }
  if (updateDecision.sdkMigration === true) {
    const idPreserved = currentResource.physicalId === recordedResource.physicalId;
    engine.logger.info(sdkMigrationNotice(logicalId, resourceType, idPreserved));
  }
  const updateProvider = updateDecision.provider;
  if (updateDecision.provisionedBy === 'sdk') engine.replacementRun.sdkUpdates.add(logicalId);
  const updateProps =
    updateDecision.provisionedBy === 'cc-api'
      ? withoutGeneratedFallbackName(
          resourceType,
          resolvedProps,
          preparePropertiesForCcApi(
            engine.providerRegistry,
            resourceType,
            resolvedProps,
            logicalId,
            'omit'
          )
        )
      : resolvedProps;
  const clearForReplacement = async (nothingSent: boolean) => {
    await askBeforeUpdateReplaces?.(nothingSent);
    return clearExportsForReplacement(engine, {
      stackName,
      logicalId,
      template,
      stateResources,
      conditions,
    });
  };
  // In-memory only: only for paths AWS confirmed hold the NoEcho value, use the sent value, or
  // providers see *** as a create-only change and re-create or patch.
  const previousWithNoEchoHeld =
    noEchoHeldPaths.size === 0
      ? currentPropsAsWritten
      : {
          ...currentPropsAsWritten,
          ...Object.fromEntries(
            [...noEchoHeldPaths]
              .filter((path) => Object.prototype.hasOwnProperty.call(updateProps, path))
              .map((path) => [path, updateProps[path]])
          ),
        };
  const { previous: previousWithSecretsDropped, dropped: droppedPrincipalKinds } =
    withUnchangedSecretPrincipalLists(
      resourceType,
      currentResource.physicalId,
      previousWithNoEchoHeld,
      desiredForSkipCheckAsWritten
    );
  const reattached =
    reattach === true
      ? withRecreatedAttachmentsDropped({
          resourceType,
          templateProperties: template?.Resources?.[logicalId]?.Properties,
          previous: previousWithSecretsDropped,
          recreatedUnderSameId: engine.replacementRun.recreatedUnderSameId,
          recordOf: (id) => (Object.hasOwn(stateResources, id) ? stateResources[id] : undefined),
          conditions,
        })
      : undefined;
  const resent = engine.replacementRun.resentUpdates.get(logicalId);
  const maskedLeftovers = new Set<string>();
  const previousAsRecorded = reattached?.previous ?? previousWithSecretsDropped;
  const previousForUpdate = previousAsSent(
    previousAsRecorded,
    updateProps,
    resent,
    (key) => maskedLeftovers.add(key),
    isCustomResourceType(resourceType)
  );
  if (maskedLeftovers.size > 0) {
    const keys = [...maskedLeftovers].sort().join(', ');
    engine.logger.warn(
      safeMsg`${logicalId} (${resourceType}): an earlier failed update may have added something to ${keys} that holds a secret. cdkd keeps no copy of it, so it cannot remove it, nor tell a custom resource's handler what it was: check ${keys} in AWS and remove by hand what the template does not declare.`
    );
  }
  const changedForProvider = new Set(changedProperties);
  const noEchoOnlyForProvider = new Set(noEchoOnlyChangedProperties ?? []);
  for (const key of new Set([
    ...Object.keys(previousWithNoEchoHeld),
    ...Object.keys(previousForUpdate),
  ])) {
    if (
      keyOrderFreeJson(previousForUpdate[key]) !== keyOrderFreeJson(previousWithNoEchoHeld[key])
    ) {
      changedForProvider.add(key);
      noEchoOnlyForProvider.delete(key);
    }
  }
  engine.replacementRun.sentAsChanged.set(logicalId, [...changedForProvider].sort());
  // prettier-ignore
  const { unsettled, context: readdContext } = withPendingRemovalReadds(unsettledPropertiesOf(currentResource), currentResource, updateProps, updateDecision.provisionedBy);
  const unsettledItems = unsettledItemsOf(currentResource);
  // A forced no-change update marks every key. RestApi cannot reach this today; if it does,
  // exclude its body keys: an overwrite put deletes out-of-definition resources.
  if (changedForProvider.size === 0) {
    noEchoOnlyForProvider.clear();
    for (const key of new Set([...Object.keys(updateProps), ...Object.keys(previousForUpdate)])) {
      changedForProvider.add(key);
    }
  }
  if (reattached !== undefined) {
    engine.logger.info(
      safeMsg`  ${logicalId} (${resourceType}) lost its attachment to ${reattached.parents.join(', ')}, which this deploy re-created under the same name: attaching it again`
    );
  }
  if (droppedPrincipalKinds.length > 0) {
    const kinds = droppedPrincipalKinds.join(' / ');
    engine.logger.warn(
      safeMsg`${logicalId} (${resourceType}): the recorded ${kinds} holds a secret reference the template still spells the same way, so cdkd re-applies it to the principals this deploy resolved it to and removes it from none of them. If that secret's value changed since the last deploy, a principal only the OLD value named still has the policy or membership: remove it from that principal by hand.`
    );
  }

  const unsettledIdentity = {
    provider: updateProvider,
    logicalId,
    physicalId: currentResource.physicalId,
    resourceType,
    recordedProperties: currentResource.properties ?? {},
    ccBaseline: ccBaselineOf(currentResource),
  };
  const sentByFailedUpdates = engine.replacementRun.sentByFailedUpdates.get(logicalId) ?? [];
  let shownBefore: Record<string, unknown> | undefined;
  const previousSettled = await settleUnsettledPrevious({
    ...unsettledIdentity,
    names: unsettled,
    sent: sentByFailedUpdates,
    previous: previousForUpdate,
    desired: updateProps,
    attemptedItems: unsettledItems,
    observed: currentResource.observedProperties,
    onShown: (shown) => (shownBefore = shown),
    warn: (message) => engine.logger.warn(message),
  });
  if (unsettled.has('Tags')) {
    engine.logger.warn(
      safeMsg`${logicalId} (${resourceType}): an earlier failed update left Tags unsettled. cdkd re-applies the template's tags and removes the recorded ones the template dropped, plus the ones that failed update was recorded adding. A tag it added that no template declares stays when cdkd did not record adding it (most resource types record none) or cannot read the resource now; remove such a tag by hand if it should not be there.`
    );
  }

  const removal = prepareRemovalForUpdate(
    updateProvider,
    resourceType,
    updateProps,
    previousSettled
  );

  let result;
  let attemptMarks: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  let resultProvisionedBy = updateDecision.provisionedBy;
  // captureProvider moves in lockstep with resultProvisionedBy from the same decision; re-deriving
  // via getProviderFor can pick another layer.
  let captureProvider = updateProvider;
  let replacedAtGeneration: number | undefined;
  const inlinePolicyClaimed = engine.inlinePolicyClaimedFor(
    resourceType,
    logicalId,
    stateResources
  );
  const typedPayloadLeaves = customResourcePayloadLeaves(
    resourceType,
    template?.Resources?.[logicalId]?.Properties,
    resolvedProps,
    template,
    conditions,
    stateResources
  );
  const updatePolicy = updatePolicyContext(
    engine.options.updatePolicy,
    engine.logger,
    logicalId,
    resourceType,
    template?.Resources?.[logicalId],
    updateDecision.provisionedBy,
    changedProperties,
    engine.resolvedUpdatePolicies.get(logicalId)
  );
  const unchangedWriteOnlySecrets = await writeOnlySecretsForUpdate(engine, logicalId, {
    resourceType,
    record: recordedResource,
    route: updateDecision.provisionedBy,
    sdkMigration: updateDecision.sdkMigration === true,
    unsettled,
    changed: changedForProvider,
    previous: previousSettled,
    desired: removal.properties,
    secrets: updateSecrets,
  });
  // An earlier attempt may have written before it failed, so only a first one proves nothing was sent.
  let attempts = 0;
  // The marker save failed, so the provider sent no delete of its old copy.
  let oldDeleteWithheld = false;
  let replacedOrder: 'create-first' | 'delete-first' | undefined;
  const retainOld = updateReplacePolicy === 'Retain';
  const repoint = forwardInUpdateRepoint(engine, {
    ...{ logicalId, resourceType, stackName, currentResource, stateResources, resolvedProps },
    ...{ dependencies, template, typedPayloadLeaves, updateReplacePolicy, inlinePolicyClaimed },
    customResourceStackId: currentResource.customResourceStackId,
    provisionedBy: updateDecision.provisionedBy,
  });
  const tagSends: TagSend[] = [];
  try {
    result = await engine.withRetry(
      () => {
        attempts++;
        // Bind the secrets scope on update too, or an existing nested stack persists the parent's
        // plaintext.
        const sinks = unsettledMarkSinks(engine, logicalId, resolvedProps, currentResource);
        const accepted = acceptedWriteNoter(engine, {
          logicalId,
          resourceType,
          provider: updateProvider,
          provisionedBy: updateDecision.provisionedBy,
        });
        let replacing = false;
        const undo = {
          ...unsettledIdentity,
          previous: previousSettled,
          desired: updateProps,
          keys: resent?.keys ?? new Set<string>(),
          asRecorded: {
            ...previousSettled,
            ...Object.fromEntries(
              [...(resent?.keys ?? [])].map((key) => [key, previousAsRecorded[key]])
            ),
          },
          mayResend: () => !replacing,
          warn: (message: string) => engine.logger.warn(message),
        };
        const send = (previousSide: Record<string, unknown>) =>
          updateLeavingSharedIds(updateProvider).update(
            logicalId,
            currentResource.physicalId,
            resourceType,
            removal.properties,
            previousSide,
            {
              maskSecrets: createSecretMasker(updateSecrets),
              maskStackSecretNames: stackSecretNameMasker(engine.secretsRun),
              expectedRegion: engine.stackRegion,
              beforeReplace: async (order, change) => {
                if (order === 'delete-first' && retainOld && change?.cfnUpdatesInPlace !== true) {
                  const refusal = retainedDeleteFirstRefusal(logicalId);
                  throw attempts === 1 ? markRefusedBeforeApplying(refusal) : refusal;
                }
                replacedOrder = order;
                if (change?.cfnUpdatesInPlace === true) {
                  engine.replacementRun.cfnUpdatesInPlace.add(logicalId);
                }
                accepted.stop();
                replacing = true;
                await clearForReplacement(attempts === 1);
                if (order === 'create-first' && attempts === 1) {
                  engine.replacementRun.noteReplacementAttempt(logicalId);
                }
                if (order === 'delete-first') {
                  await engine.replacementRun.markBeforeOldDelete(logicalId);
                }
              },
              beforeOldDelete: async (copy) => {
                try {
                  await repoint.beforeOldDelete(copy);
                } catch (error) {
                  oldDeleteWithheld = true;
                  throw error;
                }
                engine.replacementRun.noteOldDeleteSent(logicalId);
              },
              onOldDelete: (event) => engine.replacementRun.noteProviderOldDelete(logicalId, event),
              ...(retainOld && { retainOldOnReplace: true }),
              recordedAttributes: currentResource.attributes,
              recordedCreateOnlyDrops: currentResource.acceptedCreateOnlyDrops,
              ...(inlinePolicyClaimed && { inlinePolicyClaimed }),
              ...(typedPayloadLeaves !== undefined && {
                typedPayloadLeaves,
                previousTypedPayloadLeaves: recordedTypedPayloadLeavesOf(currentResource),
              }),
              ...(currentResource.customResourceStackId !== undefined && {
                recordedCustomResourceStackId: currentResource.customResourceStackId,
              }),
              ...removal.context,
              changedProperties: changedForProvider,
              ...noEchoUpdateContext(
                engine,
                logicalId,
                noEchoOnlyForProvider,
                changedForProvider,
                changedAsWritten
              ),
              ...(changedAsWritten !== undefined && { changedAsWritten }),
              ...sinks,
              ...(accepted.noteRequest && { noteRequest: accepted.noteRequest }),
              ...(unsettled.size > 0 && { unsettledProperties: unsettled, ...readdContext }),
              ...recordObservedContext(
                unsettled,
                currentResource,
                resent?.keys,
                sentByFailedUpdates.length ? sentByFailedUpdates : resent?.attempts
              ),
              ...(resourceType === 'AWS::FSx::FileSystem' && {
                noteFsxRouteAdoption: () => {
                  engine.replacementRun.fsxRouteAdoptions.add(logicalId);
                },
              }),
              recordSecretProperties: secretPropertiesOf(currentResource.properties),
              ...removedReferentsContext(engine.stackRecordsView, currentResource),
              ...(unsettledItems.size > 0 && { unsettledItems }),
              ...(sentByFailedUpdates.length > 0 && { sentByFailedUpdates }),
              ...(unchangedWriteOnlySecrets !== undefined && {
                unchangedWriteOnlySecretProperties: unchangedWriteOnlySecrets,
              }),
              ...updatePolicy,
              ...rollingSignalsFor(engine, logicalId),
            }
          );
        return repoint.settling(
          withCurrentResourceSecrets(updateSecrets, () =>
            withAcceptedWrites(accepted.note, () =>
              collectingTagSends(tagSends, () => undoSent(undo, send))
            )
          )
        );
      },
      logicalId,
      undefined,
      undefined,
      updateProvider,
      undefined,
      undefined,
      resourceType
    );
    engine.replacementRun.settleProviderOldDelete(logicalId, result);
    if (result.sentNothing === true) engine.replacementRun.updatesThatSentNothing.add(logicalId);
    engine.unsettledMarks.delete(logicalId);
    engine.replacementRun.noteUpdateReturned(logicalId, result);
    attemptMarks = engine.unsettledItemMarks.get(logicalId);
    engine.unsettledItemMarks.delete(logicalId);
    // Only the provider's own partial replacement goes here; the deliberate Retain survivor is
    // recorded in retainedOldOnReplacement.
    if (result.wasReplaced === true && result.outcome === 'partial') {
      engine.replacementRun.replacedOldMaySurvive.set(
        logicalId,
        result.oldResourceSurvivor === 'kept' || oldDeleteWithheld ? 'kept' : 'unconfirmed'
      );
    }
    if (retainOld && replacedOrder === 'create-first') {
      await keepRetainedInUpdateOld(engine, logicalId, currentResource, result);
    }
    result = withoutInjectedRemovals(result, removal.injected);
    const unhandledByCause = splitUnhandledRemovals(
      removal.unhandled,
      previousForUpdate,
      unsettled
    );
    if (unhandledByCause.removedFromTemplate.length > 0) {
      engine.logger.warn(
        removalWarning(logicalId, resourceType, unhandledByCause.removedFromTemplate)
      );
    }
    if (unhandledByCause.addedByFailedUpdate.length > 0) {
      engine.logger.warn(
        addedByFailedUpdateWarning(logicalId, resourceType, unhandledByCause.addedByFailedUpdate)
      );
    }
  } catch (updateError) {
    // Classify update-unsupported structurally, never by AWS message text; pass logicalId so a
    // nested child's error cannot replace the whole child stack.
    const ccUnsupported = isUpdateUnsupportedError(updateError, logicalId);
    const typedUnsupported = updateError instanceof ResourceUpdateNotSupportedError;
    const replaceOptIn = typedUnsupported && engine.options.replace === true;
    const sentNothing = attempts === 1 && (ccUnsupported || typedUnsupported);
    if (sentNothing && updateError instanceof Error) markRefusedBeforeApplying(updateError);
    // Do not replace in the deploy that rewrote the record's id form: rollback would read a
    // same-name replacement as renamed and go create-first.
    if (
      (ccUnsupported || replaceOptIn) &&
      currentResource.physicalId !== recordedResource.physicalId
    ) {
      throw markNonRetryable(
        new CdkdError(
          movesToCcApi
            ? safeMsg`${logicalId} (${resourceType}) needs a replacement for this change, which cdkd ` +
                `does not run on the deploy that moves it from its SDK provider to Cloud Control. ` +
                safeMsg`Re-run with --prefer-sdk-route ${(updateDecision.ccRouteReason?.properties ?? ['<Property>']).map((p) => `${resourceType}:${p}`).join(',')} to keep it on the SDK provider, or replace it with --recreate-via-cc-api ${logicalId}.`
            : safeMsg`${logicalId} (${resourceType}) needs a replacement for this change, which cdkd ` +
                `does not run on the deploy that moves it from Cloud Control to its SDK provider. ` +
                safeMsg`Re-run with --pin-cc-api ${logicalId} to replace it through Cloud Control.`,
          'SDK_MIGRATION_REPLACEMENT_REFUSED',
          updateError instanceof Error ? updateError : undefined
        )
      );
    }
    if (ccUnsupported || replaceOptIn) {
      if (sentNothing) engine.replacementRun.noteReplacementAttempt(logicalId);
      const exportClearance = await clearForReplacement(sentNothing);
      const fallbackStackInstanceId = getCurrentStackInstanceId();
      const fallbackGeneration =
        fallbackStackInstanceId === undefined
          ? undefined
          : nextNameGeneration(currentResource, logicalId, fallbackStackInstanceId);
      if (fallbackGeneration !== undefined) {
        engine.replacementRun.attemptedNameGeneration.set(logicalId, fallbackGeneration);
      }
      takeCurrentVersions(resolvedProps);
      const replaceFallback = () =>
        replaceFallbackFor(engine, {
          exportClearance,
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
        });
      const fallbackOutcome = await (fallbackGeneration === undefined
        ? replaceFallback()
        : withNameGeneration({ logicalId, generation: fallbackGeneration }, replaceFallback));
      warnUnwaitedCreationPolicy(engine, logicalId, template);
      // Clear marks only after the replacement create succeeds; a failed fallback keeps the old
      // resource and its mark.
      engine.unsettledMarks.delete(logicalId);
      engine.unsettledItemMarks.delete(logicalId);
      result = fallbackOutcome.result;
      resultProvisionedBy = fallbackOutcome.provisionedBy;
      captureProvider = fallbackOutcome.captureProvider;
      replacedAtGeneration = fallbackGeneration;
    } else {
      const ccRouteRemedy =
        currentResource.provisionedBy !== 'cc-api' && updateDecision.ccRouteReason !== undefined
          ? ccAutoRouteUpdateFailureRemedy(
              logicalId,
              resourceType,
              updateDecision.ccRouteReason.properties,
              engine.options.parentStackInfo !== undefined,
              currentResource.physicalId !== recordedResource.physicalId
            )
          : '';
      const notUpdatable = isNotUpdatableError(updateError, logicalId)
        ? notUpdatableRemedy({
            logicalId,
            resourceType,
            stackName,
            changedProperties,
            touchedKeys: refusedKeysOr(updateError, engine.unsettledMarks.get(logicalId)),
            providerChanged: changedForProvider,
            createOnlyPaths: await cachedCreateOnlyPropertyPaths(resourceType)?.catch(
              () => undefined
            ),
            record: currentResource,
            desiredProperties: resolvedProps,
            updatePolicy: template?.Resources[logicalId]?.UpdatePolicy,
            updateReplacePolicy,
            nestedChild: engine.options.parentStackInfo !== undefined,
          })
        : '';
      const remedy = ccRouteRemedy + notUpdatable;
      await dropMarksOfMissingResource(engine, logicalId, currentResource);
      throw withUpdateFailureRemedy(engine, updateError, logicalId, remedy, updateSecrets);
    }
  }

  const {
    kept: stillUnsettled,
    heldItems,
    ...reported
  } = result.wasReplaced
    ? { kept: [], heldItems: new Map<string, ReadonlySet<string>>() }
    : await unsettledAfterUpdateWithItems({
        ...unsettledIdentity,
        names: namesToConfirm(unsettled, result),
        desired: updateProps,
        attemptedItems: unsettledItems,
        baseline: deployedBaseline(currentResource, updateProps, shownBefore ?? previousSettled),
        fsxRouteScope: result.fsxRouteScope,
        heldNames: result.heldNames,
        keptMembers: result.keptMembers,
        sent: sentByFailedUpdates,
      });
  if (stillUnsettled.length > 0) {
    engine.logger.warn(
      safeMsg`${logicalId} (${resourceType}): the update succeeded, but AWS does not yet show the template's ${stillUnsettled.join(', ')}; cdkd keeps ${stillUnsettled.length === 1 ? 'it' : 'them'} unsettled and converges again on the next deploy.`
    );
  }
  const recordedUnsettled = withLeftUnsettled(stillUnsettled, result);

  engine.replacementRun.noteInPlaceUpdate(logicalId, result);
  if (
    result.wasReplaced !== true &&
    (hasPassProvenance(updateSecrets) || referenceProvenanceOf(currentResource) !== undefined)
  ) {
    const cached = cachedCreateOnlyPropertyPaths(resourceType);
    engine.replacementRun.inPlaceCreateOnlyPaths.set(
      logicalId,
      cached === undefined ? 'all' : await cached.catch(() => 'all' as const)
    );
  }
  if (result.wasReplaced) {
    noteSecretNamedRecord(engine.secretsRun, logicalId, {
      resourceType,
      physicalId: result.physicalId,
      properties: resolvedProps,
    });
    engine.logger.info(
      safeMsg`Resource ${logicalId} was replaced: ${displayPhysicalId(currentResource.resourceType, currentResource.physicalId)} -> ${displayPhysicalId(resourceType, result.physicalId)}`
    );
    markReplacedFromInPlaceRow(engine.replacementRun, {
      logicalId,
      resourceType,
      newPhysicalId: result.physicalId,
      oldRecord: currentResource,
      resolvedProperties: resolvedProps,
      newLayer: resultProvisionedBy,
    });
    if (
      result.oldPhysicalIdLeftForCleanup === true &&
      result.physicalId !== currentResource.physicalId
    ) {
      engine.replacementRun.oldIdLeftForCleanup.add(logicalId);
      await deleteOldIdAfterDeploy(engine.replacementRun, engine.replacementDeps(), {
        logicalId,
        oldResource: currentResource,
        deleteProvider: updateProvider,
        deleteProvisionedBy: updateDecision.provisionedBy,
        updateReplacePolicy,
        secrets: updateSecrets,
        noEchoDeleteValues: () =>
          noEchoDeleteValuesFromResolved({
            record: currentResource,
            templateResource: template?.Resources?.[logicalId],
            resolvedProperties: resolvedProps,
            noEchoParameters:
              noEchoPositionSources(engine.noEchoRun, stateResources, template)?.parameters ??
              new Set(),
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
          }),
      });
    }
  }

  // Only an evidenced replacement (wasReplaced AND a new id) clears this refusal; no in-place
  // update may, as the placeholder can still pair with AWS.
  const dischargedByReplacement =
    result.wasReplaced === true && result.physicalId !== currentResource.physicalId;
  const keepsParameterRefusal =
    !dischargedByReplacement && hasUnverifiableParameterRefusal(currentResource);

  const carriedAttributes = attributesAfterUpdate(
    resourceType,
    currentResource.attributes,
    result,
    (key) => engine.logger.warn(differingIdentityWarning(logicalId, resourceType, key))
  );

  // Register needles against carriedAttributes (what is persisted), not result.attributes.
  registerNoEchoAttributes(
    engine.secretsRun,
    engine.maskingDeps(),
    logicalId,
    {
      ...(carriedAttributes && { attributes: carriedAttributes }),
      ...(result.noEchoAttributes === true && { noEchoAttributes: true }),
      ...(result.noEchoAttributeNames && {
        noEchoAttributeNames: result.noEchoAttributeNames,
      }),
    },
    updateSecrets,
    resolvedProps,
    stackName
  );

  const recordedProperties = propertiesToRecord(
    resolvedProps,
    result,
    resourceType,
    resultProvisionedBy
  );
  if (result.wasReplaced) engine.noEchoRun.noEchoExactEchoes.delete(logicalId);
  if (!result.wasReplaced) engine.secretsRun.priorRecords.set(logicalId, currentResource);
  stateResources[logicalId] = {
    physicalId: result.physicalId,
    ...(replacedAtGeneration === undefined
      ? nameGenerationCarriedFrom(currentResource)
      : nameGenerationField(replacedAtGeneration)),
    resourceType,
    properties: recordedProperties,
    ...(resourceType === 'AWS::FSx::FileSystem' &&
      resultProvisionedBy === 'sdk' &&
      (result.wasReplaced
        ? newFsxRoutes(recordedProperties)
        : result.retainedFsxRouteTableIds && {
            retainedFsxRouteTableIds: result.retainedFsxRouteTableIds,
          })),
    ...acceptedCreateOnlyDropsField(
      recordedProperties,
      resourceType,
      resultProvisionedBy,
      dischargedByReplacement ? 'new-resource' : 'in-place',
      currentResource
    ),
    ...(carriedAttributes && { attributes: carriedAttributes }),
    ...(!result.wasReplaced &&
      versionsAfterUpdate(
        { physicalId: result.physicalId, resourceType, attributes: carriedAttributes ?? {} },
        currentResource,
        resolvedProps
      )),
    ...secretNamedAttributesField(
      result,
      result.attributes === undefined && !result.wasReplaced ? currentResource : undefined
    ),
    ...(!result.wasReplaced &&
      currentResource.noEchoAttributeNames !== undefined && {
        noEchoAttributeNames: currentResource.noEchoAttributeNames,
      }),
    ...(!result.wasReplaced &&
      currentResource.acceptedRemovedKeys !== undefined && {
        acceptedRemovedKeys: currentResource.acceptedRemovedKeys,
      }),
    ...(!result.wasReplaced &&
      currentResource.noEchoExactEchoLeaves !== undefined && {
        noEchoExactEchoLeaves: currentResource.noEchoExactEchoLeaves,
      }),
    ...carriedNoEchoMacs(engine, logicalId, currentResource, result.wasReplaced),
    ...(dependencies && dependencies.length > 0 && { dependencies }),
    ...extractTemplateAttributes(template, logicalId),
    provisionedBy: resultProvisionedBy,
    ...(typedPayloadLeaves !== undefined && { typedPayloadLeaves }),
    ...baselinePendingField(engine.options, captureProvider, keepsParameterRefusal),
    ...customResourceStackIdField(currentResource.customResourceStackId),
    ...(recordedUnsettled.length > 0 && {
      unsettledProperties: recordedUnsettled,
      ...stillUnsettledFields(
        // A success left unsettled still replaces the earlier pre-write read.
        withLatestHeldBefore(withoutReportedItems(currentResource, result), attemptMarks),
        recordedUnsettled,
        new Map<string, Iterable<string>>([
          ...joinedItems(heldItems, ownMarksLeft(attemptMarks, result)),
          ...leftUnsettledItemsOf(result),
        ])
      ),
      ...unsettledReplacedField(recordedUnsettled, result, resolvedProps, recordedProperties),
    }),
    ...(keepsParameterRefusal && {
      observedBaselineRefused: true as const,
      observedBaselineRefusalReason: 'unverifiable-parameter' as const,
    }),
  };
  engine.replacementRun.noteUpdateRecorded(logicalId, result);
  followPortMove(stateResources, logicalId, currentResource);
  engine.stackRecordsView?.ccCreateKeys?.record(logicalId, stateResources[logicalId]);
  clearCreatedReport();
  // The claim stays 'update' even after a replacement: a principal claims only on its own Policies
  // change. The last argument records the replacement's create.
  if (updatePartialReason(result) === undefined) {
    engine.recordInlinePolicyWrite(logicalId, 'update', result.wasReplaced ? 'create' : 'update');
  } else if (result.wasReplaced) engine.noteFreshPrincipalCreate(logicalId);

  if (keepsParameterRefusal) {
    // Do not even read back when refused: a value never read cannot reach state, journal or logs.
    engine.logger.debug(
      safeMsg`observedProperties capture SKIPPED for updated ${logicalId} (${resourceType}): 'cdkd import' refused its baseline because a template parameter was not provably deployed at its 'Default', and this deploy bound the same 'Default' — an in-place update cannot show that AWS no longer holds the deployed value. The refusal stands until the resource is replaced or re-imported against a CloudFormation stack that proves the parameter.`
    );
  }
  const updateCaptureSiblings = keepsParameterRefusal
    ? undefined
    : await buildObservedCaptureSiblings(
        {
          options: engine.options,
          buildResolverContext: (...args) =>
            buildResolverContext(engine.resolverContextDeps(), ...args),
          resolver: engine.resolver,
        },
        resourceType,
        logicalId,
        result.physicalId,
        template,
        stateResources,
        stackName,
        parameterValues,
        conditions
      );
  if (!keepsParameterRefusal) {
    engine.observedCapture.kickOffObservedCapture(
      captureProvider,
      logicalId,
      result.physicalId,
      resourceType,
      resolvedProps,
      {
        ...updateCaptureSiblings,
        afterOwnWrite: true,
        ...updateCaptureContext(currentResource, {
          physicalId: result.physicalId,
          provisionedBy: resultProvisionedBy,
        }),
      },
      updateSecrets,
      undefined,
      ownWriteSentOf({ ...result, ...reported }, currentResource, tagSends)
    );
  }

  const updatePartial = updatePartialReason(result);
  if (counts) {
    if (updatePartial !== undefined) counts.updatePartial++;
    else counts.updated++;
  }
  if (progress) progress.current++;
  const updatePrefix = progress ? `[${progress.current}/${progress.total}] ` : '  ';
  renderer.removeTask(logicalId);
  const replacedSkip = engine.replacementRun.replacedDeleteSkips.get(logicalId);
  const rowVerb = result.wasReplaced === true ? 'replaced' : undefined;
  const shownPartial =
    updatePartial !== undefined && replacedSkip !== undefined
      ? `${updatePartial}; ${replacedSkip}`
      : (updatePartial ?? replacedSkip);
  if (shownPartial !== undefined) {
    engine.logger.warn(
      safeMsg`${updatePrefix}${formatResourceLine('updated', logicalId, resourceType, rowVerb)} ` +
        safeMsg`${updatePartialMessage(shownPartial)}`
    );
    if (updatePartial !== undefined) return { updatePartial };
    return;
  }
  engine.logger.info(
    safeMsg`${updatePrefix}${formatResourceLine('updated', logicalId, resourceType, rowVerb)}`
  );
}
