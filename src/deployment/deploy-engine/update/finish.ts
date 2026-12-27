import { recordEchoedProducerSecrets } from '../../intrinsic-resolver/getatt/secrecy.js';
import { mentionsMask } from '../../secret-redaction/recorded-secrecy.js';
import { warnUnwaitedCreationPolicy } from '../signal-receiver-run.js';
import { survivesParent } from '../../child-of-recreated-parent.js';
import { type DeployEngine } from '../../deploy-engine.js';
import type { ProvisionCounts, ResourceOutcomeSignal } from '../../deploy-engine.js';
import { peekRoutingForLabel, recreateDirectionFor } from '../routing.js';
import { clearExportsForReplacement } from '../late-export-check.js';
import { updateByReplacement } from '../update-replace.js';
import {
  getCurrentStackInstanceId,
  withNameGeneration,
} from '../../../provisioning/resource-name.js';
import { replacementNameGeneration } from '../../../state/name-generation.js';
import { updateInPlace } from '../update-in-place.js';
import { extractAllDependencies } from '../record-shape.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../retryable-errors.js';
import { markRefusedBeforeApplying } from '../../prior-attempt-scope.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { type ResourceChange, type ResourceState } from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { createSecretMasker, valueAtCoordinate } from '../../secret-redaction.js';
import {
  diffMovedServiceToken,
  renderServiceTokenRefusal,
  SERVICE_TOKEN_CHANGE_REFUSED,
  serviceTokenUpdateRefusal,
} from '../../custom-resource-service-token.js';
import { movedReferencesRefusedOnUpdate } from '../../../provisioning/write-only-properties.js';
import { setAtCoordinate } from './helpers.js';
import type { ResolvedUpdateInputs } from './resolve-inputs.js';
import type { ComparedUpdate } from './compare-record.js';

export const WRITE_ONLY_KEY_CHANGE_REFUSED = 'WRITE_ONLY_KEY_CHANGE_REFUSED';

export interface FinishUpdateInput
  extends
    Pick<
      ResolvedUpdateInputs,
      | 'resourceType'
      | 'renderer'
      | 'currentResource'
      | 'oldResourceType'
      | 'typeChanged'
      | 'currentProps'
      | 'updateSecrets'
      | 'context'
      | 'resolvedProps'
      | 'lostChild'
      | 'lostWithParent'
    >,
    Pick<
      ComparedUpdate,
      | 'desiredForSkipCheckAsWritten'
      | 'witness'
      | 'currentPropsAsWritten'
      | 'otherFreshAt'
      | 'pendingParameterLeaves'
      | 'unsettledNames'
      | 'movedAsWritten'
    > {
  logicalId: string;
  change: ResourceChange;
  stateResources: Record<string, ResourceState>;
  stackName: string;
  template: CloudFormationTemplate | undefined;
  parameterValues: Record<string, unknown> | undefined;
  conditions: Record<string, boolean> | undefined;
  counts: ProvisionCounts | undefined;
  progress: { current: number; total: number } | undefined;
  confirmedPaths: Set<string>;
  macChangedPaths: ReadonlySet<string>;
  propertyDrivenReplacement: boolean | undefined;
  recreateViaCcApi: boolean;
  recreateViaSdkProvider: boolean;
  recreateFlagged: boolean;
  needsReplacement: boolean | undefined;
  policyReplacement?: boolean | undefined;
  askBeforeUpdateReplaces: (nothingSent: boolean) => Promise<void>;
}

export async function finishUpdate(
  engine: DeployEngine,
  input: FinishUpdateInput
): Promise<ResourceOutcomeSignal | void> {
  const {
    logicalId,
    change,
    stateResources,
    stackName,
    template,
    parameterValues,
    conditions,
    counts,
    progress,
    resourceType,
    renderer,
    currentResource,
    oldResourceType,
    typeChanged,
    currentProps,
    updateSecrets,
    resolvedProps,
    lostChild,
    lostWithParent,
    desiredForSkipCheckAsWritten,
    witness,
    currentPropsAsWritten,
    otherFreshAt,
    pendingParameterLeaves,
    unsettledNames,
    movedAsWritten,
    confirmedPaths,
    macChangedPaths,
    propertyDrivenReplacement,
    recreateViaCcApi,
    recreateViaSdkProvider,
    recreateFlagged,
    needsReplacement,
    policyReplacement,
  } = input;
  const liveLabel = engine.liveTaskLabels.get(logicalId);
  if (needsReplacement && liveLabel !== undefined && !liveLabel.replacing) {
    const routing = peekRoutingForLabel(
      engine.providerRegistry,
      engine.options,
      change,
      currentResource,
      stackName,
      logicalId,
      true,
      recreateDirectionFor(engine.options, stackName, logicalId)
    );
    const label = `Replacing ${logicalId} (${resourceType})${routing === 'cc-api' ? ' [CC API]' : ''}`;
    engine.liveTaskLabels.set(logicalId, {
      label,
      replacing: true,
      ...(liveLabel.warnSuffix !== undefined && { warnSuffix: liveLabel.warnSuffix }),
    });
    renderer.updateTaskLabel(logicalId, `${label}${liveLabel.warnSuffix ?? ''}`);
  } else if (!needsReplacement && liveLabel !== undefined && liveLabel.replacing) {
    const routing = peekRoutingForLabel(
      engine.providerRegistry,
      engine.options,
      change,
      currentResource,
      stackName,
      logicalId,
      false,
      recreateDirectionFor(engine.options, stackName, logicalId)
    );
    const label = `Updating ${logicalId} (${resourceType})${routing === 'cc-api' ? ' [CC API]' : ''}`;
    engine.liveTaskLabels.set(logicalId, {
      label,
      replacing: false,
      ...(liveLabel.warnSuffix !== undefined && { warnSuffix: liveLabel.warnSuffix }),
    });
    renderer.updateTaskLabel(logicalId, `${label}${liveLabel.warnSuffix ?? ''}`);
  }

  const dependencies = extractAllDependencies(template, logicalId);

  const updateReplacePolicy = template?.Resources?.[logicalId]?.UpdateReplacePolicy;

  const markRestored = <T>(outcome: T): T => {
    if (lostChild === undefined) return outcome;
    if (engine.replacementRun.updatesThatSentNothing.has(logicalId)) {
      // Never suggest a recreate flag for a mere attachment: a re-created IAM user has none of its
      // access keys.
      engine.logger.warn(
        survivesParent(resourceType)
          ? safeMsg`  ⚠ ${logicalId} lost its attachment to ${lostChild.parent}, which was re-created, but its update sent no change (it is recorded on Cloud Control, which patches record against template); it may no longer be attached to ${lostChild.parent}. Attach it there by hand.`
          : safeMsg`  ⚠ ${logicalId} went with ${lostChild.parent}, which was re-created, but its update sent no change (it is recorded on Cloud Control, which patches record against template); its policy may be missing from ${lostChild.parent}. Re-run with --recreate-via-sdk-provider ${logicalId} to write it again.`
      );
      return outcome;
    }
    engine.replacementRun.restoredLostChildren.add(logicalId);
    return outcome;
  };
  if (needsReplacement) {
    const exportClearance = await clearExportsForReplacement(engine, {
      stackName,
      logicalId,
      template,
      stateResources,
      conditions,
    });
    const { generation: nextGeneration, fields: nameGenerationFields } = replacementNameGeneration(
      currentResource,
      logicalId,
      getCurrentStackInstanceId(),
      lostWithParent !== undefined
    );
    if (nextGeneration !== undefined) {
      engine.replacementRun.attemptedNameGeneration.set(logicalId, nextGeneration);
    }
    recordEchoedProducerSecrets(input.context);
    const replace = (): ReturnType<typeof updateByReplacement> =>
      updateByReplacement(engine, {
        exportClearance,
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
        policyReplacement: policyReplacement === true,
      });
    const replaced = await (nextGeneration === undefined
      ? replace()
      : withNameGeneration({ logicalId, generation: nextGeneration }, replace));
    warnUnwaitedCreationPolicy(engine, logicalId, template);
    return markRestored(replaced);
  }
  // Check the RESOLVED ServiceToken before the handler is invoked. On refusal nothing was sent, so
  // the journal must not record the bag as an attempt.
  const serviceTokenRefusal = serviceTokenUpdateRefusal({
    logicalId,
    resourceType,
    recordedType: currentResource.resourceType,
    recorded: currentResource.properties?.['ServiceToken'],
    desired: resolvedProps['ServiceToken'],
    diffSawTokenChange: diffMovedServiceToken(change),
  });
  if (serviceTokenRefusal !== undefined) {
    throw markRefusedBeforeApplying(
      markNonRetryable(
        new CdkdError(
          renderServiceTokenRefusal(
            [serviceTokenRefusal],
            stackName,
            createSecretMasker(updateSecrets)
          ),
          SERVICE_TOKEN_CHANGE_REFUSED
        )
      )
    );
  }
  // Compare as written, not via changedProperties: that counts a rotation of the same reference,
  // which must not be re-sent.
  const movedRefused = movedReferencesRefusedOnUpdate(
    resourceType,
    desiredForSkipCheckAsWritten,
    currentPropsAsWritten
  );
  if (movedRefused.length > 0) {
    throw markRefusedBeforeApplying(
      markNonRetryable(
        new CdkdError(
          safeMsg`${logicalId} (${resourceType}): ${movedRefused.join(', ')} cannot be changed after creation, and its secret reference changed (or was added or removed) since the recorded value. Restore the recorded reference, or replace the resource under a new logical id.`,
          WRITE_ONLY_KEY_CHANGE_REFUSED
        )
      )
    );
  }
  // Compute before the witness restores the previous side's plaintext; an unconfirmed fresh NoEcho
  // value counts as changed.
  const moved = (key: string): boolean =>
    movedAsWritten(key) ||
    (!confirmedPaths.has(key) && (pendingParameterLeaves.has(key) || otherFreshAt(key).length > 0));
  const changedProperties = new Set(
    [
      ...new Set([
        ...Object.keys(desiredForSkipCheckAsWritten),
        ...Object.keys(currentPropsAsWritten),
        ...Object.keys(resolvedProps),
        ...unsettledNames,
      ]),
    ].filter((key) => unsettledNames.has(key) || moved(key))
  );
  const noEchoOnlyChangedProperties = new Set(
    [...changedProperties].filter(
      (key) =>
        !macChangedPaths.has(key) &&
        !unsettledNames.has(key) &&
        !movedAsWritten(key) &&
        otherFreshAt(key).length === 0 &&
        pendingParameterLeaves.has(key) &&
        !confirmedPaths.has(key)
    )
  );
  // Restore confirmed plaintext for the provider call only: diffing `***` against it can re-create
  // or patch the resource.
  let previousForProvider = currentPropsAsWritten;
  for (const coordinate of witness?.confirmed ?? []) {
    const value = valueAtCoordinate(resolvedProps, coordinate);
    if (value !== undefined)
      previousForProvider = setAtCoordinate(previousForProvider, coordinate, value);
  }
  previousForProvider = unmaskedUnchangedKeys(
    previousForProvider,
    resolvedProps,
    changedProperties
  );
  recordEchoedProducerSecrets(input.context);
  return markRestored(
    await updateInPlace(engine, {
      conditions,
      counts,
      currentProps,
      currentPropsAsWritten: previousForProvider,
      changedProperties,
      noEchoOnlyChangedProperties,
      currentResource,
      dependencies,
      desiredForSkipCheckAsWritten,
      logicalId,
      noEchoHeldPaths: confirmedPaths,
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
      reattach: lostChild?.mode === 'reattach',
      askBeforeUpdateReplaces: input.askBeforeUpdateReplaces,
    })
  );
}

function unmaskedUnchangedKeys(
  previous: Record<string, unknown>,
  resolved: Record<string, unknown>,
  changed: ReadonlySet<string>
): Record<string, unknown> {
  let out = previous;
  for (const key of Object.keys(previous)) {
    if (changed.has(key) || !Object.hasOwn(resolved, key)) continue;
    if (!mentionsMask(previous[key] ?? null)) continue;
    if (out === previous) out = { ...previous };
    out[key] = resolved[key];
  }
  return out;
}
