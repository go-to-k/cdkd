import { holdsMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';
import { coerceResolvedProperties } from '../coerce-resolved.js';
import { childLostWithRecreatedParent } from '../../child-of-recreated-parent.js';
import { type DeployEngine } from '../../deploy-engine.js';
import type { ResolverContext } from '../../intrinsic-resolver/context.js';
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
  movedMaskedProperties,
  possiblyMaskedKeys,
  publicReferencesMoved,
  publicReferencesOf,
  recordPassedParameterClasses,
  staleNoEchoNonProofs,
} from '../../masked-property-fingerprints.js';
import {
  buildResolverContext,
  maskedInputSources,
  printNestedStackReadsOnly,
} from '../resolver-context.js';
import { noEchoAttributeOverridesFor, noEchoPositionSources } from '../noecho.js';
import {
  noEchoMacCover,
  noEchoMacInputBindingsFor,
  passedSecretMacEntriesFor,
} from '../noecho-macs.js';
import { aliasPolicySecretGuard, resolveAliasUpdatePolicy } from '../update-policy.js';
import { heldReaderMembers } from '../credential-sends.js';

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
    },
    stackName
  );

  // Register BEFORE `resolve`: it fills the map in place, and a throw inside it must still find
  // the secrets.
  const updateSecrets = context.recordedSecretValues ?? new Map<string, string>();
  engine.secretsRun.perResourceSecrets.set(logicalId, updateSecrets);
  const heldMembers = heldReaderMembers(
    engine.replacementRun,
    logicalId,
    resourceType,
    currentResource.physicalId
  );
  const noEchoOverrides = await noEchoAttributeOverridesFor(
    engine.noEchoRun,
    engine.noEchoDeps(),
    desiredProps,
    stateResources,
    stackName
  );
  if (noEchoOverrides !== undefined) context.noEchoAttributeOverrides = noEchoOverrides;
  printNestedStackReadsOnly(context, resourceType, secretNameBagFor(engine.secretsRun, logicalId));
  const resolvedProps = await coerceResolvedProperties(
    engine,
    logicalId,
    resourceType,
    (heldMembers === undefined
      ? await engine.resolver.resolve(desiredProps, context)
      : await resolveCountingMembers(
          engine,
          logicalId,
          desiredProps,
          context,
          heldMembers
        )) as Record<string, unknown>,
    context.recordedSecretValues,
    { template, desiredProps }
  );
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
      }
    }
  }
  if (fingerprints !== undefined) {
    const keys = possiblyMaskedKeys(resolvedProps, corpora);
    engine.secretsRun.perResourceInputFingerprints.set(
      logicalId,
      await maskedInputFingerprintsFor(keys, fingerprints)
    );
    engine.secretsRun.perResourceReferenceFingerprints.set(
      logicalId,
      await maskedReferenceFingerprintsFor(keys, desiredProps, publicReferences, fingerprints)
    );
  }
  await noEchoMacInputBindingsFor(
    engine,
    logicalId,
    macCover,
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
  }
  if (fingerprintSources !== undefined && resourceType === 'AWS::CloudFormation::Stack') {
    recordPassedParameterClasses(
      updateSecrets,
      await classifyPassedParameters(desiredProps['Parameters'], fingerprintSources)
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

/** Resolves a held reader's properties, counting the dynamic references only `members` reach. */
async function resolveCountingMembers(
  engine: DeployEngine,
  logicalId: string,
  desiredProps: Record<string, unknown>,
  context: ResolverContext,
  members: readonly string[] | 'all'
): Promise<Record<string, unknown>> {
  const reads = { dynamicReferences: 0 };
  engine.replacementRun.resolutionReadsOf.set(logicalId, reads);
  const counted = async (value: unknown): Promise<unknown> => {
    context.resolutionReads = reads;
    try {
      return await engine.resolver.resolve(value, context);
    } finally {
      delete context.resolutionReads;
    }
  };
  if (members === 'all') return (await counted(desiredProps)) as Record<string, unknown>;
  const pick = (inMembers: boolean): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(desiredProps).filter(([key]) => members.includes(key) === inMembers)
    );
  const rest = (await engine.resolver.resolve(pick(false), context)) as Record<string, unknown>;
  const member = (await counted(pick(true))) as Record<string, unknown>;
  const resolved: Record<string, unknown> = {};
  for (const key of Object.keys(desiredProps)) {
    const source = members.includes(key) ? member : rest;
    if (Object.hasOwn(source, key)) {
      Object.defineProperty(resolved, key, {
        value: source[key],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return resolved;
}
