import { readsAnyInput } from '../../../analyzer/diff-calculator/redaction-masks.js';
import { noteRewrittenParameters } from '../../moved-source-reads.js';
import { isPlainTemplateDiffRow } from '../../../analyzer/replacement-certainty.js';
import {
  isMaskLeaf,
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../../secret-redaction/recorded-secrecy.js';
import { convertScalars } from '../../scalar-coerce.js';
import { deploySecretCorpora } from '../coerce-resolved.js';
import { type DeployEngine } from '../../deploy-engine.js';
import { resolveDynamicReferences } from '../../intrinsic-resolver/dynamic-refs.js';
import type { ProvisionCounts } from '../../deploy-engine.js';
import { readReaderForFreshNoEchoCeiling, secretNameBagFor } from '../masking.js';
import { extractTemplateAttributes } from '../record-shape.js';
import {
  withoutAcceptedSdkUnwiredProperties,
  withoutUnwrittenSdkUnwiredProperties,
} from '../../../provisioning/property-coverage.js';
import { getCreateOnlyPropertyPaths } from '../../../provisioning/create-only-properties.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import {
  acceptedCreateOnlyDropsOf,
  type ResourceChange,
  type ResourceState,
} from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { formatResourceLine } from '../../../utils/resource-line.js';
import { type FreshNoEchoReadback, keyOrderFreeJson } from '../../deploy-value-equality.js';
import {
  freshNoEchoLeafPositions,
  type FreshNoEchoLeaf,
  maskAtCoordinates,
  maskHeldTexts,
  withoutPhysicalNameCopies,
  repairPhysicalNameCopyLeaves,
  embeddedPhysicalNameRewrites,
  replaceEmbeddedPhysicalNameRewrites,
  overlapRuleAnswered,
  withLegacyOverlapScan,
  mixedLiteralAnswered,
  withLegacyMixedScan,
  differingStringLeaves,
  replaceWholeLeaves,
  legacyReferenceLeavesOnly,
  legacyLeavesWithoutMask,
  repairEmbeddedPhysicalNamesTowards,
  secretRerenderPairs,
  physicalNameCopiesOf,
  noEchoLeavesOf,
  redactForState,
  valueAtCoordinate,
  witnessNormalize,
  withoutNoEchoParameterEntries,
} from '../../secret-redaction.js';
import {
  confirmValueMoves,
  readProvenanceMovedPaths,
  sameValueAtVersions,
} from '../read-provenance-moved.js';
import {
  persistedTokenResolverContext,
  resolveRecordSecrets,
} from '../../masked-baseline-recapture.js';
import { getCurrentProducerRegions } from '../../producer-regions-scope.js';
import {
  echoFidelityCandidates,
  noEchoExactEchoLeavesOf,
  noteNoEchoExactEchoes,
  provesEchoChangeAt,
} from '../noecho.js';
import { unsettledPropertiesOf } from '../../../state/unsettled-properties.js';
import {
  scalarLeavesOf,
  recordPreviousNoEchoLeaves,
  recordHoldsEmbeddedReference,
  redactionRewrittenPaths,
  readsProducerReplacedThisRun,
  withRecordedTexts,
  holdsHiddenText,
} from './helpers.js';
import { readsOnlyUnchangedChildren } from '../../nested-output-reads.js';
import { takenFnIfArms } from '../../recreate-target-readers.js';
import type { ResolvedUpdateInputs } from './resolve-inputs.js';
import {
  unprovenSecretCoordinates,
  holdReplayValues,
  repairRepeatedSecretReads,
} from './repeated-secret-repair.js';
import { readsPropertyOf } from '../producer-moves.js';
import { readsSentMove, type SecretMove } from '../sent-verdicts.js';
import { settleSplitPieces } from './settle-split-pieces.js';
import { maskedReferenceTokens } from '../../secret-redaction/derived-secret-leaves.js';
import { referenceProvenanceOf } from '../../reference-provenance-record.js';
import { suppliesSentReader } from '../owed-readers.js';
import { withUnreadComposedLeaves } from './unread-composed.js';
import { sourceOf } from '../../secret-redaction/masked-sources.js';
import {
  maskedSourcesOf,
  sameText,
  withVersionsOfReplacedText,
} from '../../secret-redaction/masked-sources/records.js';
import { tokensIn, tokenVersionMoved } from './legacy-spelling.js';

export async function compareWithRecord(
  engine: DeployEngine,
  logicalId: string,
  change: ResourceChange,
  stateResources: Record<string, ResourceState>,
  template: CloudFormationTemplate | undefined,
  counts: ProvisionCounts | undefined,
  progress: { current: number; total: number } | undefined,
  resolved: ResolvedUpdateInputs
) {
  const {
    resourceType,
    renderer,
    currentResource,
    desiredProps,
    currentProps,
    updateSecrets,
    resolvedProps,
    noEchoSources,
    parameterCoordinates,
    attributeCoordinates,
    embeddedCoordinates,
    staleCoordinates,
    comparisonCoordinates,
    movedMasked,
  } = resolved;
  // Before the repairs below hide what an older cdkd recorded in the clear.
  const asRecorded = structuredClone(currentResource.properties);
  const keptMasks = new Set<string>();
  const desiredForSkipCheck = await withUnreadComposedLeaves({
    keptKeys: keptMasks,
    desired: maskAtCoordinates(
      redactForState(resolvedProps, {
        provenance: 'template-derived',
        secrets: updateSecrets,
        source: desiredProps,
        generation: 'same-generation',
      }),
      comparisonCoordinates
    ),
    recorded: currentProps,
    templateProps: desiredProps,
    context: resolved.context,
    inputsUnmoved: resolved.inputsUnmoved,
  });
  if (resourceType === 'AWS::CloudFormation::Stack') {
    noteRewrittenParameters(
      updateSecrets,
      currentProps['Parameters'],
      desiredForSkipCheck['Parameters'],
      desiredProps['Parameters']
    );
  }
  // Repair legacy physical-id copies stored in `{{resolve:` form before anything compares or sends
  // them, else they read as moved and can force a replacement.
  const legacyDesired = withoutPhysicalNameCopies(updateSecrets, () =>
    maskAtCoordinates(
      redactForState(resolvedProps, {
        provenance: 'template-derived',
        secrets: updateSecrets,
        source: desiredProps,
        generation: 'same-generation',
      }),
      comparisonCoordinates
    )
  );
  // Resolve with producer-region evidence; incomplete evidence means no lookup, never a same-named
  // secret from this region.
  const copies = physicalNameCopiesOf.get(updateSecrets);
  const regionEvidence = getCurrentProducerRegions()?.();
  const recordOwnSecrets =
    copies !== undefined &&
    copies.size > 0 &&
    regionEvidence?.complete === true &&
    recordHoldsEmbeddedReference(currentResource)
      ? await resolveRecordSecrets(
          { properties: currentResource.properties, attributes: currentResource.attributes },
          (token, own) =>
            resolveDynamicReferences(
              engine.resolver,
              token,
              persistedTokenResolverContext(own, regionEvidence.regions)
            )
        )
      : undefined;
  const embeddedRewrites = [
    ...embeddedPhysicalNameRewrites(updateSecrets),
    ...(recordOwnSecrets === undefined || recordOwnSecrets.size === 0
      ? []
      : embeddedPhysicalNameRewrites(updateSecrets, recordOwnSecrets)),
  ];
  const repairable = [currentProps, currentResource.properties].filter(
    (bag): bag is Record<string, unknown> => bag !== null && typeof bag === 'object'
  );
  const beforeRepairs = { properties: { ...currentResource.properties } };
  const repairedKeys = new Set<string>();
  const repairedTokens = new Set<string>();
  const repairKey = (bag: Record<string, unknown>, key: string, value: unknown): void => {
    for (const token of tokensIn(bag[key])) repairedTokens.add(token);
    bag[key] = value;
    repairedKeys.add(key);
  };
  for (const bag of new Set(repairable)) {
    const masked = maskHeldTexts(bag, parameterCoordinates, engine.noEchoRun.heldReferences.texts);
    for (const key of Object.keys(bag)) {
      if (masked[key] !== bag[key]) repairKey(bag, key, masked[key]);
    }
  }
  for (const bag of new Set(repairable)) {
    for (const key of Object.keys(bag)) {
      const repaired = repairEmbeddedPhysicalNamesTowards(
        repairPhysicalNameCopyLeaves(bag[key], legacyDesired[key], desiredForSkipCheck[key]),
        desiredForSkipCheck[key],
        embeddedRewrites
      );
      if (repaired !== bag[key]) repairKey(bag, key, repaired);
    }
  }
  // Legacy-spelling bags can hold plaintext: compare only, never persist.
  if (overlapRuleAnswered(updateSecrets)) {
    const legacyOverlapBag = withLegacyOverlapScan(updateSecrets, () =>
      maskAtCoordinates(
        redactForState(resolvedProps, {
          provenance: 'template-derived',
          secrets: updateSecrets,
          source: desiredProps,
          generation: 'same-generation',
        }),
        comparisonCoordinates
      )
    );
    const legacyOverlap = legacyReferenceLeavesOnly(legacyOverlapBag) as Record<string, unknown>;
    for (const bag of new Set(repairable)) {
      for (const key of Object.keys(bag)) {
        const repaired = repairPhysicalNameCopyLeaves(
          bag[key],
          legacyOverlap[key],
          desiredForSkipCheck[key]
        );
        if (repaired !== bag[key]) repairKey(bag, key, repaired);
      }
    }
    const pairs = differingStringLeaves(legacyOverlap, desiredForSkipCheck);
    for (const field of ['attributes', 'observedProperties'] as const) {
      const target = currentResource[field];
      if (target === undefined || target === null || pairs.length === 0) continue;
      for (const key of Object.keys(target)) {
        const repaired = replaceWholeLeaves(target[key], pairs);
        if (repaired !== target[key]) target[key] = repaired;
      }
    }
  }
  // The legacy bag can hold plaintext: never persist. A legacy leaf holding a mask is excluded, as
  // it would match a rotated value.
  if (mixedLiteralAnswered(updateSecrets)) {
    const legacyMixed = legacyLeavesWithoutMask(
      withLegacyMixedScan(updateSecrets, () =>
        maskAtCoordinates(
          redactForState(resolvedProps, {
            provenance: 'template-derived',
            secrets: updateSecrets,
            source: desiredProps,
            generation: 'same-generation',
          }),
          comparisonCoordinates
        )
      )
    ) as Record<string, unknown>;
    for (const bag of new Set(repairable)) {
      for (const key of Object.keys(bag)) {
        const repaired = repairPhysicalNameCopyLeaves(
          bag[key],
          legacyMixed[key],
          desiredForSkipCheck[key]
        );
        if (repaired !== bag[key]) repairKey(bag, key, repaired);
      }
    }
    const pairs = differingStringLeaves(legacyMixed, desiredForSkipCheck);
    for (const field of ['attributes', 'observedProperties'] as const) {
      const target = currentResource[field];
      if (target === undefined || target === null || pairs.length === 0) continue;
      for (const key of Object.keys(target)) {
        const repaired = replaceWholeLeaves(target[key], pairs);
        if (repaired !== target[key]) target[key] = repaired;
      }
    }
  }
  const repeatedRepairs = repairRepeatedSecretReads({
    record: currentResource,
    bags: new Set(repairable),
    templateProps: desiredProps,
    resolvedProps,
    desired: desiredForSkipCheck,
    secrets: updateSecrets,
    inputFingerprints: engine.secretsRun.perResourceInputFingerprints.get(logicalId),
    repairKey,
    hold: (key, value) =>
      holdReplayValues(engine.secretsRun.replayHeldValues, logicalId, key, value),
    passedSecrets: new Set(
      [...(engine.options.passedParameterClasses ?? [])].flatMap(([name, cls]) =>
        cls === 'secret' ? [name] : []
      )
    ),
  });
  const literalRewrites = secretRerenderPairs(updateSecrets);
  if (literalRewrites.length > 0) {
    for (const bag of new Set(repairable)) {
      for (const key of Object.keys(bag)) {
        const repaired = repairEmbeddedPhysicalNamesTowards(
          bag[key],
          desiredForSkipCheck[key],
          literalRewrites
        );
        if (repaired !== bag[key]) repairKey(bag, key, repaired);
      }
    }
  }
  if (repairedKeys.size > 0) {
    Object.assign(currentResource, withVersionsOfReplacedText(beforeRepairs, currentResource));
  }
  const splitPieces = settleSplitPieces({
    record: currentResource,
    recorded: currentProps,
    templateProps: desiredProps,
    resolvedProps,
    desired: desiredForSkipCheck,
    secrets: updateSecrets,
    inherited: engine.options.inheritedSecrets,
    inputFingerprints: engine.secretsRun.perResourceInputFingerprints.get(logicalId),
    planned: change.propertyChanges ?? [],
  });
  // Mutate in place: the journal's previousState is a shallow copy of this record.
  const attributes = currentResource.attributes;
  if (attributes !== undefined && attributes !== null && embeddedRewrites.length > 0) {
    for (const key of Object.keys(attributes)) {
      const repaired = replaceEmbeddedPhysicalNameRewrites(attributes[key], embeddedRewrites);
      if (repaired !== attributes[key]) attributes[key] = repaired;
    }
  }
  const allowedSdkUnwired = engine.providerRegistry.getAllowedUnsupportedProperties?.();
  const desiredForSkipCheckAsWritten =
    currentResource.provisionedBy !== 'cc-api' && allowedSdkUnwired
      ? withoutAcceptedSdkUnwiredProperties(
          resourceType,
          desiredForSkipCheck,
          allowedSdkUnwired,
          currentResource.properties
        )
      : desiredForSkipCheck;
  const allowedForRecord = allowedSdkUnwired ?? new Set<string>();
  const createOnlyEvidence = acceptedCreateOnlyDropsOf(currentResource);
  const currentPropsConverted = (
    await convertScalars(resourceType, splitPieces.compared, {
      secretCorpora: deploySecretCorpora(engine, updateSecrets),
    })
  ).properties;
  const recordedConverted =
    currentResource.provisionedBy === 'cc-api'
      ? currentPropsConverted
      : withoutUnwrittenSdkUnwiredProperties(
          resourceType,
          currentPropsConverted,
          desiredForSkipCheck,
          allowedForRecord,
          createOnlyEvidence
        );
  const unmarkedRecord = (noEchoLeavesOf(currentResource)?.length ?? 0) === 0;
  const witnessCanSpeak =
    unmarkedRecord ||
    witnessNormalize(recordedConverted, undefined, desiredForSkipCheckAsWritten).differing.length >
      0;
  const todayAsWritten = witnessCanSpeak
    ? withRecordedTexts(
        redactForState(resolvedProps, {
          provenance: 'template-derived',
          secrets: withoutNoEchoParameterEntries(updateSecrets),
          source: desiredProps,
          generation: 'same-generation',
        }),
        resolvedProps,
        recordedConverted,
        currentResource
      )
    : undefined;
  const witness =
    todayAsWritten === undefined
      ? undefined
      : witnessNormalize(recordedConverted, todayAsWritten, desiredForSkipCheckAsWritten);
  const currentPropsAsWritten =
    witness === undefined ? recordedConverted : (witness.current as Record<string, unknown>);
  const witnessMigrates = unmarkedRecord || (witness?.confirmed.length ?? 0) > 0;
  if (!unmarkedRecord && witness !== undefined && witness.confirmed.length > 0) {
    engine.noEchoRun.witnessConfirmedLeaves.set(
      logicalId,
      witness.confirmed.map((coordinate) => [...coordinate])
    );
  }
  // Previous NoEcho values go in the print-only bag, not updateSecrets, which persisting and
  // deciding readers walk.
  for (const coordinate of witness?.differing ?? []) {
    const desiredAt = valueAtCoordinate(desiredForSkipCheckAsWritten, coordinate);
    // Record both spellings: the provider gets the record as stored ("0042"), not the
    // scalar-converted value (42).
    for (const previous of new Set([
      valueAtCoordinate(recordedConverted, coordinate),
      valueAtCoordinate(currentProps, coordinate),
    ])) {
      recordPreviousNoEchoLeaves(
        secretNameBagFor(engine.secretsRun, logicalId),
        previous,
        scalarLeavesOf(desiredAt),
        updateSecrets,
        !isMaskLeaf(desiredAt)
      );
    }
  }
  const positionalLeavesAt = (
    coordinates: readonly (readonly (string | number)[])[],
    key: string
  ): FreshNoEchoLeaf[] =>
    coordinates
      .filter((coordinate) => coordinate[0] === key)
      .flatMap((coordinate) => {
        const plaintext = valueAtCoordinate(resolvedProps, coordinate);
        return plaintext === undefined || holdsMaskLeaf(plaintext)
          ? []
          : [{ path: coordinate.slice(1), plaintext }];
      });
  const witnessConfirms = (key: string, leaf: FreshNoEchoLeaf): boolean => {
    if (todayAsWritten === undefined) return false;
    const full = [key, ...leaf.path];
    const stored = valueAtCoordinate(recordedConverted, full);
    return (
      stored !== undefined &&
      !holdsMaskLeaf(stored) &&
      keyOrderFreeJson(stored) === keyOrderFreeJson(valueAtCoordinate(todayAsWritten, full))
    );
  };
  const readsMove = (key: string): boolean =>
    readsSentMove(engine, desiredProps[key], noEchoSources?.conditions);
  const unprovenCoordinates = unprovenSecretCoordinates(
    desiredProps,
    resolvedProps,
    desiredForSkipCheck,
    updateSecrets,
    readsMove
  );
  // The same reference, which its producer was sent at another version.
  const readsMovedVersion = Object.keys(desiredProps).some(
    (key) =>
      readsMove(key) &&
      tokenVersionMoved(currentResource, tokensIn(desiredForSkipCheck[key]), updateSecrets)
  );
  /** The record shows the very text, or the source of it with the same versions. */
  const heldAsSent = (key: string, { path, plaintext }: FreshNoEchoLeaf): boolean => {
    if (typeof plaintext !== 'string') return false;
    if (valueAtCoordinate(asRecorded, [key, ...path]) === plaintext) return true;
    const at = JSON.stringify(['properties', key, ...path]);
    const held = maskedSourcesOf(currentResource).find((e) => JSON.stringify(e.path) === at);
    if (held === undefined) return false;
    // Another recipe may give the same text, as a cut that an edit beside it does not reach.
    if (sameText(plaintext, held.source) === true) return true;
    return JSON.stringify(sourceOf(plaintext, updateSecrets)) === JSON.stringify(held.source);
  };
  const otherFreshAt = (key: string): FreshNoEchoLeaf[] => {
    const leaves = freshNoEchoLeafPositions(resolvedProps[key], updateSecrets, 'other');
    for (const leaf of positionalLeavesAt(
      [...attributeCoordinates, ...embeddedCoordinates, ...unprovenCoordinates],
      key
    )) {
      if (!leaves.some((known) => keyOrderFreeJson(known.path) === keyOrderFreeJson(leaf.path))) {
        leaves.push(leaf);
      }
    }
    return leaves.filter((leaf) => !witnessConfirms(key, leaf) && !heldAsSent(key, leaf));
  };
  const pendingParameterLeaves = new Map<string, FreshNoEchoLeaf[]>();
  const onlyThroughProducers = new Set<string>();
  const addParameterLeaf = (key: string, leaf: FreshNoEchoLeaf): void => {
    if (witnessConfirms(key, leaf)) return;
    const list = pendingParameterLeaves.get(key) ?? [];
    if (!list.some((known) => keyOrderFreeJson(known.path) === keyOrderFreeJson(leaf.path))) {
      list.push(leaf);
    }
    pendingParameterLeaves.set(key, list);
  };
  for (const key of Object.keys(resolvedProps)) {
    for (const leaf of positionalLeavesAt(parameterCoordinates, key)) addParameterLeaf(key, leaf);
    for (const leaf of positionalLeavesAt(staleCoordinates, key)) addParameterLeaf(key, leaf);
    for (const leaf of freshNoEchoLeafPositions(resolvedProps[key], updateSecrets, 'parameter')) {
      const covered = parameterCoordinates.some(
        (coordinate) =>
          coordinate[0] === key &&
          coordinate.length - 1 <= leaf.path.length &&
          coordinate.slice(1).every((segment, i) => segment === leaf.path[i])
      );
      if (covered) continue;
      if (!pendingParameterLeaves.has(key)) onlyThroughProducers.add(key);
      addParameterLeaf(key, leaf);
    }
  }
  const witnessCauseAt = (key: string): 'parameter' | 'position' | undefined => {
    let cause: 'parameter' | 'position' | undefined;
    for (const coordinate of witness?.differing ?? []) {
      if (coordinate[0] !== key) continue;
      const rest = coordinate.slice(1);
      const pending = (pendingParameterLeaves.get(key) ?? []).some((leaf) => {
        const shorter = rest.length <= leaf.path.length ? rest : leaf.path;
        const longer = shorter === rest ? leaf.path : rest;
        return shorter.every((segment, i) => segment === longer[i]);
      });
      if (!pending) continue;
      const node = valueAtCoordinate(desiredProps, coordinate);
      const bareRef =
        node !== null &&
        typeof node === 'object' &&
        !Array.isArray(node) &&
        Object.keys(node).length === 1 &&
        typeof (node as Record<string, unknown>)['Ref'] === 'string' &&
        noEchoSources?.parameters.has((node as Record<string, string>)['Ref']!) === true;
      if (bareRef) return 'parameter';
      cause = 'position';
    }
    return cause;
  };
  const warnWitnessReplacement = (key: string): void => {
    const cause = witnessCauseAt(key);
    if (cause === undefined) return;
    engine.logger.warn(
      cause === 'parameter'
        ? safeMsg`${logicalId}.${key} is a create-only property, and a NoEcho parameter's value changed since the last deploy: ${logicalId} is replaced.`
        : safeMsg`${logicalId}.${key} is a create-only property, and the value at its NoEcho position changed since the last deploy: ${logicalId} is replaced.`
    );
  };
  // If a producer was replaced this run, an equal `{{resolve:}}` form can hide a value AWS lacks:
  // send the resource, never skip.
  const rewrittenPaths = readsProducerReplacedThisRun(engine, template, logicalId, stateResources)
    ? redactionRewrittenPaths(resolvedProps, desiredForSkipCheck, comparisonCoordinates)
    : new Set<string>();
  const { moved: provenanceMoved, unchanged: provenanceUnchanged } = await confirmValueMoves(
    readProvenanceMovedPaths({
      record: currentResource,
      templateProperties: desiredProps,
      desiredRedacted: desiredForSkipCheck,
      secrets: updateSecrets,
    }),
    (entry, recordedVersion, servedVersion) =>
      sameValueAtVersions(engine.resolver, entry, recordedVersion, servedVersion, {
        template: template!,
        resources: stateResources,
      })
  );
  for (const path of provenanceMoved.paths) rewrittenPaths.add(path);
  /** Whether a value read from another resource holds a secret at another version than the one sent. */
  const readAtOtherVersion = (key: string): boolean => {
    if (provenanceMoved.paths.has(key)) return true;
    const spelled = new Set(tokensIn(desiredProps[key]));
    const read = [...tokensIn(desiredForSkipCheck[key])].filter((token) => !spelled.has(token));
    return tokenVersionMoved(currentResource, read, updateSecrets);
  };
  for (const path of splitPieces.stale) rewrittenPaths.add(path);
  if (provenanceMoved.paths.size > 0) {
    engine.logger.info(
      safeMsg`${logicalId} is sent: ${[...provenanceMoved.paths].sort().join(', ')} read a secret-derived value at a newer version than ${logicalId} was deployed with (its upstream changed since then)`
    );
  }
  const recordMatchesDesired =
    movedMasked.size === 0 &&
    rewrittenPaths.size === 0 &&
    keyOrderFreeJson(desiredForSkipCheckAsWritten) === keyOrderFreeJson(currentPropsAsWritten);
  // The value is known in this run only because an unchanged child ran: it is what was sent before.
  let suppliesSent: boolean | undefined;
  // A resource that is not sent leaves only the mask to a reader that is.
  const unsentProducersOf = (key: string): Pick<ReadonlySet<string>, 'has'> => {
    const { unchangedChildRuns, unsentProven, unsentUnproven } = engine.secretsRun;
    suppliesSent ??= suppliesSentReader(
      logicalId,
      engine.replacementRun.plan,
      template,
      noEchoSources?.conditions
    );
    return suppliesSent
      ? unchangedChildRuns
      : {
          has: (id) =>
            unchangedChildRuns.has(id) ||
            unsentProven.has(id) ||
            (unsentUnproven.has(id) &&
              !readsPropertyOf(desiredProps[key], id, stateResources[id]?.properties)),
        };
  };
  const readsOnlyUnsent = (key: string): boolean =>
    recordMatchesDesired &&
    readsOnlyUnchangedChildren(
      takenFnIfArms(desiredProps[key], noEchoSources?.conditions ?? {}),
      unsentProducersOf(key),
      engine.replacementRun.plan
    );
  for (const key of onlyThroughProducers) {
    if (readsOnlyUnsent(key)) pendingParameterLeaves.delete(key);
  }
  const suppliesFreshMaskOnlyValue =
    pendingParameterLeaves.size > 0 ||
    Object.keys(resolvedProps).some((key) => otherFreshAt(key).length > 0 && !readsOnlyUnsent(key));
  const unsettledNames = unsettledPropertiesOf(currentResource);
  const movedAsWritten = (key: string): boolean =>
    movedMasked.has(key) ||
    rewrittenPaths.has(key) ||
    keyOrderFreeJson(desiredForSkipCheckAsWritten[key]) !==
      keyOrderFreeJson(currentPropsAsWritten[key]);
  const heldNow = engine.secretsRun.replayHeldValues.get(logicalId);
  engine.secretsRun.writtenMoves.set(
    logicalId,
    Object.keys(currentProps).filter(
      (key) =>
        movedAsWritten(key) ||
        (repeatedRepairs.has(key) &&
          keyOrderFreeJson(heldNow?.get(key)) !== keyOrderFreeJson(resolvedProps[key]))
    )
  );
  const secretKeys = Object.keys(resolvedProps).filter(
    (key) =>
      holdsMaskLeaf(desiredForSkipCheck[key]) ||
      valueMentionsDynamicReference(desiredForSkipCheck[key])
  );
  const unprovenKeys = new Set(
    secretKeys.filter(
      (key) =>
        movedAsWritten(key) || pendingParameterLeaves.has(key) || otherFreshAt(key).length > 0
    )
  );
  /** A public edit sends the whole resource, with a secret rotated since. */
  const versionMoveOf = (key: string, valueProven = false): SecretMove => {
    if (resolved.sentAgain.has(key)) return 'same';
    const stored = desiredForSkipCheck[key];
    const tokens = new Set([
      ...maskedReferenceTokens({ [key]: desiredProps[key] }, { [key]: stored }, updateSecrets),
      ...tokensIn(stored),
    ]);
    if (tokenVersionMoved(currentResource, tokens, updateSecrets)) return 'moved';
    // An older record names no version of a reference it holds as a mask, and none names what a
    // parameter passes.
    const recorded = referenceProvenanceOf(currentResource);
    return holdsMaskLeaf(stored) &&
      ((tokens.size === 0 && !valueProven && readsAnyInput(desiredProps[key])) ||
        [...tokens].some((token) => recorded?.[token]?.versions === undefined))
      ? 'unknown'
      : 'same';
  };
  /** What the secrets of a value did, where it is written another way than the one sent. */
  const rotationOf = (key: string): Promise<SecretMove | undefined> =>
    resolved.rotationOf(
      key,
      keyOrderFreeJson(desiredForSkipCheckAsWritten[key]) !==
        keyOrderFreeJson(currentPropsAsWritten[key]),
      () => versionMoveOf(key)
    );
  const applyAttributeOnlyUpdate = (
    attributeChanges: NonNullable<typeof change.attributeChanges>
  ): void => {
    const attrSummary = attributeChanges
      .map((a) => `${a.attribute}: ${a.oldValue ?? '(unset)'} → ${a.newValue ?? '(unset)'}`)
      .join(', ');
    engine.logger.info(
      safeMsg`  ↻ ${logicalId} (${resourceType}) attribute update: ${attrSummary}`
    );
    stateResources[logicalId] = {
      ...(stateResources[logicalId] ?? currentResource),
      ...extractTemplateAttributes(template, logicalId),
    };
    if (counts) counts.updated++;
    if (progress) progress.current++;
    const attrPrefix = progress ? `[${progress.current}/${progress.total}] ` : '  ';
    renderer.removeTask(logicalId);
    engine.logger.info(
      safeMsg`${attrPrefix}${formatResourceLine('updated', logicalId, resourceType, 'updated (metadata)')}`
    );
  };
  const schemaCreateOnly =
    pendingParameterLeaves.size === 0 && parameterCoordinates.length === 0
      ? []
      : await getCreateOnlyPropertyPaths(resourceType).catch(
          () => [] as ReadonlyArray<readonly string[]>
        );
  const echoCandidates = echoFidelityCandidates(
    parameterCoordinates,
    resolvedProps,
    schemaCreateOnly
  );
  // Hand the provider the record, never the resolved bag; mask NoEcho coordinates so an echoing
  // provider cannot return stored plaintext.
  const readbackRecord =
    witnessMigrates && parameterCoordinates.length > 0
      ? {
          ...currentResource,
          properties: maskAtCoordinates(currentResource.properties, parameterCoordinates),
        }
      : currentResource;
  let readback: Promise<FreshNoEchoReadback> | undefined;
  const readOnce = (): Promise<FreshNoEchoReadback> =>
    (readback ??= readReaderForFreshNoEchoCeiling(
      engine.maskingDeps(),
      logicalId,
      readbackRecord,
      updateSecrets
    ).then((read) => {
      noteNoEchoExactEchoes(
        engine.noEchoRun,
        logicalId,
        currentResource.physicalId,
        read,
        readbackRecord.properties,
        echoCandidates,
        'add'
      );
      return read;
    }));
  const exactEchoCoordinates = new Set(
    (noEchoExactEchoLeavesOf(currentResource) ?? []).map((c) => JSON.stringify(c))
  );
  const provenChangedAt = (key: string, read: FreshNoEchoReadback | undefined): boolean => {
    if (exactEchoCoordinates.size === 0 || read === undefined || 'failure' in read) return false;
    return (pendingParameterLeaves.get(key) ?? []).some((leaf) => {
      const full = [key, ...leaf.path];
      if (!exactEchoCoordinates.has(JSON.stringify(full))) return false;
      const [candidate] = echoFidelityCandidates([full], resolvedProps, schemaCreateOnly);
      return (
        candidate !== undefined &&
        provesEchoChangeAt(read.live, readbackRecord.properties, candidate)
      );
    });
  };
  // Drop a diff row the repair made moot, else a stale replacement runs; not after a secret
  // rotation, where equality says nothing about AWS.
  if (
    !resolved.typeChanged &&
    repairedKeys.size > 0 &&
    change.propertyChanges !== undefined &&
    !tokenVersionMoved(currentResource, repairedTokens, updateSecrets)
  ) {
    change.propertyChanges = change.propertyChanges.filter(
      (pc) =>
        !(
          repairedKeys.has(pc.path) &&
          !movedAsWritten(pc.path) &&
          !unsettledNames.has(pc.path) &&
          isPlainTemplateDiffRow(pc)
        )
    );
  }
  return {
    splitPieces,
    desiredForSkipCheck,
    keptMasks,
    desiredForSkipCheckAsWritten,
    readsMovedVersion,
    readAtOtherVersion,
    allowedForRecord,
    createOnlyEvidence,
    witness,
    currentPropsAsWritten,
    witnessMigrates,
    otherFreshAt,
    pendingParameterLeaves,
    warnWitnessReplacement,
    suppliesFreshMaskOnlyValue,
    provenanceUnchanged,
    recordMatchesDesired,
    unprovenKeys,
    secretKeys,
    versionMoveOf,
    rotationOf,
    repairedRepeats: repeatedRepairs.size > 0,
    /** An older cdkd stored a hidden parameter in the clear, and so may the records of the child. */
    childHoldsClearText:
      resourceType === 'AWS::CloudFormation::Stack' &&
      holdsHiddenText(
        desiredForSkipCheck['Parameters'],
        resolvedProps['Parameters'],
        asRecorded?.['Parameters']
      ),
    newlyHidden: Object.keys(asRecorded ?? {}).filter(
      (key) => holdsMaskLeaf(desiredForSkipCheck[key]) && !holdsMaskLeaf(asRecorded[key])
    ),
    unsettledNames,
    movedAsWritten,
    applyAttributeOnlyUpdate,
    schemaCreateOnly,
    echoCandidates,
    readOnce,
    provenChangedAt,
  };
}

export type ComparedUpdate = Awaited<ReturnType<typeof compareWithRecord>>;
