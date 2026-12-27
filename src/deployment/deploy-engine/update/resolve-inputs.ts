import { noEchoMacParametersOf } from '../../noecho-value-macs.js';
import { comparedBefore } from '../../earlier-comparison.js';
import { readsMovedNestedOutput } from '../producer-moves.js';
import { noteReadMoved } from '../owed-readers.js';
import { passEarlierValues } from '../earlier-run.js';
import { passUntrimmedValues } from '../untrimmed-run.js';
import { passHeldTexts } from '../held-noecho.js';
import {
  holdsMaskLeaf,
  isMaskLeaf,
  mentionsDynamicReference,
  valueMentionsDynamicReference,
} from '../../secret-redaction/recorded-secrecy.js';
import { coerceResolvedProperties } from '../coerce-resolved.js';
import { childLostWithRecreatedParent } from '../../child-of-recreated-parent.js';
import { type DeployEngine } from '../../deploy-engine.js';
import { noteSecretNamedRecord, registerNoEchoAttributes, secretNameBagFor } from '../masking.js';
import { auditResolvedAssetReferences } from '../record-shape.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { RecordedSecretValues } from '../../secret-redaction.js';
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
import { sourceOf } from '../../secret-redaction/masked-sources.js';
import {
  builtAs,
  maskedSourcesOf,
  provenSentAgain,
  unreadVersions,
} from '../../secret-redaction/masked-sources/records.js';
import { secretsRead } from '../../moved-source-reads.js';
import { readVersionsToCompare } from '../../intrinsic-resolver/getatt/rebuild-masked.js';
import { secretResendOf } from '../../secret-resends.js';
import { sentVersionsOf } from './legacy-spelling.js';
import { splitInputFingerprint } from '../../masked-property-fingerprints/core.js';
import { unprovenProducerWarning } from '../../../analyzer/diff-calculator/redaction-masks.js';
import {
  classifyPassedParameters,
  notePassedVersions,
  notePassedInDoubt,
  inputFingerprinter,
  maskedInputFingerprintsFor,
  maskedPropertyFingerprintsOf,
  maskedPropertyInputFingerprintsOf,
  maskedReferenceFingerprintsFor,
  maskedSpelledFingerprintsFor,
  movedMaskedProperties,
  maskableKeysOf,
  publicReferencesMoved,
  publicReferencesOf,
  spelledReferencesVerdict,
  passedTextVerdict,
  passedVersionsOf,
  valueTextVerdict,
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
import type { SecretMove } from '../sent-verdicts.js';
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

/**
 * An older cdkd recorded a secret in the clear where it read it from another resource: in the
 * property, or beside a masked property in the attribute of the same name.
 */
function clearCopyVerdict(
  record: ResourceState,
  key: string,
  value: unknown,
  secrets: RecordedSecretValues
): 'same' | 'moved' | undefined {
  if (typeof value !== 'string') return undefined;
  const masked = holdsMaskLeaf(record.properties?.[key]);
  if (!masked && sourceOf(value, secrets) === undefined) return undefined;
  const hides = (text: string): boolean => isMaskLeaf(text) || mentionsDynamicReference(text);
  const copy = [record.properties?.[key], record.attributes?.[key]].find(
    (text): text is string => typeof text === 'string' && !hides(text)
  );
  return copy === undefined ? undefined : copy === value ? 'same' : 'moved';
}

/**
 * Whether a value read from another resource or stack is known to be built from another version of
 * its secret than the one recorded, or differs from the copy an older cdkd left in the clear.
 */
function readsOtherSecret(
  record: ResourceState,
  key: string,
  template: unknown,
  value: unknown,
  secrets: RecordedSecretValues
): boolean {
  if (typeof value !== 'string' || valueMentionsDynamicReference(template)) return false;
  const now = sourceOf(value, secrets);
  if (now === undefined) return false;
  const was = maskedSourcesOf(record).find(
    ({ path }) => path.length === 2 && path[0] === 'properties' && path[1] === key
  );
  const versionOf = (secret: string): string[] => JSON.parse(secret) as string[];
  if (was === undefined) {
    return (
      clearCopyVerdict(record, key, value, secrets) === 'moved' ||
      // Masked without a source: the versions of its references are all the record tells.
      (isMaskLeaf(record.properties?.[key]) &&
        [...secretsRead(now)].map(versionOf).some(([ref, version]) => {
          const sent = record.referenceProvenance?.[ref!]?.versions ?? [];
          return sent.length > 0 && typeof version === 'string' && !sent.includes(version);
        }))
    );
  }
  const earlier = [...secretsRead(was.source)].map(versionOf);
  return [...secretsRead(now)]
    .map(versionOf)
    .some(
      ([ref, version]) =>
        earlier.some(([name]) => name === ref) &&
        !earlier.some(([name, held]) => name === ref && held === version)
    );
}

/** A run that was cut short may have sent what no record of this stack shows. */
const readsParameterInDoubt = (
  engine: Pick<DeployEngine, 'options' | 'templateParser'>,
  value: unknown
): boolean =>
  engine.options.passedInDoubt === true &&
  [...engine.templateParser.extractReferences(value)].some((name) =>
    ['secret', 'held'].includes(engine.options.passedParameterClasses?.get(name) ?? 'secret')
  );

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
      {
        physicalId: currentResource.physicalId,
        nestedNameAttributes: currentResource.nestedNameAttributes,
      }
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
    await movedMaskedProperties(
      currentResource,
      desiredProps,
      fingerprints,
      undefined,
      // The plan warned of every other verdict; this one it only sees from the next deploy on.
      (key, verdict) => {
        if (verdict === 'unproven') engine.logger.warn(unprovenProducerWarning(logicalId, key));
      },
      async (key) =>
        (await engine.diffCalculator.maskedEditRequiresReplacement?.(
          resourceType,
          key,
          currentResource.properties?.[key],
          resolvedProps[key],
          { oldProperties: currentResource.properties ?? {}, newProperties: resolvedProps }
        )) === true
    )
  );
  for (const row of change.propertyChanges ?? []) {
    if (
      row.readProvenancePromoted === true &&
      (holdsMaskLeaf(currentProps[row.path]) ||
        readsParameterInDoubt(engine, desiredProps[row.path]))
    ) {
      movedMasked.add(row.path);
    }
  }
  for (const key of Object.keys(desiredProps)) {
    if (
      !movedMasked.has(key) &&
      holdsMaskLeaf(currentProps[key]) &&
      readsMovedNestedOutput(engine, desiredProps[key], stateResources, conditions)
    ) {
      movedMasked.add(key);
      noteReadMoved(engine, logicalId, key, stateResources);
    }
  }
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
  await readVersionsToCompare(
    engine.resolver,
    unreadVersions(currentResource, 'properties', (path, source) =>
      builtAs(source, valueAtCoordinate(resolvedProps, path.slice(1)), updateSecrets)
    ),
    context
  );
  /** Written another way, and the record proves the value is the one sent. */
  const sentAgain = new Set(
    Object.keys(desiredProps).filter(
      (key) =>
        secretResendOf(currentResource, key) === undefined &&
        !readsParameterInDoubt(engine, desiredProps[key]) &&
        provenSentAgain(currentResource, resolvedProps, key, updateSecrets)
    )
  );
  for (const { path: key } of change.propertyChanges ?? []) {
    if (secretResendOf(currentResource, key) !== undefined) continue;
    if (readsParameterInDoubt(engine, desiredProps[key])) continue;
    const verdict = clearCopyVerdict(currentResource, key, resolvedProps[key], updateSecrets);
    if (verdict === 'same') sentAgain.add(key);
    else if (verdict === 'moved' && holdsMaskLeaf(currentProps[key])) movedMasked.add(key);
  }
  for (const key of sentAgain) movedMasked.delete(key);
  const staleUnmovedKeys = staleNonProofs.proven;
  // Never re-stamp an unprovable key's fingerprint: the same evidence must be weighed again next
  // deploy.
  const staleUnprovableKeys = staleNonProofs.unprovable;
  if (fingerprints !== undefined) {
    for (const key of recordedText.keys()) {
      if (movedMasked.has(key) || sentAgain.has(key) || !Object.hasOwn(desiredProps, key)) continue;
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
    if (
      secretResendOf(currentResource, 'Parameters') !== undefined ||
      readsParameterInDoubt(engine, desiredProps['Parameters'])
    ) {
      notePassedInDoubt(updateSecrets);
    }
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
    const classes = await classifyPassedParameters(desiredProps['Parameters'], fingerprintSources);
    notePassedVersions(classes, sentVersionsOf(currentResource, updateSecrets));
    recordPassedParameterClasses(updateSecrets, classes);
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
    embeddedCoordinates,
    staleCoordinates,
    comparisonCoordinates,
    movedMasked,
    sentAgain,
    /** Whether `key` reads a secret elsewhere at another version than the one sent. */
    readsOtherSecret: (key: string): boolean =>
      readsOtherSecret(currentResource, key, desiredProps[key], resolvedProps[key], updateSecrets),
    inputFingerprintOf: fingerprints,
    /** Whether the value is written from the same references and public text as the one sent. */
    sameText: async (key: string): Promise<boolean> =>
      (await valueTextVerdict(currentResource, key, fingerprints)) === 'same',
    /** The same, with the values of `NoEcho` parameters and other resources left to their own checks. */
    sameReferences: async (key: string): Promise<boolean> =>
      ['same', 'unmoved-text'].includes(await valueTextVerdict(currentResource, key, fingerprints)),
    /** The same for a value whose only open inputs are those of the resources it reads. */
    sameTextOverProducers: async (key: string): Promise<boolean> => {
      const text = await valueTextVerdict(currentResource, key, fingerprints);
      return (
        text === 'same' ||
        (text === 'unmoved-text' &&
          noEchoSources !== undefined &&
          noEchoMacParametersOf(desiredProps[key], noEchoSources).length === 0)
      );
    },
    /** What the secrets of a value did, where it is written another way than the one sent. */
    rotationOf: async (
      key: string,
      ownText: boolean,
      ownVersions: () => SecretMove
    ): Promise<SecretMove | undefined> => {
      const text = await valueTextVerdict(currentResource, key, fingerprints);
      if (text === 'same' && !ownText) {
        const passed = await passedTextVerdict(currentResource, key, fingerprints);
        return passed === 'moved' ? undefined : passed === 'kept' ? 'same' : 'unknown';
      }
      if (!ownText && text !== 'moved' && text !== 'moved-unproven') return undefined;
      const own = ownVersions();
      const above = await passedVersionsOf(key, fingerprints);
      return above === 'moved' ? above : above === 'kept' && own === 'unknown' ? 'same' : own;
    },
    /** Whether everything a masked value is written from is known, and none of it moved. */
    inputsUnmoved: async (key: string): Promise<boolean> => {
      if (movedMasked.has(key) || fingerprints === undefined) return false;
      const text = await valueTextVerdict(currentResource, key, fingerprints);
      const was = maskedPropertyInputFingerprintsOf(currentResource).get(key);
      const now = await fingerprints(key);
      return (
        // An older cdkd recorded no text to compare.
        (text === 'same' || text === 'unmoved-text' || !comparedBefore(currentResource, key)) &&
        was !== undefined &&
        now !== undefined &&
        splitInputFingerprint(now).input === splitInputFingerprint(was).input
      );
    },
    staleUnmovedKeys,
    staleUnprovableKeys,
  };
}

export type ResolvedUpdateInputs = Awaited<ReturnType<typeof resolveUpdateInputs>>;
