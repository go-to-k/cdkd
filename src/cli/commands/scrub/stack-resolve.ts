import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { withSharedDrainBudget } from '../../../deployment/drain-budget.js';
import type { AbandonedResolution } from '../../../deployment/intrinsic-function-resolver.js';
import {
  shareLogOnlyValues,
  maskSecretsInText,
  recordNestedStackParameterExpressions,
  readsNoEchoSource,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import {
  recordedOutputReferenceRegions,
  recordedReferenceRegions,
} from '../../../deployment/reference-provenance-record.js';
import { isUnresolvedValue, templateUsesSub } from '../../../analyzer/outputs-diff.js';
import {
  carriedExportAliasExposure,
  isExportAliasCollision,
} from '../../../deployment/outputs-export-alias.js';
import { isReadableBag } from '../../../state/malformed-resources-bag.js';
import { NESTED_STACK_TYPE } from './nested.js';
import { knownExportNamesOf } from './outputs.js';
import { pinCrossRegionSecrets } from './cross-region.js';
import {
  cutParametersFedBy,
  markRowCutParameters,
} from '../../../deployment/secret-redaction/cut-parameter-scope.js';
import { recordResolvedUnit } from './twin-references.js';
import { isOutputSuppressed, RESOLVER_DISPATCH_KEYS } from './cross-stack-refusals.js';
import {
  isRegionAmbiguousRefusal,
  isNamelessDynamicReferenceFailure,
  maskedIdent,
  crossStackReadOrigin,
  abandonedScanWarning,
  abandonedScanStackNote,
  abandonedScanVerdict,
  foldAbandonedUnitVerdict,
} from './abandoned-scan.js';
import { SharedEntriesSecrets } from './shared-entries-secrets.js';
import { exportNameText } from '../../../deployment/intrinsic-resolver/number-text.js';
import { isSupersededResourceRecord } from '../../../deployment/superseded-resources.js';
import type { ScrubStackResolveInput, ScrubStackResolveOutput } from './stack.js';

export async function scrubStackResolvePass({
  stack,
  region,
  logger,
  newBag,
  perResourceSecrets,
  outputSecrets,
  orphanSecrets,
  state,
  perResourceTemplateProps,
  perResourceResolvedProps,
  outputsTemplateSource,
  resolvers,
  resolver,
  producerRegions,
  conditions,
  resolverContext,
  resolveCrossStackReads,
  templateResources,
  templateOutputs,
  declaredOutputNames,
  accountedOutputKeys,
  ambiguousKeys,
  collisions,
  noEchoNameParameters,
  declaredAliasOf,
  noEchoNameSeed,
}: ScrubStackResolveInput): Promise<ScrubStackResolveOutput> {
  let unverifiableLeaves = 0;
  let ungateableAbandonedScans = 0;

  /**
   * Render entry.message, never entry.error: only message carries a redaction the needle mask
   * cannot reproduce for a sub-floor plaintext.
   */
  const reportAbandonedBag = (
    entries: readonly AbandonedResolution[],
    subject: string,
    secrets: RecordedSecretValues,
    debugSubject: string
  ): void => {
    if (entries.length === 0) return;
    const worst = foldAbandonedUnitVerdict(entries);
    if (worst !== 'silent') {
      if (worst === 'count') unverifiableLeaves++;
      else ungateableAbandonedScans++;
      logger.warn(maskSecretsInText(abandonedScanWarning(subject, worst), secrets));
    }
    for (const entry of entries) {
      logger.debug(
        maskSecretsInText(
          `Resolution of ${debugSubject} during scrub was partial: ${entry.message} ` +
            `(abandoned one ${entry.unit})`,
          secrets
        )
      );
    }
  };
  /**
   * Call at BOTH returns: the early totalSecrets === 0 return is the usual path for an abandoned
   * scan, which records no needle.
   */
  let notesEmitted = false;
  const emitAbandonedScanNotes = (): void => {
    if (notesEmitted) return;
    notesEmitted = true;
    if (unverifiableLeaves > 0) logger.warn(abandonedScanStackNote('count', unverifiableLeaves));
    if (ungateableAbandonedScans > 0) {
      logger.warn(abandonedScanStackNote('warn', ungateableAbandonedScans));
    }
  };
  let outputsSourceUntrusted = false;
  let everyExportAliasReproduced = true;

  const nestedRowParameters = new Map<string, { value: unknown; complete: boolean }>();
  await withSharedDrainBudget(async () => {
    for (const logicalId of Object.keys(state.resources ?? {})) {
      const templateResource = templateResources[logicalId];
      if (!templateResource?.Properties) continue;
      const recordedSecretValues = newBag();
      // Register before the pin and pre-pass: both can throw after recording a plaintext, and the
      // catch masks against this map.
      perResourceSecrets.set(logicalId, recordedSecretValues);
      // Keep outside the best-effort catch: a swallowed refusal reports success over unscrubbed
      // state.
      const resolveInput = await pinCrossRegionSecrets(
        templateResource.Properties,
        stack.stackName,
        {
          stackRegion: region,
          producerRegions,
          resolvers,
          recordedSecretValues,
          origin: `resource ${maskedIdent(logicalId, recordedSecretValues)}`,
          recordedRegions: recordedReferenceRegions(state.resources?.[logicalId]),
        }
      );
      const resourceContext = resolverContext(recordedSecretValues);
      await resolveCrossStackReads(
        resolveInput,
        resourceContext,
        crossStackReadOrigin('resource', 'logical id', logicalId, recordedSecretValues)
      );
      // Resolve per top-level property: one throw aborts the walk and drops the needles of every
      // later reference.
      const bagKeys =
        resolveInput !== null && typeof resolveInput === 'object' && !Array.isArray(resolveInput)
          ? Object.keys(resolveInput as Record<string, unknown>)
          : undefined;
      // Only handled intrinsic names, not any `Fn::`. Intrinsic-shaped bags resolve whole:
      // splitting an Fn::If would resolve both branches.
      const intrinsicShapedBag = bagKeys?.some((k) => RESOLVER_DISPATCH_KEYS.has(k)) ?? false;
      const resolveUnits: Array<readonly [string, unknown]> =
        bagKeys && !intrinsicShapedBag
          ? Object.entries(resolveInput as Record<string, unknown>)
          : [['', resolveInput]];
      const isNestedRow = templateResource.Type === NESTED_STACK_TYPE;
      const resolvedRowProps: Record<string, unknown> = nullPrototypeRecord();
      if (isNestedRow) {
        // Fail closed: complete only with no Parameters unit, so a skipped write refuses the child
        // instead of handing it `{}`.
        nestedRowParameters.set(logicalId, {
          value: undefined,
          complete: resolveUnits.every(([name]) => name !== '' && name !== 'Parameters'),
        });
      }

      for (const [propertyName, propertyValue] of resolveUnits) {
        // Opting into per-unit recovery is safe only because the resolved value is discarded; a
        // value sent to AWS must fail on abandoned entries.
        const abandoned: AbandonedResolution[] = [];
        try {
          const resolvedUnit = await resolver.resolve(propertyValue, {
            ...resourceContext,
            abandonedResolutions: abandoned,
          });
          recordResolvedUnit(perResourceResolvedProps, logicalId, propertyName, resolvedUnit);
          if (isNestedRow && propertyName !== '') resolvedRowProps[propertyName] = resolvedUnit;
          if (isNestedRow && propertyName === 'Parameters') {
            nestedRowParameters.set(logicalId, {
              value: resolvedUnit,
              complete: abandoned.length === 0,
            });
          }
          // Judge each abandoned entry on its own: a `warn` on entry 0 must not hide a later
          // unfetched reference, nor a bare Ref inherit a sibling's.
          reportAbandonedBag(
            abandoned,
            propertyName
              ? `resource ${maskedIdent(logicalId, recordedSecretValues)} property ${maskedIdent(propertyName, recordedSecretValues)}`
              : `resource ${maskedIdent(logicalId, recordedSecretValues)}`,
            recordedSecretValues,
            `${maskedIdent(logicalId, recordedSecretValues)}${propertyName ? `.${maskedIdent(propertyName, recordedSecretValues)}` : ''}`
          );
        } catch (err) {
          if (isRegionAmbiguousRefusal(err) || isNamelessDynamicReferenceFailure(err)) throw err;
          if (isNestedRow && propertyName === 'Parameters') {
            nestedRowParameters.set(logicalId, { value: undefined, complete: false });
          }
          const leafVerdict = abandonedScanVerdict(propertyValue, err);
          if (leafVerdict !== 'silent') {
            if (leafVerdict === 'count') unverifiableLeaves++;
            else ungateableAbandonedScans++;
            logger.warn(
              maskSecretsInText(
                abandonedScanWarning(
                  propertyName
                    ? `resource ${maskedIdent(logicalId, recordedSecretValues)} property ${maskedIdent(propertyName, recordedSecretValues)}`
                    : `resource ${maskedIdent(logicalId, recordedSecretValues)}`,
                  leafVerdict
                ),
                recordedSecretValues
              )
            );
          }
          logger.debug(
            maskSecretsInText(
              `Resolution of ${maskedIdent(logicalId, recordedSecretValues)}` +
                `${propertyName ? `.${maskedIdent(propertyName, recordedSecretValues)}` : ''} during scrub was ` +
                `partial: ${describeAwsFailure(err).detail}`,
              recordedSecretValues
            )
          );
        }
      }
      // Set for every templated resource, not only secret-bearing ones: the observedProperties
      // walk needs it too.
      perResourceTemplateProps.set(logicalId, templateResource.Properties);
      const nestedParameters = nestedRowParameters.get(logicalId);
      if (isNestedRow && nestedParameters?.complete === true) {
        recordNestedStackParameterExpressions(
          recordedSecretValues,
          NESTED_STACK_TYPE,
          resolvedRowProps,
          templateResource.Properties
        );
        // A pinned copy is what resolved, so only it carries the resolver's cut notes.
        const pinned = (resolveInput as { Parameters?: unknown } | null)?.Parameters;
        const resolvedParameters = resolvedRowProps['Parameters'];
        if (
          pinned !== templateResource.Properties['Parameters'] &&
          resolvedParameters !== null &&
          typeof resolvedParameters === 'object'
        ) {
          markRowCutParameters(
            recordedSecretValues,
            cutParametersFedBy(pinned, Object.keys(resolvedParameters), recordedSecretValues)
          );
        }
      }
    }

    // Orphan needles come from the record, not the template: an orphan's logical id may be gone
    // from the template.
    const droppedRecords = [
      ...(state.orphans ?? []).map((record, index) => ({
        key: String(index),
        kind: 'orphan record',
        record,
      })),
      ...(Array.isArray(state.supersededResources) ? state.supersededResources : []).flatMap(
        (record, index) =>
          isSupersededResourceRecord(record)
            ? [{ key: `superseded:${index}`, kind: 'superseded record', record }]
            : []
      ),
    ];
    for (const { key, kind, record } of droppedRecords) {
      const recordedSecretValues = newBag();
      orphanSecrets.set(key, recordedSecretValues);
      const resolveInput = await pinCrossRegionSecrets(
        {
          properties: record.state.properties,
          attributes: record.state.attributes ?? {},
          observedProperties: record.state.observedProperties ?? {},
        },
        stack.stackName,
        {
          stackRegion: region,
          producerRegions,
          resolvers,
          recordedSecretValues,
          origin: `${kind} ${maskedIdent(record.logicalId, recordedSecretValues)}`,
          recordedRegions: recordedReferenceRegions(record.state),
        }
      );
      const orphanContext = resolverContext(recordedSecretValues);
      for (const [bagName, bagValue] of Object.entries(resolveInput)) {
        const abandoned: AbandonedResolution[] = [];
        try {
          await resolver.resolve(bagValue, {
            ...orphanContext,
            abandonedResolutions: abandoned,
          });
          reportAbandonedBag(
            abandoned,
            `${kind} ${maskedIdent(record.logicalId, recordedSecretValues)} ${bagName}`,
            recordedSecretValues,
            `${kind} ${maskedIdent(record.logicalId, recordedSecretValues)} ${bagName}`
          );
        } catch (err) {
          if (isRegionAmbiguousRefusal(err) || isNamelessDynamicReferenceFailure(err)) throw err;
          const leafVerdict = abandonedScanVerdict(bagValue, err);
          if (leafVerdict !== 'silent') {
            if (leafVerdict === 'count') unverifiableLeaves++;
            else ungateableAbandonedScans++;
            logger.warn(
              maskSecretsInText(
                abandonedScanWarning(
                  `${kind} ${maskedIdent(record.logicalId, recordedSecretValues)} ${bagName}`,
                  leafVerdict
                ),
                recordedSecretValues
              )
            );
          }
          logger.debug(
            maskSecretsInText(
              `Resolution of ${kind} ${maskedIdent(record.logicalId, recordedSecretValues)} ${bagName} during ` +
                `scrub was partial: ${describeAwsFailure(err).detail}`,
              recordedSecretValues
            )
          );
        }
      }
    }

    for (const [name, output] of Object.entries(templateOutputs)) {
      const declaredExportName = (output as { Export?: { Name?: unknown } }).Export?.Name;
      let exportName: unknown = declaredExportName;
      if (declaredExportName !== undefined && typeof declaredExportName !== 'string') {
        // A view of outputSecrets: entries stay shared, but resolved pairs die with it, so a
        // re-read value cannot conflict the value loop's pair.
        const nameSecrets: RecordedSecretValues = new SharedEntriesSecrets(outputSecrets);
        // LOG-ONLY needles are keyed by map instance, so the view must share outputSecrets' set.
        shareLogOnlyValues(nameSecrets, outputSecrets);
        let nameFailed = false;
        let nameError: unknown;
        const nameSource = await pinCrossRegionSecrets(declaredExportName, stack.stackName, {
          stackRegion: region,
          producerRegions,
          resolvers,
          recordedSecretValues: nameSecrets,
          origin: `Export.Name of output ${maskedIdent(name, nameSecrets)}`,
        });
        const nameContext = resolverContext(nameSecrets);
        await resolveCrossStackReads(
          nameSource,
          nameContext,
          crossStackReadOrigin('Export.Name of output', 'output name', name, nameSecrets),
          {
            canRefuse: !isOutputSuppressed(name, output, conditions, state.outputs ?? {}),
          }
        );
        try {
          exportName = exportNameText(
            await resolver.resolve(nameSource, { ...nameContext, publishes: true })
          );
        } catch (err) {
          if (isRegionAmbiguousRefusal(err) || isNamelessDynamicReferenceFailure(err)) throw err;
          const leafVerdict = abandonedScanVerdict(nameSource, err);
          if (leafVerdict !== 'silent') {
            if (leafVerdict === 'count') unverifiableLeaves++;
            else ungateableAbandonedScans++;
            logger.warn(
              maskSecretsInText(
                abandonedScanWarning(
                  `the Export.Name of output ${maskedIdent(name, outputSecrets)}`,
                  leafVerdict
                ),
                outputSecrets
              )
            );
          }
          nameFailed = true;
          nameError = err;
        }
        if (nameFailed) {
          outputsSourceUntrusted = true;
          logger.warn(
            `Export.Name of output ${maskedIdent(name, outputSecrets)} could not be resolved during scrub ` +
              `(${maskSecretsInText(describeAwsFailure(nameError).detail, outputSecrets)}) — ` +
              `redacting this stack's outputs by value match instead of by template position, since state may be keyed under a name this run cannot reproduce.`
          );
        }
      }
      if (declaredExportName !== undefined && typeof exportName !== 'string') {
        outputsSourceUntrusted = true;
      }
      // resolveSub does not throw on an unresolvable placeholder; it keeps `${Foo}` in the string.
      const exportNameUnresolved =
        declaredExportName !== undefined &&
        typeof exportName === 'string' &&
        isUnresolvedValue(exportName, templateUsesSub(declaredExportName));
      // Never account an unresolved name: the deploy may have written the literal `${Foo}` key,
      // which the widened pass must still repair.
      if (typeof exportName === 'string' && !exportNameUnresolved) {
        accountedOutputKeys.add(exportName);
      }
      const literalCollision =
        typeof declaredExportName === 'string' &&
        isExportAliasCollision(declaredExportName, name, declaredOutputNames);
      // A name through Fn::If stays a possible live alias: scrub's branch selection may differ
      // from the deploy's.
      const refusedForNoEcho =
        declaredExportName !== undefined &&
        !JSON.stringify(declaredExportName).includes('"Fn::If"') &&
        ((typeof exportName === 'string' &&
          !exportNameUnresolved &&
          carriedExportAliasExposure(exportName, outputSecrets, noEchoNameSeed) !== undefined) ||
          readsNoEchoSource(declaredExportName, { parameters: noEchoNameParameters }));
      if (typeof exportName === 'string' && !exportNameUnresolved) {
        declaredAliasOf.set(name, exportName);
      }
      if (
        declaredExportName !== undefined &&
        !literalCollision &&
        !refusedForNoEcho &&
        !(
          typeof exportName === 'string' &&
          !exportNameUnresolved &&
          isReadableBag(state.outputs) &&
          Object.hasOwn(state.outputs, exportName) &&
          (knownExportNamesOf(state.exportNames)?.has(exportName) ??
            (typeof declaredExportName === 'string' || !declaredOutputNames.has(exportName)))
        )
      ) {
        everyExportAliasReproduced = false;
      }
      if (exportNameUnresolved) {
        outputsSourceUntrusted = true;
        logger.warn(
          `Export.Name of output ${maskedIdent(name, outputSecrets)} did not fully resolve during scrub — ` +
            `redacting this stack's outputs by value match instead of by template position, since state may be keyed under a name this run cannot reproduce.`
        );
      } else if (
        typeof exportName === 'string' &&
        isExportAliasCollision(exportName, name, declaredOutputNames)
      ) {
        ambiguousKeys.add(exportName);
        // Warn after the value loop: outputSecrets, which masks the name, is not complete yet.
        collisions.push([name, exportName]);
      }
    }
    for (const [name, output] of Object.entries(templateOutputs)) {
      const value = output.Value;
      if (value === undefined) continue;
      if (!ambiguousKeys.has(name)) outputsTemplateSource[name] = value;
      // Only a literal Export.Name gets a source: a resolved intrinsic may differ from the key the
      // deploy wrote.
      const exportName = (output as { Export?: { Name?: unknown } }).Export?.Name;
      if (typeof exportName === 'string' && !ambiguousKeys.has(exportName)) {
        outputsTemplateSource[exportName] = value;
      }
      // Do not skip suppressed outputs: their secrets must still be recorded. Only refusal is
      // waived for them.
      const valueSource = await pinCrossRegionSecrets(value, stack.stackName, {
        stackRegion: region,
        producerRegions,
        resolvers,
        recordedSecretValues: outputSecrets,
        origin: `output ${maskedIdent(name, outputSecrets)}`,
        recordedRegions: recordedOutputReferenceRegions(state, name),
      });
      const valueContext = resolverContext(outputSecrets);
      await resolveCrossStackReads(
        valueSource,
        valueContext,
        crossStackReadOrigin('output', 'output name', name, outputSecrets),
        {
          canRefuse: !isOutputSuppressed(name, output, conditions, state.outputs ?? {}),
        }
      );
      const abandonedOutput: AbandonedResolution[] = [];
      try {
        await resolver.resolve(valueSource, {
          ...valueContext,
          abandonedResolutions: abandonedOutput,
        });
        reportAbandonedBag(
          abandonedOutput,
          `output ${maskedIdent(name, outputSecrets)}`,
          outputSecrets,
          `output ${maskedIdent(name, outputSecrets)}`
        );
      } catch (err) {
        if (isRegionAmbiguousRefusal(err) || isNamelessDynamicReferenceFailure(err)) throw err;
        const leafVerdict = abandonedScanVerdict(valueSource, err);
        if (leafVerdict !== 'silent') {
          if (leafVerdict === 'count') unverifiableLeaves++;
          else ungateableAbandonedScans++;
          logger.warn(
            maskSecretsInText(
              abandonedScanWarning(`output ${maskedIdent(name, outputSecrets)}`, leafVerdict),
              outputSecrets
            )
          );
        }
        logger.debug(
          `Resolution of output ${maskedIdent(name, outputSecrets)} during scrub was partial: ` +
            `${maskSecretsInText(describeAwsFailure(err).detail, outputSecrets)}`
        );
      }
    }
  });
  return {
    unverifiableLeaves,
    emitAbandonedScanNotes,
    outputsSourceUntrusted,
    everyExportAliasReproduced,
    nestedRowParameters,
  };
}
