import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { clearCreatedReport } from '../../provisioning/created-resource-sink.js';
import { updatePartialMessage } from '../update-outcome.js';
import { noEchoDeleteValuesFromResolved } from '../noecho-delete-reresolution.js';
import { type DeployEngine } from '../deploy-engine.js';
import { registerNoEchoAttributes } from './masking.js';
import { ownWriteSentOf } from './own-write-omissions.js';
import type { ProvisionCounts, ResourceOutcomeSignal } from '../deploy-engine.js';
import { checkedReplacementNameChange, createFirstThenDeleteOld } from './replacement.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import { type ResourceChange, type ResourceState } from '../../types/state.js';
import {
  acceptedCreateOnlyDropsField,
  extractTemplateAttributes,
  propertiesToRecord,
  secretNamedAttributesField,
} from './record-shape.js';
import { preparePropertiesForCcApi } from './routing.js';
import { establishNoEchoEchoFidelity, noEchoPositionSources } from './noecho.js';
import { bold, gray, yellow } from '../../utils/colors.js';
import { safeMsg } from '../../utils/display-safe.js';
import { equalIdNamesSameResource } from '../type-change-guard.js';
import type { LiveRenderer } from '../../utils/live-renderer.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import { noteRetainedResource } from '../../provisioning/providers/create-token-ledger.js';
import { maskedInputSources } from './resolver-context.js';
import type { ExportClearance } from './late-export-check.js';
import { refuseUnsafeReplacement } from './update-replace/preflight.js';
import { recreateDestroyThenCreate } from './update-replace/recreate.js';
import { TemplateParser } from '../../analyzer/template-parser.js';
import { prefixRenameReason } from '../../analyzer/diff-calculator/prefix-rename.js';
import { replaceCreateFirst } from './update-replace/create-first.js';
import { markReplacedFromInPlaceRow } from './update-in-place/replaced-readers-mark.js';
import {
  customResourcePayloadLeaves,
  customResourcePayloadLeavesField,
} from './custom-resource-payload-leaves.js';
import { customResourceStackIdFor } from './custom-resource-stack-id.js';
import { customResourceStackIdField } from '../../provisioning/custom-resource-stack-id.js';
import { baselinePendingField } from '../observed-capture-missed.js';

export async function updateByReplacement(
  engine: DeployEngine,
  {
    change,
    counts,
    currentProps,
    currentResource,
    dependencies,
    logicalId,
    oldResourceType,
    progress,
    propertyDrivenReplacement,
    recreateFlagged,
    recreateViaCcApi,
    recreateViaSdkProvider,
    renderer,
    resolvedProps,
    resourceType,
    stackName,
    stateResources,
    template,
    typeChanged,
    updateReplacePolicy,
    updateSecrets,
    lostWithParent,
    nameGenerationFields,
    policyReplacement,
  }: {
    change: ResourceChange;
    counts: ProvisionCounts | undefined;
    currentProps: Record<string, unknown>;
    currentResource: ResourceState;
    dependencies: string[] | undefined;
    logicalId: string;
    oldResourceType: string;
    progress: { current: number; total: number } | undefined;
    propertyDrivenReplacement: boolean | undefined;
    recreateFlagged: boolean;
    recreateViaCcApi: boolean;
    recreateViaSdkProvider: boolean;
    renderer: LiveRenderer;
    resolvedProps: Record<string, unknown>;
    resourceType: string;
    stackName: string;
    stateResources: Record<string, ResourceState>;
    template: CloudFormationTemplate | undefined;
    typeChanged: boolean;
    updateReplacePolicy: 'Delete' | 'Retain' | 'Snapshot' | undefined;
    updateSecrets: RecordedSecretValues;
    lostWithParent?: string | undefined;
    nameGenerationFields: Pick<ResourceState, 'nameGeneration' | 'nameGenerationHigh'>;
    policyReplacement?: boolean;
    /** Type-only: a caller cannot replace without checking the exports first. */
    exportClearance: ExportClearance;
  }
): Promise<ResourceOutcomeSignal | void> {
  engine.replacementRun.noteReplacementAttempt(logicalId);
  const noEchoValuesOf = (
    record: ResourceState
  ): ReturnType<typeof noEchoDeleteValuesFromResolved> =>
    noEchoDeleteValuesFromResolved({
      record,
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
  const noEchoDeleteValues = await noEchoValuesOf(currentResource);
  refuseUnsafeReplacement(engine, {
    change,
    currentProps,
    currentResource,
    logicalId,
    oldResourceType,
    propertyDrivenReplacement,
    recreateFlagged,
    recreateViaCcApi,
    resourceType,
    typeChanged,
    updateReplacePolicy,
  });

  let replacementReason: string;
  if (recreateViaCcApi) {
    replacementReason = '--recreate-via-cc-api flag (mid-life SDK→CC migration)';
  } else if (recreateViaSdkProvider) {
    replacementReason = '--recreate-via-sdk-provider flag (mid-life CC→SDK migration)';
  } else if (policyReplacement === true) {
    replacementReason = 'UpdatePolicy AutoScalingReplacingUpdate (WillReplace: true)';
  } else if (change.prefixRename !== undefined) {
    replacementReason = prefixRenameReason(change.prefixRename);
  } else {
    const immutablePaths = (change.propertyChanges ?? [])
      .filter((pc) => pc.requiresReplacement)
      .map((pc) => pc.path);
    if (immutablePaths.length > 0) {
      replacementReason = `immutable properties changed: ${immutablePaths.join(', ')}`;
    } else if (lostWithParent !== undefined) {
      replacementReason = `stored in ${lostWithParent}, which was re-created under the same id`;
    } else if (typeChanged) {
      replacementReason = 'resource type changed';
    } else {
      replacementReason = 'replacement required';
    }
  }
  engine.logger.info(
    safeMsg`Replacing ${logicalId} (${typeChanged ? `${oldResourceType} -> ${resourceType}` : resourceType}) - ${replacementReason}`
  );

  const recreateDirectionHint: 'sdk' | 'cc-api' | undefined = recreateViaCcApi
    ? 'cc-api'
    : recreateViaSdkProvider
      ? 'sdk'
      : undefined;
  const replaceDecision = engine.providerRegistry.getProviderFor({
    resourceType,
    properties: resolvedProps,
    ...(recreateDirectionHint && { provisionedBy: recreateDirectionHint }),
    // previousProperties: an unrecognized key already deployed unchanged keeps its route instead
    // of failing the replacement.
    previousProperties: currentResource.properties,
    // forceCcApi: without it the sticky-escape diverts an 'sdk-coverage' exempt type back to the
    // SDK provider, ignoring --recreate-via-cc-api.
    ...(recreateViaCcApi && { forceCcApi: true }),
  });
  const replaceProvider = replaceDecision.provider;
  const replaceProps =
    replaceDecision.provisionedBy === 'cc-api'
      ? preparePropertiesForCcApi(engine.providerRegistry, resourceType, resolvedProps, logicalId)
      : resolvedProps;
  const typedPayloadLeaves = customResourcePayloadLeaves(
    resourceType,
    template?.Resources?.[logicalId]?.Properties,
    resolvedProps,
    template,
    engine.noEchoRun.noEchoConditions,
    stateResources
  );
  const customResourceStackId = await customResourceStackIdFor(engine, resourceType, stackName);
  engine.replacementRun.noteCustomRequest(
    logicalId,
    { typedPayloadLeaves, customResourceStackId },
    resolvedProps['ServiceToken'],
    noEchoValuesOf
  );

  // Old resource's type and layer both come from state: a Type change must not dispatch its delete
  // to the new type's provider.
  const oldDeleteRoute = engine.providerRegistry.getProviderFor({
    resourceType: oldResourceType,
    provisionedBy: currentResource.provisionedBy,
  });
  const oldDeleteProvider = oldDeleteRoute.provider;

  // An equal physical id across a Type change is a different resource, except in the
  // custom-resource family.
  const equalIdIsSameResource = equalIdNamesSameResource({
    oldType: oldResourceType,
    newType: resourceType,
    createLayer: replaceDecision.provisionedBy,
    oldLayer: currentResource.provisionedBy,
    oldProperties: currentResource.properties,
    newProperties: resolvedProps,
    physicalId: currentResource.physicalId,
  });

  const nameChange = await checkedReplacementNameChange(engine.replacementDeps(), {
    logicalId,
    resourceType,
    oldResourceType,
    stackName,
    currentResource,
    desiredProperties: resolvedProps,
    createProvider: replaceProvider,
    createdVia: replaceDecision.provisionedBy,
    createProps: replaceProps,
    secrets: updateSecrets,
    recreate: recreateFlagged,
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- shape varies by ResourceProvider impl
  let createResult: any;
  if (recreateFlagged && nameChange !== undefined) {
    const retainOld = updateReplacePolicy === 'Retain';
    const recreateFlagName = recreateViaCcApi
      ? '--recreate-via-cc-api'
      : '--recreate-via-sdk-provider';
    if (retainOld) {
      engine.replacementRun.retainedOldOnReplacement.add(logicalId);
      await noteRetainedResource(oldResourceType, logicalId, currentResource.physicalId);
      engine.logger.warn(
        safeMsg`  ⚠ ${logicalId} has UpdateReplacePolicy: Retain — ${recreateFlagName} leaves the old physical resource (${displayPhysicalId(currentResource.resourceType, currentResource.physicalId)}) in place, no longer tracked by cdkd.`
      );
    }
    createResult = await createFirstThenDeleteOld(engine.replacementRun, engine.replacementDeps(), {
      retainOld,
      stackName,
      createdVia: replaceDecision.provisionedBy,
      resolvedProps,
      logicalId,
      resourceType,
      oldResourceType,
      currentResource,
      createProvider: replaceProvider,
      createProps: replaceProps,
      deleteProvider: oldDeleteProvider,
      deleteProvisionedBy: oldDeleteRoute.provisionedBy,
      deleteProperties: currentResource.properties,
      secrets: updateSecrets,
      typedPayloadLeaves,
      customResourceStackId,
      change: nameChange,
      equalIdIsSameResource,
      snapshotPolicy: updateReplacePolicy,
      deletePolicy: updateReplacePolicy,
      trigger: recreateFlagName,
      noEchoDeleteValues,
    });
  } else if (recreateFlagged) {
    createResult = await recreateDestroyThenCreate(engine, {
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
      sameStackDependents: Object.entries(stateResources)
        .filter(([id, record]) => {
          if (id === logicalId) return false;
          if (!Array.isArray(record?.dependencies) || !record.dependencies.includes(logicalId)) {
            return false;
          }
          const declared = template?.Resources?.[id];
          return (
            declared !== undefined &&
            new TemplateParser().extractDependencies(declared).has(logicalId)
          );
        })
        .map(([id]) => id)
        .sort(),
    });
  } else {
    createResult = await replaceCreateFirst(engine, {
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
      lostWithParent,
      typedPayloadLeaves,
      customResourceStackId,
      nameChange,
      awaitInService: policyReplacement === true,
    });
  }

  registerNoEchoAttributes(
    engine.secretsRun,
    engine.maskingDeps(),
    logicalId,
    createResult,
    updateSecrets,
    resolvedProps,
    stackName
  );

  if (equalIdIsSameResource && createResult.physicalId === currentResource.physicalId) {
    engine.replacementRun.recreatedUnderSameId.add(logicalId);
  }
  // The plan promoted no reader of a child it never planned to replace; a NoEcho-fed
  // replacement is raised only at deploy time, so its readers were not promoted either.
  if (
    lostWithParent !== undefined &&
    !(change.propertyChanges ?? []).some(
      (pc) => pc.requiresReplacement && pc.noEchoPromoted !== true
    )
  ) {
    markReplacedFromInPlaceRow(engine.replacementRun, {
      logicalId,
      resourceType,
      newPhysicalId: createResult.physicalId,
      oldRecord: currentResource,
      resolvedProperties: resolvedProps,
      newLayer: replaceDecision.provisionedBy,
    });
  }

  const recordedReplacementProperties = propertiesToRecord(
    resolvedProps,
    createResult,
    resourceType,
    replaceDecision.provisionedBy
  );
  stateResources[logicalId] = {
    physicalId: createResult.physicalId,
    ...nameGenerationFields,
    resourceType,
    properties: recordedReplacementProperties,
    ...acceptedCreateOnlyDropsField(
      recordedReplacementProperties,
      resourceType,
      replaceDecision.provisionedBy,
      'new-resource'
    ),
    ...(createResult.attributes && { attributes: createResult.attributes }),
    ...secretNamedAttributesField(createResult),
    ...(dependencies && dependencies.length > 0 && { dependencies }),
    ...extractTemplateAttributes(template, logicalId),
    provisionedBy: replaceDecision.provisionedBy,
    ...baselinePendingField(engine.options, replaceProvider),
    ...customResourcePayloadLeavesField(typedPayloadLeaves),
    ...customResourceStackIdField(customResourceStackId),
  };
  engine.stackRecordsView?.ccCreateKeys?.record(logicalId, stateResources[logicalId]);
  // State now holds the resource, so no later failure may journal it as an orphan.
  clearCreatedReport();
  engine.recordInlinePolicyWrite(logicalId, 'create');
  await establishNoEchoEchoFidelity(
    engine.noEchoRun,
    engine.noEchoDeps(),
    logicalId,
    stateResources[logicalId]!,
    resolvedProps,
    stateResources,
    updateSecrets
  );

  engine.secretsRun.createdIds.add(logicalId);
  engine.observedCapture.kickOffObservedCapture(
    replaceProvider,
    logicalId,
    createResult.physicalId,
    resourceType,
    resolvedProps,
    { afterOwnWrite: true },
    updateSecrets,
    undefined,
    ownWriteSentOf(createResult)
  );

  if (counts) counts.updated++;
  if (progress) progress.current++;
  const replacePrefix = progress ? `[${progress.current}/${progress.total}] ` : '  ';
  renderer.removeTask(logicalId);
  const replacedSkip = engine.replacementRun.replacedDeleteSkips.get(logicalId);
  const replacedLine = safeMsg`${replacePrefix}${yellow('↻')} ${bold(logicalId)} ${gray(`(${resourceType})`)} ${yellow('replaced')}`;
  if (replacedSkip !== undefined) {
    engine.logger.warn(safeMsg`${replacedLine} ${updatePartialMessage(replacedSkip)}`);
    return;
  }
  engine.logger.info(replacedLine);
}
