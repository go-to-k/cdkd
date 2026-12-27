import { withLogMuted } from '../../../utils/log-mute.js';
import { passEarlierValues } from '../earlier-run.js';
import { passUntrimmedValues } from '../untrimmed-run.js';
import { passHeldTexts } from '../held-noecho.js';
import { holdsMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';
import { coerceResolvedProperties } from '../coerce-resolved.js';
import { childLostWithRecreatedParent } from '../../child-of-recreated-parent.js';
import { type DeployEngine } from '../../deploy-engine.js';
import { noteSecretNamedRecord, registerNoEchoAttributes, secretNameBagFor } from '../masking.js';
import { auditResolvedAssetReferences } from '../record-shape.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { type ResourceChange, type ResourceState } from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { getLiveRenderer } from '../../../utils/live-renderer.js';
import { keyOrderFreeJson } from '../../deploy-value-equality.js';
import {
  canonicalCoordinates,
  isStaleNoEchoLeaf,
  noEchoCoordinatesOf,
  noEchoLeavesOf,
  recordNestedStackParameterExpressions,
  valueAtCoordinate,
  recordPassedNoEchoParameters,
} from '../../secret-redaction.js';
import {
  classifyPassedParameters,
  inputFingerprinter,
  maskedInputFingerprintsFor,
  maskedPropertyFingerprintsOf,
  maskedReferenceFingerprintsFor,
  maskedSpelledFingerprintsFor,
  movedMaskedProperties,
  maskableKeysOf,
  publicReferencesMoved,
  publicReferencesOf,
  spelledReferencesVerdict,
  recordPassedParameterClasses,
  passedParameterTextsFor,
  recordPassedParameterTexts,
  staleNoEchoNonProofs,
} from '../../masked-property-fingerprints.js';
import {
  buildResolverContext,
  maskedInputSources,
  printNestedStackReadsOnly,
} from '../resolver-context.js';
import { noEchoAttributeOverridesFor, noEchoPositionSources } from '../noecho.js';
import {
  boundCover,
  noEchoMacCover,
  noEchoMacInputBindingsFor,
  passedSecretMacEntriesFor,
} from '../noecho-macs.js';
import {
  heldVersionSources,
  holdVersions,
  noteCurrentVersions,
} from '../../same-content-versions.js';
import { aliasPolicySecretGuard, resolveAliasUpdatePolicy } from '../update-policy.js';

export async function resolveUpdateInputs(
  engine: DeployEngine,
  logicalId: string,
  change: ResourceChange,
  stateResources: Record<string, ResourceState>,
  stackName: string,
  template?: CloudFormationTemplate,
  parameterValues?: Record<string, unknown>,
  conditions?: Record<string, boolean>
) {
  const resourceType = change.resourceType;
  const existingState = stateResources[logicalId];
  const renderer = getLiveRenderer();
  const currentResource = existingState;
  if (!currentResource) {
    throw new Error(safeMsg`Cannot update ${logicalId}: resource not found in state`);
  }
  // On a Type change `resourceType` is the NEW type; anything aimed at the old physical resource
  // takes `oldResourceType`.
  const oldResourceType = currentResource.resourceType;
  const typeChanged = oldResourceType !== resourceType;

  const desiredProps = change.desiredProperties || {};
  const currentProps = change.currentProperties || {};

  const context = buildResolverContext(
    engine.resolverContextDeps(),
    {
      template: template!,
      resources: stateResources,
      ...(parameterValues && { parameters: parameterValues }),
      ...(conditions && { conditions }),
      redactedAttributeReads: [],
      serveUnreadNoEcho: true,
    },
    stackName
  );

  // Register BEFORE `resolve`: it fills the map in place, and a throw inside it must still find
  // the secrets.
  const updateSecrets = context.recordedSecretValues ?? new Map<string, string>();
  engine.secretsRun.perResourceSecrets.set(logicalId, updateSecrets);
  const noEchoOverrides = await noEchoAttributeOverridesFor(
    engine.noEchoRun,
    engine.noEchoDeps(),
    desiredProps,
    stateResources,
    stackName
  );
  if (noEchoOverrides !== undefined) context.noEchoAttributeOverrides = noEchoOverrides;
  printNestedStackReadsOnly(context, resourceType, secretNameBagFor(engine.secretsRun, logicalId));
  const coerced = (properties: Record<string, unknown>): Promise<Record<string, unknown>> =>
    coerceResolvedProperties(
      engine,
      logicalId,
      resourceType,
      properties,
      context.recordedSecretValues,
      { template, desiredProps }
    );
  const current = (await engine.resolver.resolve(desiredProps, context)) as Record<string, unknown>;
  const held = await holdVersions(
    desiredProps,
    current,
    currentResource.properties,
    heldVersionSources(stateResources),
    (value) => engine.resolver.resolve(value, context)
  );
  const resolvedProps = await coerced(held);
  if (held !== current) noteCurrentVersions(resolvedProps, await coerced(current));
  const aliasUpdatePolicy = await resolveAliasUpdatePolicy(
    engine.options.updatePolicy,
    logicalId,
    resourceType,
    template?.Resources?.[logicalId],
    String(resolvedProps['FunctionVersion']) !== String(currentProps['FunctionVersion']),
    (value) => engine.resolver.resolve(value, context),
    () => aliasPolicySecretGuard(updateSecrets)
  );
  if (aliasUpdatePolicy !== undefined)
    engine.resolvedUpdatePolicies.set(logicalId, aliasUpdatePolicy);
  noteSecretNamedRecord(engine.secretsRun, logicalId, {
    resourceType,
    physicalId: stateResources[logicalId]?.physicalId,
    properties: resolvedProps,
  });
  engine.secretsRun.perResourceTemplateProps.set(logicalId, desiredProps);
  engine.secretsRun.perResourceResolvedType.set(logicalId, resourceType);
  recordNestedStackParameterExpressions(updateSecrets, resourceType, resolvedProps, desiredProps);

  auditResolvedAssetReferences(engine.options, logicalId, resourceType, resolvedProps);

  // Recreate targets, type changes, children lost with a parent and fresh NoEcho values must never
  // take the no-change skip.
  const lostCandidate = childLostWithRecreatedParent({
    resourceType,
    templateProperties: desiredProps,
    recreatedUnderSameId: engine.replacementRun.recreatedUnderSameId,
    recordedTypeOf: (id) =>
      Object.hasOwn(stateResources, id) ? stateResources[id]?.resourceType : undefined,
    conditions,
  });
  const lostChild =
    lostCandidate?.mode === 'reattach' ||
    (lostCandidate !== undefined &&
      Object.hasOwn(resolvedProps, lostCandidate.property) &&
      Object.hasOwn(currentProps, lostCandidate.property) &&
      keyOrderFreeJson(resolvedProps[lostCandidate.property]) ===
        keyOrderFreeJson(currentProps[lostCandidate.property]))
      ? lostCandidate
      : undefined;
  const lostWithParent = lostChild?.mode === 'recreate' ? lostChild.parent : undefined;
  registerNoEchoAttributes(
    engine.secretsRun,
    engine.maskingDeps(),
    logicalId,
    Object.assign(
      currentResource.attributes === undefined ? {} : { attributes: currentResource.attributes },
      { physicalId: currentResource.physicalId }
    ),
    updateSecrets,
    resolvedProps,
    stackName
  );
  const noEchoSources = noEchoPositionSources(
    engine.noEchoRun,
    stateResources,
    template,
    conditions
  );
  const parameterCoordinates =
    noEchoSources === undefined
      ? []
      : canonicalCoordinates(
          noEchoCoordinatesOf(desiredProps, resolvedProps, {
            parameters: noEchoSources.parameters,
            ...(noEchoSources.hidesReferences !== undefined && {
              hidesReferences: noEchoSources.hidesReferences,
            }),
            ...(noEchoSources.conditions !== undefined && {
              conditions: noEchoSources.conditions,
            }),
          })
        );
  const attributeCoordinates =
    noEchoSources?.attributeIsNoEcho === undefined
      ? []
      : canonicalCoordinates(
          noEchoCoordinatesOf(desiredProps, resolvedProps, {
            ...noEchoSources,
            resourceType,
            resolverOrder: true,
            parameters: new Set(),
          })
        );
  const noEchoCoordinates = canonicalCoordinates([
    ...parameterCoordinates,
    ...attributeCoordinates,
  ]);
  const recordedLeaves = noEchoLeavesOf(currentResource) ?? [];
  const embeddedCoordinates =
    recordedLeaves.length === 0 || noEchoSources?.attributeIsNoEcho === undefined
      ? []
      : noEchoCoordinatesOf(
          desiredProps,
          resolvedProps,
          { ...noEchoSources, parameters: new Set(), resourceType, resolverOrder: true },
          undefined,
          { maskedAt: currentProps, only: true }
        );
  const knownSources = [...noEchoCoordinates, ...embeddedCoordinates];
  const staleCoordinates = recordedLeaves.filter((coordinate) => {
    if (knownSources.some((known) => keyOrderFreeJson(known) === keyOrderFreeJson(coordinate)))
      return false;
    return isStaleNoEchoLeaf(currentProps, resolvedProps, coordinate);
  });
  const comparisonCoordinates = canonicalCoordinates([...noEchoCoordinates, ...staleCoordinates]);
  if (parameterCoordinates.length > 0) {
    engine.noEchoRun.noEchoPositionedValues.set(
      logicalId,
      new Set(
        parameterCoordinates.map((coordinate) =>
          keyOrderFreeJson(valueAtCoordinate(resolvedProps, coordinate))
        )
      )
    );
  }
  const fingerprintSources =
    template &&
    maskedInputSources(
      engine.resolverContextDeps(),
      template,
      stateResources,
      conditions,
      stackName
    );
  const macCover = noEchoMacCover(engine, desiredProps, () => noEchoSources);
  const fingerprints =
    fingerprintSources &&
    inputFingerprinter(desiredProps, fingerprintSources, (key) => macCover.get(key));
  const movedMasked = new Set(
    await movedMaskedProperties(currentResource, desiredProps, fingerprints)
  );
  const corpora = [
    updateSecrets,
    engine.secretsRun.fingerprintNoEchoValues,
    engine.options.inheritedSecrets,
  ];
  const publicReferences = publicReferencesOf(updateSecrets, corpora);
  // A stale NoEcho leaf's input fingerprint differs whatever its value, so that alone is no proof
  // of a move.
  const recordedText = maskedPropertyFingerprintsOf(currentResource);
  const staleNonProofs = await staleNoEchoNonProofs({
    record: currentResource,
    templateProps: desiredProps,
    resolvedProps,
    staleCoordinates,
    moved: movedMasked,
    fingerprinter: fingerprints,
    sources: fingerprintSources,
  });
  for (const key of staleNonProofs.unmoved) movedMasked.delete(key);
  const staleUnmovedKeys = staleNonProofs.proven;
  // Never re-stamp an unprovable key's fingerprint: the same evidence must be weighed again next
  // deploy.
  const staleUnprovableKeys = staleNonProofs.unprovable;
  if (fingerprints !== undefined) {
    for (const key of recordedText.keys()) {
      if (movedMasked.has(key) || !Object.hasOwn(desiredProps, key)) continue;
      const recorded = currentResource.properties as Record<string, unknown> | undefined;
      if (recorded === undefined || recorded === null || !Object.hasOwn(recorded, key)) continue;
      if (!holdsMaskLeaf(recorded[key])) continue;
      if (
        await publicReferencesMoved(
          currentResource,
          key,
          desiredProps[key],
          publicReferences,
          fingerprints
        )
      ) {
        movedMasked.add(key);
        continue;
      }
      if ((await spelledReferencesVerdict(currentResource, key, fingerprints)) === 'moved') {
        movedMasked.add(key);
      }
    }
  }
  // A record an earlier cdkd wrote fingerprints the inputs it bound untrimmed.
  const untrimmed = engine.untrimmed;
  const untrimmedSources =
    movedMasked.size > 0 &&
    template &&
    untrimmed &&
    maskedInputSources(
      untrimmed.engine.resolverContextDeps(),
      template,
      stateResources,
      conditions,
      stackName
    );
  if (untrimmedSources) {
    const asBound = inputFingerprinter(desiredProps, untrimmedSources);
    const stays = await withLogMuted(async () => {
      const moved = new Set(await movedMaskedProperties(currentResource, desiredProps, asBound));
      for (const key of movedMasked) {
        if (moved.has(key)) continue;
        if (
          await publicReferencesMoved(
            currentResource,
            key,
            desiredProps[key],
            publicReferences,
            asBound
          )
        ) {
          moved.add(key);
        } else if ((await spelledReferencesVerdict(currentResource, key, asBound)) === 'moved') {
          moved.add(key);
        }
      }
      return moved;
    }).catch(() => undefined);
    if (stays !== undefined) {
      for (const key of [...movedMasked]) if (!stays.has(key)) movedMasked.delete(key);
    }
  }
  if (fingerprints !== undefined) {
    const keys = maskableKeysOf(desiredProps, resolvedProps, updateSecrets, corpora);
    const maskedBefore = [...recordedText.keys()].filter((key) => Object.hasOwn(desiredProps, key));
    engine.secretsRun.perResourceInputFingerprints.set(
      logicalId,
      await maskedInputFingerprintsFor(keys, fingerprints)
    );
    engine.secretsRun.perResourceSpelledFingerprints.set(
      logicalId,
      // A key held for a value AWS did not return holds no secret of this run to mask.
      await maskedSpelledFingerprintsFor([...new Set([...keys, ...maskedBefore])], fingerprints)
    );
    engine.secretsRun.perResourceReferenceFingerprints.set(
      logicalId,
      await maskedReferenceFingerprintsFor(keys, desiredProps, publicReferences, fingerprints)
    );
  }
  await noEchoMacInputBindingsFor(
    engine,
    logicalId,
    boundCover(resourceType, updateSecrets, macCover),
    fingerprints,
    fingerprints && engine.secretsRun.perResourceInputFingerprints.get(logicalId)
  );
  await passedSecretMacEntriesFor(
    engine,
    logicalId,
    fingerprints,
    fingerprints && engine.secretsRun.perResourceInputFingerprints.get(logicalId)
  );
  if (resourceType === 'AWS::CloudFormation::Stack') {
    recordPassedNoEchoParameters(
      updateSecrets,
      desiredProps['Parameters'],
      noEchoPositionSources(engine.noEchoRun, stateResources)
    );
    await passHeldTexts(engine, updateSecrets, desiredProps['Parameters'], context);
    await passEarlierValues(engine, updateSecrets, desiredProps, stateResources, stackName);
    await passUntrimmedValues(engine, updateSecrets, desiredProps, stateResources, stackName);
  }
  if (fingerprintSources !== undefined && resourceType === 'AWS::CloudFormation::Stack') {
    recordPassedParameterClasses(
      updateSecrets,
      await classifyPassedParameters(desiredProps['Parameters'], fingerprintSources)
    );
    recordPassedParameterTexts(
      updateSecrets,
      await passedParameterTextsFor(desiredProps['Parameters'], fingerprintSources)
    );
  }
  return {
    resourceType,
    renderer,
    currentResource,
    oldResourceType,
    typeChanged,
    desiredProps,
    currentProps,
    context,
    updateSecrets,
    resolvedProps,
    lostChild,
    lostWithParent,
    noEchoSources,
    parameterCoordinates,
    attributeCoordinates,
    staleCoordinates,
    comparisonCoordinates,
    movedMasked,
    staleUnmovedKeys,
    staleUnprovableKeys,
  };
}

export type ResolvedUpdateInputs = Awaited<ReturnType<typeof resolveUpdateInputs>>;
