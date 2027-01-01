import { numberParameterText } from '../../scalar-coerce.js';
import {
  customResourcesHeldSecrets,
  refuseSecretsHeldForCustomResources,
} from '../../unsent-reference-heal.js';
import {
  mentionsDynamicReference,
  mentionsMask,
  valueMentionsDynamicReference,
} from '../../secret-redaction/recorded-secrecy.js';
import { acceptedCreateOnlyDropsOf } from '../../../types/state.js';
import { diffLogMasker } from '../masking.js';
import {
  findCreateOnlyCredentialReads,
  findMaskedCrossStackReads,
  recordUnsentCredentialUpdates,
  renderCreateOnlyCredentialReads,
  renderCredentialIdentityReads,
  renderMaskedCrossStackReads,
} from '../../create-only-credential-reads.js';
import { isSingleDynamicReferenceToken } from '../../secret-redaction.js';
import { pasteableCommand, proseQuoted } from '../../../utils/pasteable-command.js';
import {
  findUpdatePolicyReplacementRefusals,
  replacementCreateRoutesToCloudControl,
  replacementCreatesWithSdk,
} from '../update-policy.js';
import { numberSpellingExportHint } from '../../number-spelling-refusal.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { promoteRecreateTargets, recreateTargetIdsFor } from '../../recreate-target-promotion.js';
import { refuseStatefulReplacedReaders } from '../../recreate-target-readers.js';
import {
  planReplaceResourceTargets,
  refuseStatefulReplaceResourceTargets,
  renderUnreplacedTarget,
  replaceResourceIdsFor,
} from '../../replace-resource-targets.js';
import { markNonRetryable } from '../../retryable-errors.js';
import {
  legacyIpv6EgressGroups,
  legacyIpv6EgressWarning,
  legacySeparateEgressGroups,
  legacySeparateEgressWarning,
} from '../../sg-ipv6-egress-advisory.js';
import {
  CC_TOP_LEVEL_REMOVAL_REFUSED,
  findCcTopLevelRemovalRefusals,
  renderCcTopLevelRemovalRefusal,
} from '../../../provisioning/cc-top-level-removals.js';
import {
  CC_WRITE_ONLY_REMOVAL_REFUSED,
  findCcWriteOnlyRemovalRefusals,
  renderCcWriteOnlyRemovalRefusal,
} from '../../../provisioning/cc-write-only-removals.js';
import { withoutLiveHeldRemovals } from '../../../provisioning/cc-live-held-removals.js';
import { ccReadbackOmittedRemovalWarning } from '../../../provisioning/cc-readback-omitted-removals.js';
import {
  CC_UPDATE_REFUSED_MEMBER,
  ccUpdateResentMemberWarning,
  findCcUpdateRefusedMembers,
  renderCcUpdateRefusedMembers,
} from '../../../provisioning/cc-update-refused-members.js';
import { isPinnedToCcApi, peekRoutingForLabel } from '../routing.js';
import { statefulFallbackRefusal } from '../update-in-place/stateful-fallback-refusal.js';
import { recordedProtectionEvidence } from '../../../provisioning/recorded-protection.js';
import { isStatefulRecreateTargetForReplace } from '../../../provisioning/stateful-types.js';
import {
  isCertainReplacement,
  isPlainTemplateDiffRow,
} from '../../../analyzer/replacement-certainty.js';
import {
  hasUnmeasuredMove,
  withoutUnmeasuredMoves,
} from '../../../analyzer/diff-calculator/unmeasured-moves.js';
import { refuseStatefulPropertyReplacement } from '../update-replace/preflight.js';
import {
  findRefusedInPlaceUpdates,
  IN_PLACE_UPDATE_REFUSED,
} from '../../refused-in-place-updates.js';
import {
  isNameDerivedPropagatedReplacement,
  type ReplacementCreatesWithSdk,
} from '../../propagated-name-replacement.js';
import {
  findNestedStackTypeChanges,
  renderNestedStackTypeChangeRefusal,
} from '../../type-change-guard.js';
import {
  findServiceTokenRefusals,
  renderServiceTokenRefusal,
  SERVICE_TOKEN_CHANGE_REFUSED,
} from '../../custom-resource-service-token.js';
import {
  findAffectedExports,
  findChangedDeferredExports,
  inRunConsumerKey,
  type AffectedExport,
  type LateExportWatch,
  type UnmovedExport,
} from '../../export-change-guard.js';
import { mayReplace, nestedOutputPlans, stayingOutputs } from '../nested-output-plan.js';
import { scanActiveConsumers } from '../../../state/active-import-consumers.js';
import { ExportInUseError } from '../../../utils/error-handler.js';
import type { InUseExportChange } from '../../../utils/error-handler.js';
import type { DeployEngine } from '../../deploy-engine.js';
import { healsReadByExports, type SlashedSsmNameHeal } from '../../ssm-slashed-name-heal.js';
import type { StackState, ResourceChange, ResourceState } from '../../../types/state.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { LegacyMaskedReads } from '../../legacy-row-output-mask.js';
import type { ResolverContext } from '../../intrinsic-resolver/context.js';

export async function refuseUnsafePlan(
  engine: DeployEngine,
  {
    stackName,
    ssmNameHeals = [],
    legacyMaskedReads,
    currentState,
    effectiveTemplate,
    parameterValues,
    conditions,
    changes,
    diffResolverContext,
  }: {
    stackName: string;
    ssmNameHeals?: readonly SlashedSsmNameHeal[];
    legacyMaskedReads?: LegacyMaskedReads;
    currentState: StackState;
    effectiveTemplate: CloudFormationTemplate;
    parameterValues: Record<string, unknown>;
    conditions: Record<string, boolean>;
    changes: Map<string, ResourceChange>;
    diffResolverContext: ResolverContext;
  }
): Promise<{ deferredExports: AffectedExport[]; lateExports: LateExportWatch }> {
  for (const id of legacyIpv6EgressGroups(currentState)) {
    engine.logger.warn(legacyIpv6EgressWarning(id, stackName, currentState.resources[id]));
  }
  for (const id of legacySeparateEgressGroups(currentState)) {
    engine.logger.warn(legacySeparateEgressWarning(id, stackName, currentState.resources[id]));
  }
  // Must run first: later checks, the summary and `--require-approval` must see replace targets as
  // replacements.
  const replaceResourceIds = replaceResourceIdsFor(engine.options.replaceResources, stackName);
  if (replaceResourceIds !== undefined) {
    const { replaced, unreplaced } = planReplaceResourceTargets(changes, replaceResourceIds);
    for (const target of unreplaced) {
      engine.logger.warn(renderUnreplacedTarget(stackName, target));
    }
    refuseStatefulReplaceResourceTargets({
      targetIds: replaced,
      state: currentState,
      template: effectiveTemplate,
      forceStatefulRecreation: engine.options.forceStatefulRecreation === true,
      replace: engine.options.replace === true,
    });
    await refuseStatefulReplacedReaders({
      template: effectiveTemplate,
      state: currentState,
      targetIds: replaced,
      conditions,
      forceStatefulRecreation: engine.options.forceStatefulRecreation === true,
      targetFlag: '--replace-resource',
    });
  }
  const heldSecretInput = {
    changes,
    template: effectiveTemplate,
    conditions,
    heldNoEcho: engine.noEchoRun.heldReferences.secure,
    resolve: (value: unknown) => engine.resolver.resolve(value, diffResolverContext),
  };
  const recreateTargets = recreateTargetIdsFor(engine.options.recreateTargets, stackName);
  const routedBySdk = replacementCreatesWithSdk((input) =>
    engine.providerRegistry.getProviderFor({ ...input, quiet: true })
  );
  // `--recreate-via-*` routes its targets itself.
  const createsWithSdk: ReplacementCreatesWithSdk = (logicalId, change, record) =>
    recreateTargets?.has(logicalId) !== true && routedBySdk(logicalId, change, record);
  const findCredentialReads = () =>
    findCreateOnlyCredentialReads({
      changes,
      resources: currentState.resources,
      template: effectiveTemplate,
      stackName,
      createsWithSdk,
      recreateTargets,
      conditions,
      parameters: parameterValues,
      routesToSdk: (logicalId) => {
        const change = changes.get(logicalId);
        return (
          change !== undefined &&
          peekRoutingForLabel(
            engine.providerRegistry,
            engine.options,
            change,
            currentState.resources[logicalId],
            stackName,
            logicalId
          ) === 'sdk'
        );
      },
    });
  const findCrossStackReads = () =>
    findMaskedCrossStackReads({
      changes,
      template: effectiveTemplate,
      conditions,
      recreateTargets,
      recordedTypeOf: (logicalId) => currentState.resources[logicalId]?.resourceType,
      resolve: (node, reads, servesHeld) =>
        engine.resolver.resolve(node, {
          ...diffResolverContext,
          redactedAttributeReads: reads,
          ...(servesHeld === true && { servesHeldOutputs: true as const }),
          recordedSecretValues: new Map(),
        }),
    });
  let credentialFindings = await findCredentialReads();
  let crossStackReads: Awaited<ReturnType<typeof findCrossStackReads>> | undefined;
  // A reader only an unmeasured attribute brings into the plan must not refuse the deploy.
  if ([...changes.values()].some(hasUnmeasuredMove)) {
    crossStackReads = await findCrossStackReads();
    const held = await customResourcesHeldSecrets(heldSecretInput);
    const left = leaveUnmeasuredReaders(engine, changes, [
      ...held.map(({ logicalId }) => logicalId),
      ...[
        ...credentialFindings.identity,
        ...credentialFindings.unavailable,
        ...crossStackReads,
      ].map(({ consumer }) => consumer),
    ]);
    if (left) {
      credentialFindings = await findCredentialReads();
      crossStackReads = undefined;
    }
  }
  await refuseSecretsHeldForCustomResources(heldSecretInput);
  recordUnsentCredentialUpdates(engine, stackName, credentialFindings.unsentUpdates);
  if (credentialFindings.identity.length > 0) {
    throw markNonRetryable(
      new CdkdError(
        renderCredentialIdentityReads(credentialFindings.identity),
        'CREATE_ONLY_CREDENTIAL_IDENTITY'
      )
    );
  }
  if (credentialFindings.unavailable.length > 0) {
    throw markNonRetryable(
      new CdkdError(
        renderCreateOnlyCredentialReads(credentialFindings.unavailable),
        'CREATE_ONLY_CREDENTIAL_UNAVAILABLE'
      )
    );
  }
  crossStackReads ??= await findCrossStackReads();
  // A dry run publishes no outputs, so another stack cannot rely on a freshly produced value.
  const undecided =
    engine.options.dryRun && engine.options.onOutputsPlanned === undefined
      ? crossStackReads.filter(
          (read) =>
            read.identity !== true && read.nestedRow === undefined && read.crossAccount !== true
        )
      : [];
  if (undecided.length > 0) {
    engine.logger.warn(
      [
        'The deploy refuses this unless the same run produces the value again:',
        renderMaskedCrossStackReads(undecided),
      ].join('\n')
    );
  }
  const refused = crossStackReads.filter((read) => !undecided.includes(read));
  if (refused.length > 0) {
    throw markNonRetryable(
      new CdkdError(renderMaskedCrossStackReads(refused), 'MASKED_CROSS_STACK_VALUE')
    );
  }
  // Must be here, not a CLI pre-flight: nested child engines never pass through `deploy.ts`.
  const nestedStackTypeChanges = findNestedStackTypeChanges({
    changes,
    stateResources: currentState.resources,
  });
  if (nestedStackTypeChanges.length > 0) {
    // Non-retryable: the message carries template-controlled text that substring-matching retry
    // classifiers read.
    throw markNonRetryable(
      new CdkdError(
        renderNestedStackTypeChangeRefusal(nestedStackTypeChanges, stackName),
        'TYPE_CHANGE_NESTED_STACK'
      )
    );
  }

  const policyReplacementRefusals = findUpdatePolicyReplacementRefusals(
    changes,
    effectiveTemplate,
    currentState.stackInstanceId !== undefined,
    (logicalId, change) =>
      replacementCreateRoutesToCloudControl(
        (input) => engine.providerRegistry.getProviderFor(input),
        change,
        currentState.resources[logicalId]?.properties
      )
  );
  if (policyReplacementRefusals.length > 0) {
    throw markNonRetryable(
      new CdkdError(policyReplacementRefusals.join('\n'), 'UPDATE_POLICY_REPLACEMENT_REFUSED')
    );
  }

  // Must precede any provider call and the `--dry-run` return: a replacement deletes the old
  // resource at once.
  const { deferred: deferredExports, late: lateExports } = await refuseInUseExportChanges(engine, {
    stackName,
    ssmNameHeals,
    legacyMaskedReads,
    currentState,
    effectiveTemplate,
    parameterValues,
    conditions,
    changes,
    diffResolverContext,
  });

  // cfn-verdict: custom-resource-service-token-change (dated in scripts/cfn-verdicts.ts, #8006)
  const serviceTokenRefusals = findServiceTokenRefusals({
    changes,
    stateResources: currentState.resources,
    recreateTargetIds: recreateTargetIdsFor(engine.options.recreateTargets, stackName),
  }).refused;
  if (serviceTokenRefusals.length > 0) {
    const mask = diffLogMasker(
      engine.secretsRun,
      engine.maskingDeps(),
      diffResolverContext.recordedSecretValues,
      effectiveTemplate,
      parameterValues,
      currentState.resources,
      numberParameterText(effectiveTemplate, engine.options.parameters)
    );
    throw markNonRetryable(
      new CdkdError(
        renderServiceTokenRefusal(serviceTokenRefusals, stackName, mask),
        SERVICE_TOKEN_CHANGE_REFUSED
      )
    );
  }

  const routesToCloudControl = (
    logicalId: string,
    change: ResourceChange,
    record: ResourceState
  ): boolean =>
    engine.providerRegistry.getProviderFor({
      resourceType: change.resourceType,
      properties: change.desiredProperties ?? {},
      provisionedBy: record.provisionedBy,
      previousProperties: record.properties,
      ...(isPinnedToCcApi(engine.options, stackName, logicalId) && { forceCcApi: true }),
    }).provisionedBy !== 'sdk';
  const ccRemovalRefusals = findCcTopLevelRemovalRefusals({
    changes,
    template: effectiveTemplate,
    stackName,
    createsWithSdk,
    routesToCloudControl,
    stateResources: currentState.resources,
    recreateTargetIds: recreateTargetIdsFor(engine.options.recreateTargets, stackName),
  });
  if (ccRemovalRefusals.length > 0) {
    throw markNonRetryable(
      new CdkdError(
        renderCcTopLevelRemovalRefusal(ccRemovalRefusals, stackName),
        CC_TOP_LEVEL_REMOVAL_REFUSED
      )
    );
  }

  const recordedRemovalRefusals = findCcWriteOnlyRemovalRefusals({
    changes,
    template: effectiveTemplate,
    stackName,
    createsWithSdk,
    stateResources: currentState.resources,
    recreateTargetIds: recreateTargetIdsFor(engine.options.recreateTargets, stackName),
    routesToCloudControl,
    onUnprovenReadbackOmission: (row) =>
      engine.logger.warn(
        ccReadbackOmittedRemovalWarning(row.logicalId, row.resourceType, row.property)
      ),
  });
  const writeOnlyRemovalRefusals = await withoutLiveHeldRemovals(
    recordedRemovalRefusals,
    currentState.resources,
    (resourceType, physicalId, log) =>
      engine.providerRegistry
        .getCloudControlProvider()
        .readCcResourceModel(resourceType, physicalId, log)
  );
  if (writeOnlyRemovalRefusals.length > 0) {
    throw markNonRetryable(
      new CdkdError(
        renderCcWriteOnlyRemovalRefusal(writeOnlyRemovalRefusals, stackName),
        CC_WRITE_ONLY_REMOVAL_REFUSED
      )
    );
  }

  // A replacement that only may happen does not make AWS take the update these two refuse.
  const settledChanges = withoutUnmeasuredMoves(changes);
  const memberHits = findCcUpdateRefusedMembers({
    changes: settledChanges,
    stateResources: currentState.resources,
    recreateTargetIds: recreateTargetIdsFor(engine.options.recreateTargets, stackName),
    routesToCloudControl,
  });
  if (memberHits.refused.length > 0) {
    throw markNonRetryable(
      new CdkdError(
        renderCcUpdateRefusedMembers(memberHits.refused, stackName),
        CC_UPDATE_REFUSED_MEMBER
      )
    );
  }
  for (const hit of memberHits.resent) engine.logger.warn(ccUpdateResentMemberWarning(hit));

  const refusedUpdates = await findRefusedInPlaceUpdates({
    changes: settledChanges,
    stateResources: currentState.resources,
    template: effectiveTemplate,
    stackRegion: engine.stackRegion,
    routesToCloudControl,
    cannotSettle: planCannotSettle,
    replace: engine.options.replace === true,
    forceStatefulRecreation: engine.options.forceStatefulRecreation === true,
    exempt: new Set([
      ...(replaceResourceIds ?? []),
      ...(recreateTargetIdsFor(engine.options.recreateTargets, stackName) ?? []),
    ]),
  });
  if (refusedUpdates.length > 0) {
    throw markNonRetryable(
      new CdkdError(
        refusedUpdates.map(({ message }) => message).join('\n'),
        IN_PLACE_UPDATE_REFUSED
      )
    );
  }

  // Must run before `hasChanges`, or a run with only a NO_CHANGE recreate target reports no
  // changes.
  const recreatePromotion = promoteRecreateTargets(
    changes,
    engine.options.recreateTargets,
    stackName
  );
  for (const id of recreatePromotion.promoted) {
    engine.logger.debug(
      safeMsg`UPDATE (recreate target): ${id} has no template change; recreating it as requested`
    );
  }
  for (const { logicalId, flag, changeType } of recreatePromotion.unreached) {
    engine.logger.warn(
      changeType === undefined
        ? safeMsg`${flag} ${logicalId}: not recreated, this deploy has no such resource.`
        : safeMsg`${flag} ${logicalId}: not recreated, this deploy will ${changeType.toLowerCase()} it instead.`
    );
  }

  const ownRecreateTargets = recreateTargetIdsFor(engine.options.recreateTargets, stackName);
  if (ownRecreateTargets !== undefined) {
    await refuseStatefulReplacedReaders({
      template: effectiveTemplate,
      state: currentState,
      targetIds: [...ownRecreateTargets],
      conditions,
      forceStatefulRecreation: engine.options.forceStatefulRecreation === true,
    });
  }
  // Keep last, so a more specific plan refusal of the same row speaks first.
  if (engine.options.forceStatefulRecreation !== true) {
    const refusals = findStatefulTemplateReplacementRefusals({
      changes,
      state: currentState,
      template: effectiveTemplate,
      stackName,
      createsWithSdk,
      stackRegion: engine.stackRegion,
      replace: engine.options.replace === true,
      exempt: new Set([
        ...(replaceResourceIds ?? []),
        ...(recreateTargetIdsFor(engine.options.recreateTargets, stackName) ?? []),
      ]),
    });
    if (refusals.length > 0) {
      throw markNonRetryable(new CdkdError(refusals.join('\n'), 'STATEFUL_REPLACE_BLOCKED'));
    }
  }
  return { deferredExports, lateExports };
}

/** Plans `readers` as they are without the moves no audit settled, and says so. Whether it did. */
function leaveUnmeasuredReaders(
  engine: DeployEngine,
  changes: Map<string, ResourceChange>,
  readers: readonly string[]
): boolean {
  let left = false;
  const settled = withoutUnmeasuredMoves(changes);
  for (const id of new Set(readers)) {
    const change = changes.get(id);
    if (change === undefined || !hasUnmeasuredMove(change)) continue;
    const from = (change.propertyChanges ?? [])
      .filter((pc) => pc.unmeasuredMove !== undefined)
      .map((pc) => pc.path);
    changes.set(id, settled.get(id)!);
    left = true;
    engine.logger.warn(
      safeMsg`${id}: ${from.join(', ')} may read a new value in this deploy, but cdkd does not send it: the resource also reads a secret cdkd cannot send again. If the value moved, change the resource to read that secret another way, then deploy again.`
    );
  }
  return left;
}

export function findStatefulTemplateReplacementRefusals(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  state: Pick<StackState, 'resources'>;
  template: CloudFormationTemplate;
  stackName: string;
  createsWithSdk?: ReplacementCreatesWithSdk | undefined;
  stackRegion: string;
  replace: boolean;
  exempt?: ReadonlySet<string>;
}): string[] {
  const refusals: string[] = [];
  for (const [logicalId, change] of input.changes) {
    if (change.changeType !== 'UPDATE' || input.exempt?.has(logicalId) === true) continue;
    const record = Object.hasOwn(input.state.resources, logicalId)
      ? input.state.resources[logicalId]
      : undefined;
    if (record === undefined) continue;
    if (input.template.Resources?.[logicalId]?.UpdateReplacePolicy === 'Retain') continue;
    // A record with accepted create-only drops is refused at the resource;
    // `--force-stateful-recreation` does not lift that, so skip it here.
    if (acceptedCreateOnlyDropsOf(record).size > 0) continue;
    if (
      change.updateUnsupported === 'will' &&
      change.propertyChanges?.some((pc) => isPlainTemplateDiffRow(pc) && !planCannotSettle(pc))
    ) {
      const current = change.currentProperties ?? {};
      const { resourceType, observedProperties } = record;
      const reason = isStatefulRecreateTargetForReplace(resourceType, current, observedProperties);
      if (reason) {
        const protection = recordedProtectionEvidence(
          resourceType,
          current,
          observedProperties,
          input.stackRegion
        );
        refusals.push(statefulFallbackRefusal(logicalId, resourceType, reason, protection));
      }
      continue;
    }
    const typeChanged = record.resourceType !== change.resourceType;
    const replacing = (change.propertyChanges ?? []).filter((pc) => pc.requiresReplacement);
    const proven = replacing.filter(
      (pc) =>
        isNameDerivedPropagatedReplacement(pc, logicalId, input) ||
        (isPlainTemplateDiffRow(pc) && !planCannotSettle(pc))
    );
    const certain =
      (change.prefixRename !== undefined || replacing.some(isCertainReplacement)) &&
      !replacing.some(planCannotSettle);
    if (!typeChanged && proven.length === 0 && !certain) continue;
    try {
      refuseStatefulPropertyReplacement(
        {
          forceStatefulRecreation: false,
          replace: input.replace,
          stackRegion: input.stackRegion,
        },
        {
          change,
          currentProps: change.currentProperties ?? {},
          currentResource: record,
          logicalId,
          oldResourceType: record.resourceType,
          resourceType: change.resourceType,
          typeChanged,
          ...(proven.length > 0 && {
            pending: new Set(replacing.filter((pc) => !proven.includes(pc))),
          }),
        }
      );
    } catch (error) {
      if (!(error instanceof CdkdError && error.code === 'STATEFUL_REPLACE_BLOCKED')) throw error;
      refusals.push(error.message);
    }
  }
  return refusals;
}

export function planCannotSettle(pc: { oldValue?: unknown; newValue?: unknown }): boolean {
  return [pc.oldValue, pc.newValue].some(
    (value) =>
      mentionsMask(value) ||
      valueMentionsDynamicReference(value) ||
      /"(?:Ref|Fn::[A-Za-z0-9]+)":/.test(JSON.stringify(value) ?? '')
  );
}

async function refuseInUseExportChanges(
  engine: DeployEngine,
  {
    stackName,
    ssmNameHeals,
    legacyMaskedReads,
    currentState,
    effectiveTemplate,
    parameterValues,
    conditions,
    changes: planned,
    diffResolverContext,
  }: {
    stackName: string;
    ssmNameHeals: readonly SlashedSsmNameHeal[];
    legacyMaskedReads: LegacyMaskedReads | undefined;
    currentState: StackState;
    effectiveTemplate: CloudFormationTemplate;
    parameterValues: Record<string, unknown>;
    conditions: Record<string, boolean>;
    changes: Map<string, ResourceChange>;
    diffResolverContext: ResolverContext;
  }
): Promise<{ deferred: AffectedExport[]; late: LateExportWatch }> {
  // An update nobody expects to move an export must not be refused for one that only might
  // (go-to-k/cdkd#7001).
  const changes = withoutUnmeasuredMoves(planned);
  const replaces = (logicalId: string): boolean => {
    const change = changes.get(logicalId);
    const record = currentState.resources[logicalId];
    if (change === undefined || record === undefined) return false;
    return (
      (change.changeType === 'UPDATE' &&
        // On these rows `requiresReplacement` is only a ceiling the engine may lower, not a
        // verdict: the late check judges them.
        ((change.propertyChanges ?? []).some(
          (pc) =>
            pc.requiresReplacement &&
            pc.inPlacePropagated !== true &&
            pc.provisionalReplacement !== true
        ) ||
          record.resourceType !== change.resourceType ||
          (change.providerReplacement !== undefined && change.updateUnsupported !== 'may'))) ||
      recreateTargetIdsFor(engine.options.recreateTargets, stackName)?.has(logicalId) === true
    );
  };
  const judged: Omit<Parameters<typeof findAffectedExports>[0], 'unmoved'> = {
    template: effectiveTemplate,
    conditions,
    changes,
    currentState,
    resolve: (value) => engine.resolver.resolve(value, { ...diffResolverContext, publishes: true }),
    replaces,
    legacyMaskedReads,
    // A row of its own can read an unmeasured attribute too.
    mayMove: (logicalId) => {
      const change = planned.get(logicalId);
      return (
        change !== undefined &&
        (hasUnmeasuredMove(change) ||
          change.propertyChanges?.some((pc) => pc.newValueKnownAfterDeploy === true) === true)
      );
    },
  };
  const nestedOutputsStay = nestedOutputPlans(engine, {
    stackName,
    template: effectiveTemplate,
    parameterValues,
    conditions,
    currentState,
    planned,
    changes,
    replaces,
    diffResolverContext,
  });
  const reversible = (plan: ReadonlyMap<string, ResourceChange>): boolean =>
    deferralIsReversible(plan, replaces, {
      replaceFlag:
        engine.options.replace === true || engine.options.forceStatefulRecreation === true,
    });
  const deferrable = reversible(changes);
  const refuseUpFront = (found: readonly AffectedExport[]): Promise<void> =>
    refuseInUseExports(
      engine,
      stackName,
      found
        .filter((a) => a.reason !== 'deferred' || (!deferrable && !a.unmeasured))
        .map((a) =>
          a.reason === 'deferred' ? { exportName: a.exportName, reason: 'changed' } : a
        ),
      { ssmNameHeals, effectiveTemplate }
    );
  let unmoved: UnmovedExport[] = [];
  let found = await findAffectedExports({ ...judged, unmoved });
  try {
    try {
      await refuseUpFront(found);
    } catch (error) {
      // Planning a nested stack costs reads, so only a deploy about to be refused pays them.
      if (!(error instanceof ExportInUseError)) throw error;
      const refusedNames = (list: readonly AffectedExport[]): number =>
        list.filter((a) => a.reason === 'changed').length;
      const replanned: UnmovedExport[] = [];
      const again = await findAffectedExports({ ...judged, unmoved: replanned, nestedOutputsStay });
      if (refusedNames(again) === refusedNames(found)) throw error;
      unmoved = replanned;
      found = again;
      await refuseUpFront(found);
    }
  } catch (error) {
    const hint = legacySpellingHint(changes, replaces, stackName, effectiveTemplate);
    if (error instanceof ExportInUseError) {
      if (hint !== undefined) engine.logger.warn(hint);
      const respelled = await numberSpellingExportHint({
        stackName,
        outputs: effectiveTemplate.Outputs,
        published: currentState.outputs,
        refusedExports: new Set(error.changes.map((change) => change.exportName)),
        resolve: judged.resolve,
        spellings: engine.replacementRun.numberSpellings,
      });
      if (respelled !== undefined) engine.logger.warn(respelled);
    }
    throw error;
  }
  const unmeasured = found.filter((a) => a.unmeasured === true);
  const warnOnly = unmeasured.length > 0 && !reversible(planned);
  const deferred = [
    ...(deferrable ? found.filter((a) => a.reason === 'deferred' && !a.unmeasured) : []),
    ...unmeasured.map((a): AffectedExport => (warnOnly ? { ...a, warnOnly: true } : a)),
  ];
  if (engine.options.onOutputsPlanned !== undefined) {
    engine.options.onOutputsPlanned(
      await stayingOutputs({
        ...judged,
        replaces: mayReplace(engine, planned, replaces),
        nestedOutputsStay,
      })
    );
  }
  return {
    deferred,
    late: {
      unmoved,
      planned: new Set([...changes.keys()].filter(replaces)),
      replacedLate: false,
    },
  };
}

/**
 * Stricter than the plan's replacement rule on purpose: any possibly irreversible step must block
 * deferral.
 */
export function deferralIsReversible(
  changes: ReadonlyMap<string, ResourceChange>,
  replaces: (logicalId: string) => boolean,
  { replaceFlag = false }: { replaceFlag?: boolean } = {}
): boolean {
  if (replaceFlag) return false;
  for (const [logicalId, change] of changes) {
    if (change.changeType === 'DELETE') return false;
    if (replaces(logicalId)) return false;
    if ((change.propertyChanges ?? []).some((pc) => pc.requiresReplacement)) return false;
    if (change.changeType !== 'NO_CHANGE' && change.resourceType === 'AWS::CloudFormation::Stack') {
      return false;
    }
  }
  return true;
}

export async function refuseDeferredExportChanges(
  engine: DeployEngine,
  {
    stackName,
    deferred,
    currentState,
    resources,
    resolve,
  }: {
    stackName: string;
    deferred: readonly AffectedExport[];
    currentState: Pick<StackState, 'outputs'>;
    resources: StackState['resources'];
    resolve: (value: unknown) => Promise<unknown>;
  }
): Promise<void> {
  if (deferred.length === 0) return;
  const changed = await findChangedDeferredExports(deferred, currentState, resolve, resources);
  await warnImportersOfMoved(
    engine,
    stackName,
    changed.filter((a) => a.warnOnly)
  );
  await refuseInUseExports(
    engine,
    stackName,
    changed.filter((a) => !a.warnOnly),
    { afterProvisioning: true }
  );
}

/** The stacks that import one of `affected` and that this run does not deploy after it. */
async function importersOf(
  engine: DeployEngine,
  stackName: string,
  affected: readonly AffectedExport[]
): Promise<{
  refused: InUseExportChange[];
  unreadable: Array<{ stackName: string; region: string }>;
}> {
  const reasons = new Map(
    affected.map((a) => [a.exportName, a.reason === 'removed' ? 'removed' : 'changed'] as const)
  );
  const inRun = engine.options.inRunConsumers;
  const affectedNames = affected.map((a) => a.exportName);
  if (engine.options.dryRun !== true) {
    // Listed before the scan: a consumer that saves its import after the scan then reads them
    // (go-to-k/cdkd#9308).
    await engine.lockManager.listRetiringExports(stackName, engine.stackRegion, affectedNames);
  }
  const unreadable: Array<{ stackName: string; region: string }> = [];
  const consumers = await scanActiveConsumers(
    stackName,
    engine.stackRegion,
    { stateBackend: engine.stateBackend, baseRegion: engine.stackRegion },
    (unreadableStack, region) => {
      if (
        inRun?.exempts(inRunConsumerKey(unreadableStack, region, stackName), affectedNames) !== true
      ) {
        unreadable.push({ stackName: unreadableStack, region });
      }
    }
  );
  const refused: InUseExportChange[] = [];
  for (const consumer of consumers) {
    const reason = reasons.get(consumer.exportName);
    if (reason === undefined) continue;
    const key = inRunConsumerKey(consumer.consumerStack, consumer.consumerRegion, stackName);
    // Every changed name: a template adding another changed import would read its old value.
    if (inRun?.exempts(key, affectedNames) === true) continue;
    refused.push({ ...consumer, reason, ...(inRun?.has(key) === true && { unordered: true }) });
  }
  return { refused, unreadable };
}

/** The value moved in a plan no rollback can undo: say which stacks still hold the old one. */
async function warnImportersOfMoved(
  engine: DeployEngine,
  stackName: string,
  moved: readonly AffectedExport[]
): Promise<void> {
  if (moved.length === 0) return;
  // The deploy is done: a scan that fails leaves the importers unknown, not the deploy failed.
  const found = await importersOf(engine, stackName, moved).catch(() => undefined);
  if (found !== undefined && found.refused.length === 0 && found.unreadable.length === 0) return;
  const importers = [...new Set((found?.refused ?? []).map((c) => c.consumerStack))];
  const unknown = found === undefined || found.unreadable.length > 0;
  const names = [...new Set((unknown ? moved : found.refused).map((entry) => entry.exportName))];
  const holders = [
    ...(importers.length > 0 ? [importers.join(', ')] : []),
    ...(unknown ? ['any stack importing it whose state cdkd could not read'] : []),
  ].join(' and ');
  engine.logger.warn(
    safeMsg`The update changed the value of ${names.length === 1 ? 'export' : 'exports'} ${names.join(', ')}, which cdkd could not know before it. The old value stays in ${holders} until you deploy it again.`
  );
}

export async function refuseInUseExports(
  engine: DeployEngine,
  stackName: string,
  affected: readonly AffectedExport[],
  opts: {
    ssmNameHeals?: readonly SlashedSsmNameHeal[];
    effectiveTemplate?: CloudFormationTemplate;
    afterProvisioning?: boolean;
  }
): Promise<void> {
  if (affected.length === 0) return;
  const { refused, unreadable } = await importersOf(engine, stackName, affected);
  // An unreadable record may hold an importer, so refuse rather than guess.
  if (refused.length > 0 || unreadable.length > 0) {
    throw new ExportInUseError(stackName, engine.stackRegion, refused, {
      unreadable,
      affectedExportNames: affected.map((a) => a.exportName),
      nested: engine.options.parentStackInfo !== undefined,
      ...(opts.afterProvisioning === true && { afterProvisioning: true }),
      respelledSsmParameters:
        refused.length > 0 && opts.effectiveTemplate !== undefined
          ? healsReadByExports(opts.ssmNameHeals ?? [], opts.effectiveTemplate).map(
              (heal) => heal.logicalId
            )
          : [],
    });
  }
}

export function warnLegacySpelling(
  changes: ReadonlyMap<string, ResourceChange>,
  template: CloudFormationTemplate,
  stackName: string,
  log: { warn: (message: string) => void }
): void {
  const hint = legacySpellingHint(changes, () => true, stackName, template);
  if (hint !== undefined) log.warn(hint);
}

export function legacySpellingHint(
  changes: ReadonlyMap<string, ResourceChange>,
  replaces: (logicalId: string) => boolean,
  stackName: string,
  template: CloudFormationTemplate
): string | undefined {
  // `cdkd scrub` only renders a stored reference back to a plain template string.
  const scrubRepairs = (id: string): boolean =>
    (changes.get(id)?.propertyChanges ?? [])
      .filter(isReplacingRow)
      .every((pc) => typeof template.Resources?.[id]?.Properties?.[pc.path] === 'string');
  const suspects = [...changes.keys()].filter(
    (id) =>
      replaces(id) && replacesOnlyOnLegacyReferenceSpelling(changes.get(id)) && scrubRepairs(id)
  );
  if (suspects.length === 0) return undefined;
  const scrub = pasteableCommand('cdkd scrub', [{ value: stackName, hole: 'stack' }]).command;
  return safeMsg`${suspects.join(', ')}: the planned replacement reads a stored secret reference against a plain template value. If the template did not change that property, the record was written by an older cdkd: run ${proseQuoted(scrub, '`')} first, then deploy.`;
}

export function replacesOnlyOnLegacyReferenceSpelling(change: ResourceChange | undefined): boolean {
  const rows = (change?.propertyChanges ?? []).filter(isReplacingRow);
  return (
    rows.length > 0 &&
    rows.every(
      (pc) =>
        typeof pc.oldValue === 'string' &&
        isSingleDynamicReferenceToken(pc.oldValue) &&
        typeof pc.newValue === 'string' &&
        !mentionsDynamicReference(pc.newValue)
    )
  );
}

function isReplacingRow(pc: {
  requiresReplacement: boolean;
  inPlacePropagated?: boolean;
}): boolean {
  return pc.requiresReplacement && pc.inPlacePropagated !== true;
}
