import {
  holdsMaskLeaf,
  intactStoredOutput,
  MASK_STAND_IN,
  maskDerivedLeaves,
} from '../../secret-redaction/recorded-secrecy.js';
import { sameAroundPadding } from '../../padded-comparison.js';
import { isDeepStrictEqual } from 'node:util';
import {
  keepsSecretReferenceToken,
  type ResolverContext,
} from '../../intrinsic-resolver/context.js';
import { exportNameText } from '../../intrinsic-resolver/number-text.js';
import { containsSecretReferenceText } from '../../../analyzer/outputs-diff/values.js';
import { withLogMuted } from '../../../utils/log-mute.js';
import { collectSkippedOutputs } from '../../../analyzer/skipped-outputs.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { maskCreateOnlyCredentialOutputs } from '../../secret-redaction/create-only-credential-copies.js';
import type { ResourceState } from '../../../types/state.js';
import { DeployEngine, EMPTY_SECRETS } from '../../deploy-engine.js';
import { EXPORT_NAME_SCOPE, handleOutputResolutionFailure } from './failure.js';
import type { OutputsDeps, OutputsPreview, OutputsRunState } from './run-state.js';
import {
  carriedExportAliasExposure,
  collectPublishedOutputNames,
  exportAliasCollisionWarning,
  exportNameNoEchoParameters,
  exportNameSecretExposure,
  isExportAliasCollision,
  isNoEchoOnlyExposure,
  isOutputSuppressedByCondition,
  noEchoParameterExportNameWarning,
  noEchoParameterValueSeed,
  secretBearingExportNameWarning,
} from '../../outputs-export-alias.js';
import { markNonRetryable } from '../../retryable-errors.js';
import { mirrorInheritedParameterReads } from '../../intrinsic-resolver/parameter-secrets.js';
import {
  carriesInheritedRedaction,
  inheritNestedStackParameterAssociations,
  markSameGenerationBag,
  openRecordingScope,
  type RecordedSecretValues,
} from '../../secret-redaction.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { heldVersionSources, holdVersion } from '../../same-content-versions.js';

/** Inline type-only alias is required by vi.mock; see deploy-engine.ts. */
type RedactedAttributeRead = import('../../intrinsic-function-resolver.js').RedactedAttributeRead;

export async function resolveOutputs(
  run: OutputsRunState,
  deps: OutputsDeps,
  template: CloudFormationTemplate,
  resources: Record<string, ResourceState>,
  stackName: string,
  /**
   * digestSource must be the pre-resolution deep copy, never `template`, which earlier steps may
   * already have rewritten.
   */
  digestSource: CloudFormationTemplate,
  parameterValues?: Record<string, unknown>,
  conditions?: Record<string, boolean>,
  /** What the outputs held before; every caller passes it, so an output can keep its version. */
  storedOutputs?: Record<string, unknown>,
  preview?: OutputsPreview
): Promise<Record<string, unknown>> {
  // Reset before the early return. Do not reset skippedOutputs here: deploy() does, and a second
  // reset masks it.
  run.resolvedExportNames = [];
  run.carriedExportAliasRefusal = undefined;
  if (!template.Outputs) {
    run.carriedExportAliasRefusal = seedOnlyAliasRefusal(
      noEchoParameterValueSeed(
        template.Parameters,
        parameterValues,
        deps.options.inheritedSecrets,
        deps.options.parameters
      )
    );
    return {};
  }

  // Null prototype: an Output named __proto__ must be a real key.
  const outputs: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const resolvedTexts: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const context = deps.buildResolverContext(
    {
      template,
      resources,
      ...(parameterValues && { parameters: parameterValues }),
      ...(conditions && { conditions }),
    },
    stackName
  );
  // Separate print-only bag: this pass's own bag decides which export names are refused and must
  // not change.
  context.printingSecrets = new Map();
  context.publishes = true;
  run.outputsPrintingBags.push(context.printingSecrets);

  /**
   * Each output needs its own reads bag (pushers dedupe); refuse only ref-state-key reads,
   * selected by `kind`, never `display`.
   */
  const refuseMaskedOutputReads = (
    outputKey: string,
    ownReads: readonly RedactedAttributeRead[]
  ): void => {
    const added = ownReads.filter((read) => read.kind === 'ref-state-key');
    if (added.length === 0) return;
    // Non-retryable: withRetry matches substrings of template-controlled names, and no retry
    // clears a mask in state.
    throw markNonRetryable(
      new Error(
        safeMsg`Cannot resolve ${added.map((read) => read.display).join(', ')} for output ${outputKey}: cdkd's recorded state ` +
          `holds only the redaction mask there, so this output would publish a value cdkd ` +
          `cannot confirm (for most such types the resource's raw physical id) instead of the ` +
          `value CloudFormation's Ref returns — a possibly wrong value ` +
          `that a consuming stack's Fn::ImportValue would accept and send to AWS. The output ` +
          // Keep last and untagged: the remedy ends in command lines.
          `is not published. ${DeployEngine.maskedRecordRemedyFor(added, context.resources)}`
      )
    );
  };

  const outputsPassSecrets = context.recordedSecretValues ?? EMPTY_SECRETS;
  const outputsPassInherited = context.inheritedSecrets ?? EMPTY_SECRETS;
  // Guard rather than use outputsPassSecrets: its EMPTY_SECRETS fallback is a process-wide
  // singleton.
  if (context.recordedSecretValues) {
    run.outputsPassSecretMaps.push(context.recordedSecretValues);
    mirrorInheritedParameterReads(context.recordedSecretValues, run.outputSecrets);
    if (deps.options.inheritedSecrets && carriesInheritedRedaction(deps.options.inheritedSecrets)) {
      inheritNestedStackParameterAssociations(run.outputSecrets, deps.options.inheritedSecrets);
    }
  }

  const publishedOutputNames = collectPublishedOutputNames(template.Outputs, conditions);
  if (preview) preview.outputNames = publishedOutputNames;

  const versionSources = heldVersionSources(resources);
  let previewKeptSecret = false;
  let outputsPassCompleted = false;
  try {
    // All values, then all export names, then aliases: deciding earlier makes secret refusal
    // depend on declaration order.

    for (const [outputKey, output] of Object.entries(template.Outputs)) {
      if (isOutputSuppressedByCondition(output, conditions)) {
        deps.logger.debug(
          safeMsg`Skipping output ${outputKey} — condition ${output.Condition} is false`
        );
        continue;
      }
      const ownReads: RedactedAttributeRead[] = [];
      const skippedReferences = preview && new Set<string>();
      const provenanceSink: RecordedSecretValues = new Map();
      run.outputProvenanceSinks.set(outputKey, provenanceSink);
      try {
        const asResolved = await deps.resolver.resolve(output.Value, {
          ...context,
          ...(skippedReferences && { skippedSecretReferences: skippedReferences }),
          redactedAttributeReads: ownReads,
          servesHeldOutputs: true,
          provenanceSink,
          outputValue: output.Value,
        });
        const readsMask = ownReads.some((read) => read.kind === 'cross-stack');
        const stored = storedOutputs?.[outputKey];
        const resolved = await holdVersion(
          output.Value,
          readsMask
            ? maskDerivedLeaves(asResolved, await probedWithoutMask(deps, output.Value, context))
            : asResolved,
          readsMask ? intactStoredOutput(stored) : stored,
          versionSources,
          (value) => deps.resolver.resolve(value, { ...context, servesHeldOutputs: true })
        );
        refuseMaskedOutputReads(outputKey, ownReads);
        if (preview && (skippedReferences?.size || containsSecretReferenceText(resolved))) {
          previewKeptSecret = true;
          // The selected branch still needs a lookup whose last attempt failed.
          if (preview.skipped.has(outputKey)) {
            outputs[outputKey] = undefined;
            continue;
          }
        }
        if (ownReads.length > 0) run.maskReadOutputs.add(outputKey);
        // Under --strict-getatt an undefined result fails like a throw; non-retryable so an output
        // key like AlreadyExists is not misread as transient.
        if (resolved === undefined && deps.options.strictGetAtt) {
          throw markNonRetryable(new Error('the value resolved to nothing'));
        }
        resolvedTexts[outputKey] = resolved;
        outputs[outputKey] = await keptAsBound(
          deps,
          output.Value,
          resolved,
          storedOutputs?.[outputKey],
          resources,
          stackName
        );
      } catch (error) {
        handleOutputResolutionFailure(
          deps,
          error,
          outputKey,
          outputs,
          outputsPassSecrets,
          outputsPassInherited
        );
      }
    }

    const noEchoSeed = noEchoParameterValueSeed(
      template.Parameters,
      parameterValues,
      context.inheritedSecrets,
      deps.options.parameters
    );
    const noEchoSources = deps.noEchoPositionSources(resources, template, conditions);
    run.carriedExportAliasRefusal = (outputKey, exportName) => {
      const verdict = carriedExportAliasExposure(exportName, outputsPassSecrets, noEchoSeed);
      if (verdict === undefined) return undefined;
      return secretBearingExportNameWarning(
        outputKey,
        exportName,
        verdict.exposure,
        context.recordedSecretValues,
        verdict.noEchoOnly
      );
    };

    const resolvedNames: Array<{
      outputKey: string;
      exportName: string;
      value: unknown;
      outputValue: unknown;
      nameSource: unknown;
      nameSecrets: RecordedSecretValues;
    }> = [];
    for (const [outputKey, output] of Object.entries(template.Outputs)) {
      if (isOutputSuppressedByCondition(output, conditions)) continue;
      if (!output.Export?.Name) continue;
      const value = outputs[outputKey];
      if (value === undefined && !preview) continue;

      // Own scope isolates the refusal decision; it must write through to the pass map live, as
      // parts can record late.
      const nameSecrets: RecordedSecretValues = context.recordedSecretValues
        ? openRecordingScope(context.recordedSecretValues, EXPORT_NAME_SCOPE).secrets
        : new Map<string, string>();
      // The name needs its own reads bag too: pushers dedupe.
      const nameReads: RedactedAttributeRead[] = [];
      const skippedNames = preview && new Set<string>();
      let exportName: unknown;
      try {
        exportName =
          typeof output.Export.Name === 'string'
            ? output.Export.Name
            : exportNameText(
                await deps.resolver.resolve(output.Export.Name, {
                  ...context,
                  ...(skippedNames && { skippedSecretReferences: skippedNames }),
                  recordedSecretValues: nameSecrets,
                  redactedAttributeReads: nameReads,
                  servesHeldOutputs: true,
                })
              );
        refuseMaskedOutputReads(outputKey, nameReads);
      } catch (error) {
        handleOutputResolutionFailure(
          deps,
          error,
          outputKey,
          outputs,
          outputsPassSecrets,
          outputsPassInherited
        );
        preview?.unknownNames.add(outputKey);
        continue;
      }
      if (
        preview &&
        (typeof exportName !== 'string' ||
          (typeof output.Export.Name !== 'string' &&
            (skippedNames?.size || keepsSecretReferenceToken(exportName))))
      ) {
        outputs[outputKey] = undefined;
        preview.unknownNames.add(outputKey);
        continue;
      }
      if (typeof exportName !== 'string') continue;
      if (value === undefined) {
        if (!isExportAliasCollision(exportName, outputKey, publishedOutputNames)) {
          preview?.uncertainNames.add(exportName);
        }
        continue;
      }
      resolvedNames.push({
        outputKey,
        exportName,
        value,
        outputValue: output.Value,
        nameSource: output.Export.Name,
        nameSecrets,
      });
    }

    // Refuse names holding secrets (bag keys are never redacted) or colliding with a PUBLISHED
    // output name.
    const judgedNames = resolvedNames.map((entry) => {
      const noEchoParameters = exportNameNoEchoParameters(entry.nameSource, noEchoSources);
      const exposure =
        noEchoParameters.length > 0
          ? undefined
          : exportNameSecretExposure(
              entry.exportName,
              entry.nameSecrets,
              context.recordedSecretValues,
              noEchoSeed
            );
      return { ...entry, noEchoParameters, exposure };
    });
    // A real pass can refuse a name containing a secret resolved by any sibling.
    const namesUncertain =
      preview !== undefined &&
      (Object.values(outputs).some((value) => value === undefined) ||
        (previewKeptSecret &&
          judgedNames.some(
            ({ outputKey, exportName, nameSource, exposure }) =>
              typeof nameSource === 'string' &&
              !exposure &&
              !Object.hasOwn(storedOutputs ?? {}, exportName) &&
              !isExportAliasCollision(exportName, outputKey, publishedOutputNames)
          )));
    for (const {
      outputKey,
      exportName,
      value,
      outputValue,
      nameSecrets,
      noEchoParameters,
      exposure,
    } of judgedNames) {
      if (noEchoParameters.length > 0) {
        deps.logger.warn(
          noEchoParameterExportNameWarning(outputKey, noEchoParameters, outputsPassSecrets)
        );
      } else if (exposure) {
        deps.logger.warn(
          secretBearingExportNameWarning(
            outputKey,
            exportName,
            exposure,
            context.recordedSecretValues,
            isNoEchoOnlyExposure(exposure, nameSecrets, context.recordedSecretValues)
          )
        );
      } else if (isExportAliasCollision(exportName, outputKey, publishedOutputNames)) {
        deps.logger.warn(exportAliasCollisionWarning(outputKey, exportName, outputsPassSecrets));
      } else if (namesUncertain) {
        preview?.uncertainNames.add(exportName);
      } else {
        outputs[exportName] = value;
        resolvedTexts[exportName] = resolvedTexts[outputKey];
        const aliasedSink = run.outputProvenanceSinks.get(outputKey);
        if (aliasedSink !== undefined) run.outputProvenanceSinks.set(exportName, aliasedSink);
        if (run.maskReadOutputs.has(outputKey)) run.maskReadOutputs.add(exportName);
        // Two outputs may share an Export.Name; do not list it twice.
        if (!run.resolvedExportNames.includes(exportName)) {
          run.resolvedExportNames.push(exportName);
        }
        // The alias needs the same position source, or the value scan can collapse it onto a
        // sibling's expression.
        run.outputsTemplateSource[exportName] = outputValue;
      }
    }
    outputsPassCompleted = true;
  } finally {
    // A pass that threw leaves a partial position source; it must not position the previous
    // deploy's bag.
    if (!outputsPassCompleted) run.outputsSourceUsable = false;
  }
  // Published names only: a suppressed output's source would clobber an export alias that took its
  // name.
  for (const [outputKey, output] of Object.entries(template.Outputs)) {
    if (!publishedOutputNames.has(outputKey)) continue;
    run.outputsTemplateSource[outputKey] = output.Value;
  }

  run.skippedOutputs = collectSkippedOutputs(digestSource, outputs);

  // Mark same-generation only here: only a bag this pass resolved may carry the mark.
  run.outputsResolvedThisRun.add(outputs);
  run.resolvedOutputsBag = outputs;
  run.resolvedOutputTexts = resolvedTexts;
  return markSameGenerationBag(outputs);
}

export function buildDisplayOutputs(
  template: CloudFormationTemplate,
  resolvedOutputs: Record<string, unknown>
): Record<string, unknown> {
  const display: Record<string, unknown> = {};
  if (!template.Outputs) return display;
  for (const key of Object.keys(template.Outputs)) {
    const v = resolvedOutputs[key];
    if (v !== undefined) display[key] = v;
  }
  // A carried legacy bag can hold a create-only credential, and this result reaches stdout and
  // --outputs-file.
  return maskCreateOnlyCredentialOutputs(display);
}

function seedOnlyAliasRefusal(
  seed: RecordedSecretValues
): (outputKey: string, exportName: string) => string | undefined {
  return (outputKey, exportName) => {
    const verdict = carriedExportAliasExposure(exportName, new Map(), seed);
    if (verdict === undefined) return undefined;
    return secretBearingExportNameWarning(
      outputKey,
      exportName,
      verdict.exposure,
      EMPTY_SECRETS,
      verdict.noEchoOnly
    );
  };
}

/**
 * The recorded output where it is what an untrimmed binding of the parameters gives: the template
 * did not change, so neither does the output (go-to-k/cdkd#9422).
 */
async function keptAsBound(
  deps: OutputsDeps,
  node: unknown,
  resolved: unknown,
  stored: unknown,
  resources: Record<string, ResourceState>,
  stackName: string
): Promise<unknown> {
  // A mask carries no padding: the recorded form holds nothing to keep.
  if (deps.untrimmed === undefined || stored === undefined || holdsMaskLeaf(stored))
    return resolved;
  if (isDeepStrictEqual(stored, resolved)) return resolved;
  const untrimmed = (asRecorded?: true): Promise<unknown> =>
    withLogMuted(() =>
      deps.untrimmed!(structuredClone(node), resources, stackName, asRecorded)
    ).catch(() => undefined);
  // A value the untrimmed binding happens to give can also be a real change: it must differ from
  // today's only by whitespace.
  const raw = await untrimmed();
  if (raw === undefined || !sameAroundPadding(raw, resolved)) return resolved;
  // State records a secret as its reference's text: that spelling is compared too.
  if (isDeepStrictEqual(raw, stored) || isDeepStrictEqual(await untrimmed(true), stored)) {
    return stored;
  }
  return resolved;
}

/** The output as `maskDerivedLeaves` compares it, recording and printing nothing. */
function probedWithoutMask(
  deps: OutputsDeps,
  value: unknown,
  context: ResolverContext
): Promise<unknown> {
  return withLogMuted(() =>
    deps.resolver.resolve(value, {
      ...context,
      recordedSecretValues: new Map(),
      printingSecrets: new Map(),
      recordedImports: [],
      recordedOutputReads: [],
      servesHeldOutputs: true,
      onMaskServed: () => MASK_STAND_IN,
    })
  ).catch(() => undefined);
}
