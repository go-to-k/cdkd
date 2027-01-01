import { withLogMuted } from '../../utils/log-mute.js';
import type { CloudFormationTemplate, TemplateOutput } from '../../types/resource.js';
import { getLogger } from '../../utils/logger.js';
import {
  intactStoredOutput,
  MASK_STAND_IN,
  maskDerivedLeaves,
  mentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import type { IntrinsicResolveFn } from '../diff-calculator.js';
import {
  collectPublishedOutputNames,
  displayTextOrWithheld,
  exportNameNoEchoParameters,
  exportNameSecretExposure,
  isExportAliasCollision,
  secretSafeKeyDisplay,
} from '../../deployment/outputs-export-alias.js';
import {
  dynamicReferenceTokens,
  hasMaskableValues,
  printingCorpusOf,
  readsNoEchoSource,
  shareLogOnlyValues,
  type NoEchoPositionSources,
  type RecordedSecretValues,
} from '../../deployment/secret-redaction.js';
import { stripForDisplay } from '../../utils/regexp.js';
import { safeMsg } from '../../utils/display-safe.js';
import { safeStringify } from '../../utils/aws-failure-text.js';
import { keepsSecretReferenceToken } from '../../deployment/intrinsic-resolver/context.js';
import { exportNameText } from '../../deployment/intrinsic-resolver/number-text.js';
import type { ResolvedTemplateOutputs } from './types.js';
import { containsSecretDynamicReference, isUnresolvedValue, templateUsesSub } from './values.js';
import { type HeldVersionSources, holdVersion } from '../../deployment/same-content-versions.js';

/**
 * Must mirror the deploy's `resolveOutputs` (condition skip, Export.Name as second key, never
 * throw) or diff shows phantom changes.
 */
export async function resolveTemplateOutputs(
  template: CloudFormationTemplate,
  resolveFn: IntrinsicResolveFn,
  conditions?: Record<string, boolean>,
  storedOutputs?: Record<string, unknown>,
  skippedOutputKeys?: ReadonlySet<string>,
  outputsPass?: {
    resolveInto: (
      bag: RecordedSecretValues,
      onMaskServed?: () => string | undefined
    ) => IntrinsicResolveFn;
    secrets: RecordedSecretValues;
    noEchoParameterValues?: RecordedSecretValues;
    noEchoNameSources?: NoEchoPositionSources;
    noEchoNameParametersAnyVerdict?: ReadonlySet<string>;
    noEchoAttributeIsNoEcho?: (logicalId: string, attribute: string) => boolean;
  },
  versionSources?: HeldVersionSources,
  waitsForDeploy?: (value: unknown) => boolean
): Promise<ResolvedTemplateOutputs> {
  let maskServed = false;
  const resolveValue =
    outputsPass?.resolveInto(outputsPass.secrets, () => {
      maskServed = true;
      return undefined;
    }) ?? resolveFn;
  const exporting: Array<{
    outputKey: string;
    output: TemplateOutput & { Export: { Name: unknown } };
    value: unknown;
  }> = [];
  const refusesNoEchoName = (exportName: string, nameBag: RecordedSecretValues): boolean =>
    outputsPass !== undefined &&
    (hasMaskableValues(outputsPass.secrets) ||
      nameBag.size > 0 ||
      hasMaskableValues(outputsPass.noEchoParameterValues)) &&
    exportNameSecretExposure(
      exportName,
      nameBag,
      outputsPass.secrets,
      outputsPass.noEchoParameterValues
    ) !== undefined;
  const ownerDisplay = (outputKey: string): string =>
    outputsPass === undefined
      ? outputKey
      : displayTextOrWithheld(
          secretSafeKeyDisplay(outputKey, printingCorpusOf(outputsPass.secrets))
        );
  const logger = getLogger().child('OutputsDiff');
  // Null prototype: an Export.Name of `__proto__` must land as data.
  const outputs: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const exportNames = new Set<string>();
  const failedKeys = new Set<string>();
  const failedOutputKeys = new Set<string>();
  let failuresMirrorDeploy = true;
  const secretSourceKeys = new Set<string>();
  const declaredKeys = new Set<string>();
  // Walk the whole template, not just Outputs: a deleted output's secret is no longer declared
  // there.
  const templateHasSecretReference = containsSecretDynamicReference(template);
  const secretBearingExportNames: string[] = [];
  const refusedNoEchoExportNames: string[] = [];
  let exportNameReadsNoEcho = false;
  let resolutionFailed = false;
  const pendingOutputs = new Set<string>();
  const pendingExportNames = new Set<string>();
  let failedOtherwise = false;
  const owners = new Map<string, string>();
  // Count only tokens the output itself spells: the deploy does not record one arriving through a
  // `Ref` to a parameter.
  let passResolvesSecret = false;
  const spellsToken = (raw: unknown): boolean => {
    if (typeof raw === 'string') return mentionsDynamicReference(raw);
    if (Array.isArray(raw)) return raw.some(spellsToken);
    if (raw !== null && typeof raw === 'object') {
      return Object.values(raw as Record<string, unknown>).some(spellsToken);
    }
    return false;
  };
  const pendingAliases: Array<{
    outputKey: string;
    exportName: string;
    value: unknown;
    literal: boolean;
  }> = [];
  const keepsTokenInLeaves = (value: unknown): boolean => {
    if (typeof value === 'string') return keepsSecretReferenceToken(value);
    if (Array.isArray(value)) return value.some(keepsTokenInLeaves);
    if (value !== null && typeof value === 'object') {
      return Object.values(value as Record<string, unknown>).some(keepsTokenInLeaves);
    }
    return false;
  };
  const publishedOutputNames = collectPublishedOutputNames(template.Outputs ?? {}, conditions);

  if (!template.Outputs) {
    return {
      outputs,
      exportNames,
      failedKeys,
      pendingOutputs,
      pendingExportNames,
      failedOtherwise,
      owners,
      failedOutputKeys,
      failuresMirrorDeploy,
      secretSourceKeys,
      declaredKeys,
      templateHasSecretReference,
      resolutionFailed,
      secretBearingExportNames,
      refusedNoEchoExportNames,
      exportNameReadsNoEcho,
    };
  }

  const recordFailure = (outputKey: string, output: TemplateOutput): void => {
    failedKeys.add(outputKey);
    if (typeof output.Export?.Name === 'string') failedKeys.add(output.Export.Name);
  };

  const everyBranch: NoEchoPositionSources = {
    parameters: new Set([
      ...(outputsPass?.noEchoNameSources?.parameters ?? []),
      ...(outputsPass?.noEchoNameParametersAnyVerdict ?? []),
    ]),
    ...(outputsPass?.noEchoAttributeIsNoEcho !== undefined && {
      attributeIsNoEcho: outputsPass.noEchoAttributeIsNoEcho,
    }),
  };
  for (const [outputKey, output] of Object.entries(template.Outputs)) {
    declaredKeys.add(outputKey);
    if (typeof output.Export?.Name === 'string') declaredKeys.add(output.Export.Name);
    // No condition verdicts: a stored alias may have been published under a past verdict.
    const name: unknown = output.Export?.Name;
    if (
      !exportNameReadsNoEcho &&
      outputsPass?.noEchoNameSources !== undefined &&
      name !== null &&
      typeof name === 'object' &&
      readsNoEchoSource(name, everyBranch)
    ) {
      exportNameReadsNoEcho = true;
    }
    if (!containsSecretDynamicReference(output.Value)) continue;
    secretSourceKeys.add(outputKey);
    if (typeof output.Export?.Name === 'string') secretSourceKeys.add(output.Export.Name);
  }

  /**
   * Any `{{resolve:...}}` token counts: a plain `ssm` reference to a SecureString also stays
   * unresolved.
   */
  const recordTokenBearingExportName = (name: string): void => {
    if (dynamicReferenceTokens(name).length > 0) secretBearingExportNames.push(name);
  };

  const recordSkippedSecretExportName = async (output: TemplateOutput): Promise<void> => {
    const declared: unknown = output.Export?.Name;
    if (declared === undefined || typeof declared === 'string') return;
    try {
      const resolvedName = await resolveFn(structuredClone(declared));
      if (typeof resolvedName === 'string') recordTokenBearingExportName(resolvedName);
    } catch {
      // No span from a name this preview cannot resolve.
    }
  };

  const recordPendingOrFailed = async (
    outputKey: string,
    output: TemplateOutput
  ): Promise<void> => {
    if (waitsForDeploy?.(output.Value) !== true) {
      failedOtherwise = true;
      await recordSkippedSecretExportName(output);
      return;
    }
    pendingOutputs.add(outputKey);
    owners.set(outputKey, outputKey);
    if (spellsToken(output.Value)) passResolvesSecret = true;
    if (output.Export?.Name) {
      exporting.push({
        outputKey,
        output: output as TemplateOutput & { Export: { Name: unknown } },
        value: undefined,
      });
    }
  };

  for (const [outputKey, output] of Object.entries(template.Outputs)) {
    if (output.Condition !== undefined && conditions?.[output.Condition] === false) {
      logger.debug(
        `Skipping output ${stripForDisplay(outputKey)} — condition ${stripForDisplay(String(output.Condition))} is false`
      );
      await recordSkippedSecretExportName(output);
      continue;
    }
    // Preview as absent without `resolutionFailed` or `failedKeys`, which would suppress the whole
    // section. A key present in state makes the skip record stale.
    if (
      skippedOutputKeys?.has(outputKey) &&
      !(
        storedOutputs !== undefined &&
        Object.prototype.hasOwnProperty.call(storedOutputs, outputKey)
      )
    ) {
      logger.debug(
        `Diff previewing output ${stripForDisplay(outputKey)} as absent — the last deploy could not resolve it and its template inputs are unchanged`
      );
      if (outputsPass !== undefined) {
        try {
          await resolveValue(structuredClone(output.Value));
        } catch {
          // Its needles only; a failure records nothing more.
        }
      }
      await recordSkippedSecretExportName(output);
      continue;
    }
    const sourceUsedSub = templateUsesSub(output.Value);

    let value: unknown;
    maskServed = false;
    try {
      // Resolve a clone: the template is shared, and no resolved value (maybe a secret) may stay
      // reachable from it.
      value = await resolveValue(structuredClone(output.Value));
      if (maskServed && outputsPass !== undefined) {
        const probe = outputsPass.resolveInto(new Map(), () => MASK_STAND_IN);
        const probed = await withLogMuted(() => probe(structuredClone(output.Value))).catch(
          () => undefined
        );
        value = maskDerivedLeaves(value, probed);
      }
      value = await holdVersion(
        output.Value,
        value,
        maskServed ? intactStoredOutput(storedOutputs?.[outputKey]) : storedOutputs?.[outputKey],
        versionSources,
        resolveValue
      );
    } catch (error) {
      logger.debug(
        `Diff could not resolve output ${stripForDisplay(outputKey)}: ${stripForDisplay(safeStringify(error))}`
      );
      resolutionFailed = true;
      recordFailure(outputKey, output);
      failedOutputKeys.add(outputKey);
      await recordPendingOrFailed(outputKey, output);
      continue;
    }
    if (isUnresolvedValue(value, sourceUsedSub)) {
      logger.debug(`Diff left output ${stripForDisplay(outputKey)} unresolved`);
      resolutionFailed = true;
      recordFailure(outputKey, output);
      if (value === undefined) failedOutputKeys.add(outputKey);
      else failuresMirrorDeploy = false;
      await recordPendingOrFailed(outputKey, output);
      continue;
    }
    outputs[outputKey] = value;
    owners.set(outputKey, outputKey);
    if (spellsToken(output.Value) && keepsTokenInLeaves(value)) passResolvesSecret = true;

    if (output.Export?.Name) {
      exporting.push({
        outputKey,
        output: output as TemplateOutput & { Export: { Name: unknown } },
        value,
      });
    }
  }

  // Every Export.Name resolves before any alias is decided, as in the deploy.
  const resolvedNames: Array<{
    outputKey: string;
    exportName: string;
    value: unknown;
    declaredExportIsIntrinsic: boolean;
    nameSource: unknown;
    nameBag: RecordedSecretValues;
  }> = [];
  for (const { outputKey, output, value } of exporting) {
    const nameBag: RecordedSecretValues = new Map();
    if (outputsPass !== undefined) shareLogOnlyValues(nameBag, outputsPass.secrets);
    try {
      let exportName: unknown = output.Export.Name;
      const exportSourceUsedSub = templateUsesSub(output.Export.Name);
      const declaredExportIsIntrinsic = typeof output.Export.Name !== 'string';
      if (typeof exportName !== 'string') {
        try {
          exportName = exportNameText(
            await (outputsPass?.resolveInto(nameBag) ?? resolveFn)(structuredClone(exportName))
          );
        } catch (error) {
          logger.debug(
            `Diff could not resolve Export.Name of ${stripForDisplay(outputKey)}: ${stripForDisplay(safeStringify(error))}`
          );
          resolutionFailed = true;
          failedOtherwise = true;
          failuresMirrorDeploy = false;
          continue;
        }
      }
      if (typeof exportName === 'string') recordTokenBearingExportName(exportName);
      if (
        declaredExportIsIntrinsic &&
        spellsToken(output.Export.Name) &&
        typeof exportName === 'string' &&
        keepsSecretReferenceToken(exportName)
      ) {
        passResolvesSecret = true;
      }
      if (typeof exportName === 'string' && !isUnresolvedValue(exportName, exportSourceUsedSub)) {
        resolvedNames.push({
          outputKey,
          exportName,
          value,
          declaredExportIsIntrinsic,
          nameSource: output.Export.Name,
          nameBag,
        });
      } else {
        resolutionFailed = true;
        failedOtherwise = true;
        failuresMirrorDeploy = false;
      }
    } finally {
      if (outputsPass !== undefined) {
        for (const [plaintext, expression] of nameBag)
          outputsPass.secrets.set(plaintext, expression);
      }
    }
  }

  for (const {
    outputKey,
    exportName,
    value,
    declaredExportIsIntrinsic,
    nameSource,
    nameBag,
  } of resolvedNames) {
    // Refusal order (secret, then collision) mirrors the deploy engine.
    if (exportNameNoEchoParameters(nameSource, outputsPass?.noEchoNameSources).length > 0) {
      refusedNoEchoExportNames.push(exportName);
      logger.debug(
        safeMsg`Diff skipping export alias of ${ownerDisplay(outputKey)} — the name reads a NoEcho parameter`
      );
    } else if (refusesNoEchoName(exportName, nameBag)) {
      refusedNoEchoExportNames.push(exportName);
      logger.debug(
        safeMsg`Diff skipping export alias of ${ownerDisplay(outputKey)} — the name carries a value this pass recorded as secret`
      );
    } else if (declaredExportIsIntrinsic && keepsSecretReferenceToken(exportName)) {
      // Intrinsic names only: the deploy uses a literal name verbatim and publishes it.
      logger.debug(
        `Diff skipping export alias of ${stripForDisplay(outputKey)} — the name carries a secret reference`
      );
    } else if (isExportAliasCollision(exportName, outputKey, publishedOutputNames)) {
      logger.debug(
        `Diff skipping export alias ${stripForDisplay(exportName)} of ${stripForDisplay(outputKey)} — collides with an output name`
      );
    } else {
      pendingAliases.push({
        outputKey,
        exportName,
        value,
        literal: !declaredExportIsIntrinsic,
      });
    }
  }

  const deployRecordsSecret = secretSourceKeys.size > 0 || passResolvesSecret;
  const publishAlias = (exportName: string, outputKey: string, value: unknown): void => {
    owners.set(exportName, outputKey);
    if (pendingOutputs.has(outputKey)) {
      pendingExportNames.add(exportName);
      return;
    }
    outputs[exportName] = value;
    exportNames.add(exportName);
  };
  for (const { outputKey, exportName, value, literal } of pendingAliases) {
    if (!literal || !deployRecordsSecret) {
      publishAlias(exportName, outputKey, value);
      continue;
    }
    // A stored alias key proves a previous deploy accepted this literal name; absence proves
    // nothing.
    const storedProvesPublished =
      storedOutputs !== undefined &&
      Object.prototype.hasOwnProperty.call(storedOutputs, exportName);
    if (storedProvesPublished) {
      publishAlias(exportName, outputKey, value);
    } else {
      // `failedKeys.add`, not `recordFailure`: the output's own value resolved fine.
      logger.debug(
        `Diff cannot decide the export alias of ${stripForDisplay(outputKey)} — a literal name may contain a resolved secret and state does not hold that key`
      );
      failedKeys.add(exportName);
      resolutionFailed = true;
      failedOtherwise = true;
      failuresMirrorDeploy = false;
    }
  }

  return {
    outputs,
    exportNames,
    failedKeys,
    pendingOutputs,
    pendingExportNames,
    failedOtherwise,
    owners,
    failedOutputKeys,
    failuresMirrorDeploy,
    secretSourceKeys,
    declaredKeys,
    templateHasSecretReference,
    resolutionFailed,
    secretBearingExportNames,
    refusedNoEchoExportNames,
    exportNameReadsNoEcho,
  };
}
