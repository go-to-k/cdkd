import { withRecordedNameCase } from '../../provisioning/stored-name.js';
import { isPublicParameter } from '../../deployment/recreate-target-readers.js';
import { plannableNameParameter, visitComputedGetAtts } from '../getatt-attribute-names.js';
import { getAttRefsForPromotion } from './in-place-promotion.js';
import { heldVersionSources, holdVersions } from '../../deployment/same-content-versions.js';
import {
  holdsMaskLeaf,
  mentionsMask,
  valueMentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import { markUnmeasuredMoves, replacingByRow } from './unmeasured-moves.js';
import { markUpdatePolicyReplacements } from './update-policy-replacement.js';
import { keepOnlineReshardingInPlace } from './elasticache-online-resharding.js';
import { keepVersionUpgradeInPlace } from './version-upgrade-policy.js';
import { markImmutableTypeReplacements } from './immutable-type-replacement.js';
import {
  dropSupersededProviderReplacements,
  providerReplacementReason,
} from './provider-replacement.js';
import type {
  StackState,
  ResourceChange,
  PropertyChange,
  PrefixRenameDirection,
} from '../../types/state.js';
import { acceptedCreateOnlyDropsOf } from '../../types/state.js';
import {
  withoutAcceptedSdkUnwiredProperties,
  withoutUnwrittenSdkUnwiredProperties,
} from '../../provisioning/property-coverage.js';
import {
  refuseMalformedResourceEntriesForDeploy,
  refuseMalformedResourceProperties,
} from '../../state/malformed-resources-bag.js';
import {
  inputFingerprinter,
  maskedPropertyFingerprintsOf,
  movedMaskedProperties,
  publicReferencesMoved,
  maskedSpelledFingerprintsFor,
  unrecordedReferencesNote,
  spelledReferencesVerdict,
  type InputFingerprinter,
  type UnverifiedPassedSecret,
} from '../../deployment/masked-property-fingerprints.js';
import type { MaskerFn } from '../../provisioning/masked-retry-logger.js';
import { displayStackName, safeMsg } from '../../utils/display-safe.js';
import type { LockRecoveryContext } from '../../state/lock-contention-message.js';
import { injectiveKey } from '../../state/record-keys.js';
import { unsettledPropertiesOf } from '../../state/unsettled-properties.js';
import { withoutChildRecordMark } from '../../state/nested-child-record.js';
import type { ReadProvenanceSources } from '../read-provenance-promotion.js';
import { DiffCalculator } from '../diff-calculator.js';
import { wouldReturnToSdkProvider } from '../../provisioning/provider-registry.js';
import {
  generatedNameInScope,
  withoutEmptyNestedName,
  withStackScope,
} from '../../provisioning/resource-name.js';
import { nameScopeOf } from '../../state/name-generation.js';
import { stackInstanceIdOf } from '../../state/stack-instance-id.js';
import { convertScalars, type DiffScalarConversion } from '../../deployment/scalar-coerce.js';
import { markLegacyHandleHeals } from './legacy-handle-heal.js';
import { markPrefixRenames } from './prefix-rename.js';
import { markProvisionalSwitchOffs } from './provisional-switch-off.js';
import { siblingMovedOwners } from './sibling-moved-attrs.js';
import {
  holdsStaleNoEchoLeafAt,
  maskUnchangedOutputReads,
  maskUnmovedRedactionMasks,
  reportUnverifiedPassedSecrets,
  unmovedMaskedTextKeys,
  settleSecretPieces,
  withSettledPieces,
  type MaskedDiffInputs,
} from './redaction-masks.js';
import {
  type IntrinsicResolveFn,
  type CanonicalizePropertiesFn,
  type NoEchoCompareFn,
  siblingsOf,
} from './shared.js';

/** Finds the attribute name a parameter holds. An unusable value leaves the name unknown. */
async function attributeNameLookup(
  template: CloudFormationTemplate,
  resolveFn: IntrinsicResolveFn | undefined,
  withheld: ReadonlySet<string> | undefined
): Promise<(name: unknown) => string | undefined> {
  const names = new Map<string, string>();
  const wanted = new Set<string>();
  visitComputedGetAtts(template.Resources, (_ownerId, name) => {
    const parameter = plannableNameParameter(name, template, withheld);
    if (parameter !== undefined) wanted.add(parameter);
  });
  for (const parameter of resolveFn === undefined ? [] : wanted) {
    const value = await resolveFn!({ Ref: parameter }).catch(() => undefined);
    if (typeof value !== 'string' || value === '') continue;
    if (mentionsMask(value) || valueMentionsDynamicReference(value)) continue;
    names.set(parameter, value);
  }
  return (name) => {
    const parameter = plannableNameParameter(name, template, withheld);
    return parameter === undefined ? undefined : names.get(parameter);
  };
}

export async function calculateDiff(
  this: DiffCalculator,
  currentState: StackState,
  desiredTemplate: CloudFormationTemplate,
  resolveFn?: IntrinsicResolveFn,
  canonicalizeProperties?: CanonicalizePropertiesFn,
  allowedUnsupportedProperties?: ReadonlySet<string>,
  freshParameters?: ReadonlySet<string>,
  /**
   * `maskForLog` masks only the log line; returned changes stay unmasked because the engine
   * provisions from them.
   */
  maskForLog?: MaskerFn,
  recreateTargets?: ReadonlySet<string>,
  maskedInputs?: MaskedDiffInputs,
  refusalRecovery?: LockRecoveryContext,
  noEchoCompare?: NoEchoCompareFn,
  readProvenance?: ReadProvenanceSources,
  forcedNestedChildRuns?: ReadonlySet<string>,
  updatePolicy?: boolean,
  prefixRenames?: ReadonlyMap<string, PrefixRenameDirection>,
  scalarConversion?: DiffScalarConversion,
  /** Parameters a parent feeds from NoEcho values, for a caller that passes no `freshParameters`. */
  withheldNames?: ReadonlySet<string>,
  /** Logical ids `--pin-cc-api` keeps on Cloud Control for this deploy. */
  pinnedToCcApi?: ReadonlySet<string>
): Promise<Map<string, ResourceChange>> {
  const changes = new Map<string, ResourceChange>();

  // Refuse, never repair: a malformed bag can REPLACE the live resource. Pass no identity: the
  // record's stackName/region are untrusted.
  refuseMalformedResourceEntriesForDeploy(currentState, undefined, undefined, refusalRecovery);
  refuseMalformedResourceProperties(currentState, undefined, undefined, refusalRecovery);

  const currentResources = currentState.resources;
  const desiredResources = desiredTemplate.Resources;

  this.logger.debug('Calculating diff...');
  this.logger.debug(`Current resources: ${Object.keys(currentResources).length}`);
  this.logger.debug(`Desired resources: ${Object.keys(desiredResources).length}`);

  const processedLogicalIds = new Set<string>();
  const versionSources = heldVersionSources(currentResources);

  const nameOf = await attributeNameLookup(
    desiredTemplate,
    resolveFn,
    new Set([...(freshParameters ?? []), ...(withheldNames ?? [])])
  );
  const rawGetAttRefs = new Map<string, Map<string, Map<string, Set<string>>>>();
  for (const [logicalId, desiredResource] of Object.entries(desiredResources)) {
    if (desiredResource.Type === 'AWS::CDK::Metadata') continue;
    const perProp = new Map<string, Map<string, Set<string>>>();
    for (const [propKey, propValue] of Object.entries(desiredResource.Properties ?? {})) {
      const refs = getAttRefsForPromotion(propValue, nameOf);
      if (refs.size > 0) perProp.set(propKey, refs);
    }
    if (perProp.size > 0) rawGetAttRefs.set(logicalId, perProp);
  }

  const unrecordedSpelled: Array<{
    logicalId: string;
    keys: string[];
    shown: ReadonlySet<string>;
    /** Verified, or warned of, by the value a parent passed. */
    passed: ReadonlySet<string>;
    fingerprinter: InputFingerprinter;
  }> = [];
  for (const [logicalId, desiredResource] of Object.entries(desiredResources)) {
    if (desiredResource.Type === 'AWS::CDK::Metadata') {
      this.logger.debug(`Skipping metadata resource: ${logicalId}`);
      processedLogicalIds.add(logicalId);
      continue;
    }

    processedLogicalIds.add(logicalId);

    const currentResource = currentResources[logicalId];

    if (!currentResource) {
      changes.set(logicalId, {
        logicalId,
        changeType: 'CREATE',
        resourceType: desiredResource.Type,
        desiredProperties: desiredResource.Properties || {},
      });
      this.logger.debug(`CREATE: ${logicalId} (${desiredResource.Type})`);
    } else if (currentResource.resourceType !== desiredResource.Type) {
      const propertyChanges: PropertyChange[] = [
        {
          path: 'Type',
          oldValue: currentResource.resourceType,
          newValue: desiredResource.Type,
          requiresReplacement: true,
        },
      ];

      changes.set(logicalId, {
        logicalId,
        changeType: 'UPDATE',
        resourceType: desiredResource.Type,
        currentProperties: currentResource.properties,
        desiredProperties: desiredResource.Properties || {},
        propertyChanges,
      });
      this.logger.debug(
        `UPDATE (Type change): ${logicalId} (from ${currentResource.resourceType} to ${desiredResource.Type})`
      );
    } else {
      const rawDesiredProps = desiredResource.Properties || {};
      const incomplete = new Set<string>();
      const unmovedKeys = unmovedMaskedTextKeys(currentResource, rawDesiredProps);
      const recordedForCompare = (
        await convertScalars(
          desiredResource.Type,
          withoutChildRecordMark(currentResource.resourceType, currentResource.properties),
          {
            ...(scalarConversion?.secretCorpora && {
              secretCorpora: scalarConversion.secretCorpora,
            }),
          }
        )
      ).properties;
      const sdkRouted = currentResource.provisionedBy !== 'cc-api';
      const sidesOf = async (resolvedProps: Record<string, unknown>) => {
        // Convert BOTH sides, or an older record's "5" on an integer member plans an update or even
        // a replacement.
        const resolvedDesiredProps = (
          await convertScalars(desiredResource.Type, resolvedProps, {
            ...(scalarConversion?.secretCorpora && {
              secretCorpora: scalarConversion.secretCorpora,
            }),
            ...(scalarConversion?.parameterText && {
              numberParameters: {
                template: rawDesiredProps,
                text: scalarConversion.parameterText,
                ...(scalarConversion.conditions && { conditions: scalarConversion.conditions }),
                given: scalarConversion.given,
              },
            }),
          })
        ).properties;
        // Narrow both sides (not cc-api records), or dropped keys read as removed. SDK-unwired:
        // record drops all but accepted create-only keys, desired only accepted.
        const desiredAfterDrops = withoutEmptyNestedName(
          desiredResource.Type,
          sdkRouted && allowedUnsupportedProperties
            ? withoutAcceptedSdkUnwiredProperties(
                desiredResource.Type,
                resolvedDesiredProps,
                allowedUnsupportedProperties,
                recordedForCompare
              )
            : resolvedDesiredProps
        );
        const currentAfterDrops = withoutEmptyNestedName(
          desiredResource.Type,
          sdkRouted
            ? withoutUnwrittenSdkUnwiredProperties(
                desiredResource.Type,
                recordedForCompare,
                resolvedDesiredProps,
                allowedUnsupportedProperties ?? new Set<string>(),
                acceptedCreateOnlyDropsOf(currentResource)
              )
            : recordedForCompare
        );
        // Cloud Control sends and records the bag unfolded, so a record staying there compares unfolded.
        const staysOnCloudControl =
          !sdkRouted &&
          !wouldReturnToSdkProvider({
            resourceType: desiredResource.Type,
            desiredProperties: resolvedDesiredProps,
            previousProperties: currentResource.properties,
            allowedUnsupportedProperties,
            forceCcApi: pinnedToCcApi?.has(logicalId) === true,
          });
        const currentPropsForCompare =
          canonicalizeProperties && sdkRouted
            ? canonicalizeProperties(desiredResource.Type, currentAfterDrops)
            : currentAfterDrops;
        const desiredPropsForCompare = withRecordedNameCase(
          desiredResource.Type,
          currentPropsForCompare,
          canonicalizeProperties && !staysOnCloudControl
            ? canonicalizeProperties(desiredResource.Type, desiredAfterDrops)
            : desiredAfterDrops
        );
        const noEchoCompared = noEchoCompare?.({
          logicalId,
          resourceType: desiredResource.Type,
          templateProperties: rawDesiredProps,
          desired: desiredPropsForCompare,
          current: currentPropsForCompare,
        });
        return {
          resolvedDesiredProps,
          desiredAfterDrops,
          currentAfterDrops,
          desiredPropsForCompare,
          currentPropsForCompare,
          noEchoCompared,
        };
      };
      const resolvedProps = resolveFn
        ? await holdVersions(
            rawDesiredProps,
            await this.resolveBestEffort(rawDesiredProps, resolveFn, {
              keys: unmovedKeys,
              members: maskedInputs?.members,
              incomplete,
            }),
            currentResource.properties,
            versionSources,
            resolveFn
          )
        : rawDesiredProps;
      const {
        desiredAfterDrops,
        currentAfterDrops,
        desiredPropsForCompare,
        currentPropsForCompare,
        noEchoCompared,
        ...sides
      } = await sidesOf(resolvedProps);
      let resolvedDesiredProps = sides.resolvedDesiredProps;

      // Warn only on a key-dropping narrowing: an in-place value rewrite is still sent to AWS.
      const droppedKeys = canonicalizeProperties
        ? Object.keys(desiredAfterDrops).filter(
            (key) => !Object.hasOwn(desiredPropsForCompare, key)
          )
        : [];
      if (droppedKeys.length > 0) {
        this.logger.warn(
          `${logicalId} (${desiredResource.Type}): part of the declared properties cannot be ` +
            `sent as declared and is ignored when comparing against deployed state — the ` +
            `provider narrows them (${droppedKeys.join(', ')}). Fix the template to declare ` +
            `only what the resource supports; until then changes to the ignored keys have ` +
            `no effect.`
        );
      } else if (
        canonicalizeProperties &&
        !this.valuesEqual(desiredPropsForCompare, desiredAfterDrops)
      ) {
        this.logger.debug(
          `${logicalId} (${desiredResource.Type}): the provider normalizes part of the ` +
            `declared properties before sending them; the comparison uses the normalized ` +
            `form. Nothing is dropped.`
        );
      }

      const currentCompared = noEchoCompared?.current ?? currentPropsForCompare;
      const desiredMasked = noEchoCompared?.desired ?? desiredPropsForCompare;
      const maskedFingerprinter =
        maskedInputs?.sources && inputFingerprinter(rawDesiredProps, maskedInputs.sources);
      const nestedSources = maskedInputs?.nestedSources;
      const maskWhole = async (
        desired: Record<string, unknown>
      ): Promise<Record<string, unknown>> =>
        maskUnmovedRedactionMasks(
          currentResource,
          rawDesiredProps,
          currentCompared,
          nestedSources === undefined
            ? desired
            : await maskUnchangedOutputReads(
                currentResource,
                rawDesiredProps,
                currentCompared,
                desired,
                inputFingerprinter(rawDesiredProps, nestedSources),
                maskedInputs!
              ),
          maskedFingerprinter,
          maskedInputs?.publicReferences,
          (key) =>
            this.logger.warn(
              safeMsg`${logicalId}: ${key} is recorded masked and reads an input cdkd keeps as written or cannot resolve here, so it cannot be proven unchanged and is treated as unchanged. No replacement is planned over it.`
            )
        );
      let desiredCompared: Record<string, unknown>;
      if (unmovedKeys.size === 0) {
        desiredCompared = await maskWhole(desiredMasked);
      } else {
        const settled = await settleSecretPieces(
          currentResource,
          rawDesiredProps,
          currentCompared,
          desiredMasked,
          maskedFingerprinter,
          maskedInputs?.publicReferences,
          [...unmovedKeys].filter(
            (key) =>
              this.valuesEqual(desiredPropsForCompare[key], desiredAfterDrops[key]) &&
              this.valuesEqual(currentPropsForCompare[key], currentAfterDrops[key])
          )
        );
        let whole = desiredMasked;
        if (incomplete.size > 0 && maskedInputs?.members !== undefined) {
          const asWritten = await sidesOf({
            ...resolvedProps,
            ...Object.fromEntries([...incomplete].map((key) => [key, rawDesiredProps[key]])),
          });
          resolvedDesiredProps = asWritten.resolvedDesiredProps;
          whole = asWritten.noEchoCompared?.desired ?? asWritten.desiredPropsForCompare;
        }
        whole = { ...whole };
        for (const key of unmovedKeys) {
          if (Object.hasOwn(whole, key) && this.valuesEqual(settled[key], currentCompared[key])) {
            whole[key] = currentCompared[key];
          }
        }
        desiredCompared = withSettledPieces(
          currentCompared,
          { before: whole, after: await maskWhole(whole) },
          settled,
          unmovedKeys
        );
      }
      // Called only by a rule that reads it: a malformed name generation must not fail every diff.
      const identity = {
        physicalId: currentResource.physicalId,
        observed: currentResource.observedProperties,
        generatedName: () =>
          withStackScope(
            nameScopeOf(
              currentState.stackName,
              stackInstanceIdOf(currentState, displayStackName(currentState.stackName)),
              currentState
            ),
            () => generatedNameInScope(desiredResource.Type, logicalId)
          ),
      };
      const propertyChanges = await this.compareProperties(
        desiredResource.Type,
        currentCompared,
        desiredCompared,
        maskForLog,
        identity
      );
      markProvisionalSwitchOffs(
        desiredResource.Type,
        propertyChanges,
        rawDesiredProps,
        desiredTemplate,
        scalarConversion?.conditions
      );
      const reported = new Set(propertyChanges.map((pc) => pc.path));
      const rebaselined: Array<[string, string]> = [];
      const unverified: Array<[string, UnverifiedPassedSecret | 'none']> = [];
      const moved = await movedMaskedProperties(
        currentResource,
        rawDesiredProps,
        maskedFingerprinter,
        maskedInputs?.rebaselined &&
          ((key, fingerprint) => {
            // A `NoEcho` leaf whose source is gone is decided by the deploy's readback, never
            // re-baselined unsent.
            if (
              holdsStaleNoEchoLeafAt(
                currentResource,
                key,
                noEchoCompared?.desired ?? desiredPropsForCompare
              )
            )
              return;
            rebaselined.push([key, fingerprint]);
          }),
        (key, verdict) => {
          if (maskedInputs?.reportedKeys?.has(injectiveKey(logicalId, key)) === true) return;
          unverified.push([key, verdict]);
        }
      );
      if (rebaselined.length > 0) {
        maskedInputs!.rebaselined!.set(logicalId, Object.fromEntries(rebaselined));
      }
      const unrecorded: string[] = [];
      const passed = new Set<string>();
      if (maskedInputs !== undefined) {
        const recordedProps = (currentResource.properties ?? {}) as Record<string, unknown>;
        for (const key of maskedPropertyFingerprintsOf(currentResource).keys()) {
          if (moved.includes(key) || !Object.hasOwn(rawDesiredProps, key)) continue;
          if (!Object.hasOwn(recordedProps, key) || !holdsMaskLeaf(recordedProps[key])) continue;
          if (
            (maskedInputs.sources !== undefined &&
              (await publicReferencesMoved(
                currentResource,
                key,
                rawDesiredProps[key],
                maskedInputs.publicReferences,
                maskedFingerprinter
              ))) ||
            (await maskedInputs.readsMovedOutput?.(rawDesiredProps[key])) === true ||
            (await maskedInputs.readsOtherInputs?.(currentResource, key, rawDesiredProps)) === true
          ) {
            moved.push(key);
            continue;
          }
          const spelled = await spelledReferencesVerdict(
            currentResource,
            key,
            maskedFingerprinter || undefined
          );
          if (spelled === 'moved') moved.push(key);
          if (spelled !== 'unrecorded') continue;
          unrecorded.push(key);
          if (maskedFingerprinter && (await maskedFingerprinter.passedSecretBinding(key))) {
            passed.add(key);
          }
        }
      }
      await reportUnverifiedPassedSecrets({
        logicalId,
        record: currentResource,
        // One the texts show moved is sent.
        unverified: unverified.filter(([key]) => !moved.includes(key)),
        fingerprinter: maskedFingerprinter,
        backfills: maskedInputs?.passedSecretBackfills,
        rebaselined: new Map(rebaselined),
        warn: (message) => this.logger.warn(message),
      });
      if (unrecorded.length > 0 && maskedFingerprinter) {
        unrecordedSpelled.push({
          logicalId,
          keys: unrecorded,
          shown: reported,
          passed,
          fingerprinter: maskedFingerprinter,
        });
      }
      for (const key of moved) {
        if (reported.has(key)) continue;
        if (!Object.hasOwn(currentCompared, key)) continue;
        if (!Object.hasOwn(desiredCompared, key)) continue;
        const oldValue = currentCompared[key];
        const newValue = desiredCompared[key];
        propertyChanges.push({
          path: key,
          oldValue,
          newValue,
          requiresReplacement: await this.maskedEditRequiresReplacement(
            desiredResource.Type,
            key,
            oldValue,
            newValue,
            {
              oldProperties: currentCompared,
              newProperties: desiredCompared,
              ...identity,
            }
          ),
          maskedExpressionChanged: true,
        });
        this.logger.debug(
          safeMsg`${logicalId}: ${key} is recorded masked and its template expression or a resolved input changed`
        );
      }
      for (const key of noEchoCompared?.rechecked ?? []) {
        if (reported.has(key) || moved.includes(key)) continue;
        if (!Object.hasOwn(currentCompared, key) || !Object.hasOwn(desiredCompared, key)) continue;
        const oldValue = currentCompared[key];
        const newValue = desiredCompared[key];
        propertyChanges.push({
          path: key,
          oldValue,
          newValue,
          // A create-only key takes the deploy's readback ceiling, never an in-place update.
          requiresReplacement: await this.maskedEditRequiresReplacement(
            desiredResource.Type,
            key,
            oldValue,
            newValue,
            { oldProperties: currentCompared, newProperties: desiredCompared, ...identity }
          ),
          noEchoPromoted: true,
        });
      }
      // A key left unsettled by a failed update may hold either value in AWS, so re-send it even
      // if template and record agree.
      const listed = new Map(propertyChanges.map((pc) => [pc.path, pc]));
      for (const key of unsettledPropertiesOf(currentResource)) {
        const change = listed.get(key);
        if (change !== undefined) {
          change.awsUncertain = true;
          continue;
        }
        propertyChanges.push({
          path: key,
          oldValue: currentCompared[key],
          newValue: desiredCompared[key],
          requiresReplacement: false,
          unsettled: true,
        });
        this.logger.debug(
          safeMsg`${logicalId}: ${key} is unsettled after a failed update and is sent again`
        );
      }

      const attributeChanges = this.compareAttributes(currentResource, desiredResource);

      if (propertyChanges.length > 0 || attributeChanges.length > 0) {
        const providerReplacement =
          propertyChanges.length > 0
            ? providerReplacementReason(
                desiredResource.Type,
                recordedForCompare === currentResource.properties
                  ? currentResource
                  : { ...currentResource, properties: recordedForCompare },
                resolvedDesiredProps
              )
            : undefined;
        changes.set(logicalId, {
          logicalId,
          changeType: 'UPDATE',
          resourceType: desiredResource.Type,
          currentProperties: currentResource.properties,
          desiredProperties: rawDesiredProps,
          propertyChanges,
          ...(attributeChanges.length > 0 && { attributeChanges }),
          ...(providerReplacement !== undefined && { providerReplacement }),
        });
        this.logger.debug(
          `UPDATE: ${logicalId} (${propertyChanges.length} property changes, ${attributeChanges.length} attribute changes)`
        );
      } else {
        changes.set(logicalId, {
          logicalId,
          changeType: 'NO_CHANGE',
          resourceType: desiredResource.Type,
          currentProperties: currentResource.properties,
          desiredProperties: rawDesiredProps,
        });
        this.logger.debug(`NO_CHANGE: ${logicalId}`);
      }
    }
  }

  for (const [logicalId, currentResource] of Object.entries(currentResources)) {
    if (!processedLogicalIds.has(logicalId)) {
      changes.set(logicalId, {
        logicalId,
        changeType: 'DELETE',
        resourceType: currentResource.resourceType,
        currentProperties: currentResource.properties,
      });
      this.logger.debug(`DELETE: ${logicalId} (${currentResource.resourceType})`);
    }
  }

  for (const logicalId of forcedNestedChildRuns ?? []) {
    const change = changes.get(logicalId);
    if (change?.resourceType !== 'AWS::CloudFormation::Stack') continue;
    if (change.changeType === 'NO_CHANGE') {
      change.changeType = 'UPDATE';
      change.propertyChanges = [];
    }
    if (change.changeType === 'UPDATE') change.nestedChildHeal = true;
  }

  const forcedReplacements = new Set<string>();
  for (const logicalId of recreateTargets ?? []) {
    const changeType = changes.get(logicalId)?.changeType;
    if (changeType === 'NO_CHANGE' || changeType === 'UPDATE') forcedReplacements.add(logicalId);
  }
  for (const logicalId of markLegacyHandleHeals(changes, currentResources, desiredTemplate, (v) =>
    this.parser.extractReferences(v)
  )) {
    forcedReplacements.add(logicalId);
  }
  const prefixRenamed = new Set<string>();
  const markRenames = (): boolean => {
    const added = markPrefixRenames(changes, currentResources, prefixRenames, prefixRenamed);
    for (const logicalId of added) forcedReplacements.add(logicalId);
    return added.length > 0;
  };
  const markImmutableTypes = (): boolean => {
    const added = markImmutableTypeReplacements(changes, currentResources);
    for (const logicalId of added) forcedReplacements.add(logicalId);
    return added.length > 0;
  };
  markRenames();
  markImmutableTypes();

  // Read-provenance runs once, before the fixpoint; loop because an in-place promotion can seed
  // further promotions and replacements.
  const provenanceChanges = await this.promoteReadProvenanceDependents(
    changes,
    currentState,
    desiredTemplate,
    readProvenance
  );
  const syntheticCreateOnlyPaths = await this.loadSyntheticCreateOnlyPaths(
    changes,
    desiredTemplate,
    rawGetAttRefs,
    freshParameters,
    forcedReplacements,
    (moverIds) => siblingMovedOwners(desiredTemplate, currentState, moverIds)
  );
  for (const { change, pc, upstreams } of provenanceChanges) {
    Object.assign(
      pc,
      this.syntheticCeiling(
        change.resourceType,
        pc.path,
        syntheticCreateOnlyPaths,
        {
          value: desiredTemplate.Resources[change.logicalId]?.Properties?.[pc.path],
          upstreams,
          typeOf: (logicalId) => desiredTemplate.Resources[logicalId]?.Type,
          isPublicParameter: (id) => isPublicParameter(desiredTemplate, id),
        },
        siblingsOf(change)
      )
    );
  }
  // Both keep-in-place calls must run before the replacement passes, or readers get promoted.
  keepOnlineReshardingInPlace(changes, desiredTemplate);
  keepVersionUpgradeInPlace(changes, desiredTemplate);
  const settle = (unmeasured: boolean): void => {
    do {
      do {
        if (updatePolicy === true) {
          markUpdatePolicyReplacements(changes, desiredTemplate);
        }
        this.promoteReplacementDependents(
          changes,
          desiredTemplate,
          syntheticCreateOnlyPaths,
          forcedReplacements,
          scalarConversion?.conditions
        );
      } while (
        [
          this.promoteInPlaceAttributeDependents(
            changes,
            desiredTemplate,
            rawGetAttRefs,
            syntheticCreateOnlyPaths,
            freshParameters,
            (logicalId) =>
              Object.hasOwn(currentState.resources, logicalId)
                ? currentState.resources[logicalId]?.attributes
                : undefined,
            (logicalId) => forcedReplacements.has(logicalId),
            scalarConversion?.conditions,
            unmeasured
          ),
          this.promoteSiblingMovedAttributeDependents(
            changes,
            desiredTemplate,
            rawGetAttRefs,
            syntheticCreateOnlyPaths,
            currentState,
            scalarConversion?.conditions
          ),
        ].includes(true)
      );
    } while ([markRenames(), markImmutableTypes()].includes(true));
  };
  settle(false);
  // The export guard must be able to tell what only an unmeasured move brings into the plan.
  const settledRows = replacingByRow(changes);
  settle(true);
  markUnmeasuredMoves(changes, settledRows);
  // Must follow the replacement passes: a resource replaced anyway is not marked.
  dropSupersededProviderReplacements(changes);

  for (const { logicalId, keys, shown, passed, fingerprinter } of unrecordedSpelled) {
    const change = changes.get(logicalId);
    const updated =
      forcedReplacements.has(logicalId) ||
      (change?.propertyChanges?.length ?? 0) > 0 ||
      change?.providerReplacement !== undefined ||
      change?.nestedChildHeal === true;
    for (const key of keys) {
      if (passed.has(key)) continue;
      if (maskedInputs?.reportedKeys?.has(injectiveKey(logicalId, key)) === true) continue;
      const pending = updated ? maskedInputs?.pendingNotes : undefined;
      pending?.set(logicalId, new Map(pending.get(logicalId)).set(key, shown.has(key)));
      if (shown.has(key) || pending !== undefined) continue;
      this.logger.warn(unrecordedReferencesNote(logicalId, key, updated));
    }
    // Stamped before a planned update is sent, the entry would claim the new secret if AWS refuses.
    if (updated) continue;
    maskedInputs?.spelledBackfills?.set(
      logicalId,
      await maskedSpelledFingerprintsFor(keys, fingerprinter)
    );
  }

  const summary = this.getSummary(changes);
  this.logger.debug(
    `Diff calculated: ${summary.create} CREATE, ${summary.update} UPDATE, ${summary.delete} DELETE, ${summary.noChange} NO_CHANGE`
  );

  return changes;
}
