import { isDeepStrictEqual } from 'node:util';
import { sameAroundPadding } from '../../../deployment/padded-comparison.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange, StackState } from '../../../types/state.js';
import type { DiffCalculator } from '../../../analyzer/diff-calculator.js';
import {
  computeOutputsDiff,
  resolveTemplateOutputs,
  templateHasSecretDynamicReference,
  type OutputChange,
} from '../../../analyzer/outputs-diff.js';
import { noEchoParameterValueSeed } from '../../../deployment/outputs-export-alias.js';
import { bindingSkippedOutputs, referencedLogicalIds } from '../../../analyzer/skipped-outputs.js';
import {
  noEchoOutputsComparison,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import { heldVersionSources } from '../../../deployment/same-content-versions.js';
import {
  type MovedNestedOutputs,
  type MovedValueInput,
  movedValueReader,
} from '../../../analyzer/cross-stack-preview.js';
import { logger } from './logger.js';
import { outputChangesAfterResolutionFailure } from './outputs-failure.js';

/** The outputs a deploy would write, compared with the recorded ones. */
export async function previewOutputChanges({
  outputsDigestSource,
  currentState,
  stateForDiff,
  changes,
  template,
  effectiveTemplate,
  mergedParameters,
  inheritedForResolver,
  parameters,
  resolveFn,
  resolveInto,
  conditions,
  knownConditions,
  outputsPassSecrets,
  noEchoParameters,
  inheritedNoEchoParametersAnyVerdict,
  inheritSecretBearingTemplate,
  everyConditionKnown,
  diffCalculator,
  stackName,
  untrimmedResolve,
  plannedMoves,
}: {
  outputsDigestSource: CloudFormationTemplate;
  currentState: StackState;
  stateForDiff: StackState;
  changes: Map<string, ResourceChange>;
  template: CloudFormationTemplate;
  effectiveTemplate: CloudFormationTemplate;
  mergedParameters: Record<string, unknown> | undefined;
  inheritedForResolver: RecordedSecretValues | undefined;
  parameters: Record<string, unknown> | undefined;
  resolveFn: (value: unknown) => Promise<unknown>;
  resolveInto: (bag: RecordedSecretValues) => (value: unknown) => Promise<unknown>;
  conditions: Record<string, boolean> | undefined;
  knownConditions: Record<string, boolean> | undefined;
  outputsPassSecrets: RecordedSecretValues;
  noEchoParameters: Set<string>;
  inheritedNoEchoParametersAnyVerdict: ReadonlySet<string> | undefined;
  inheritSecretBearingTemplate: boolean | undefined;
  everyConditionKnown: boolean;
  diffCalculator: DiffCalculator;
  stackName: string;
  /** The resolution with the untrimmed bindings, where one was padded: as the deploy keeps an output. */
  untrimmedResolve?: (value: unknown) => Promise<unknown>;
  plannedMoves: MovedValueInput;
}) {
  // Must be decided after `changes`: an output referencing a resource being changed must not bind
  // to the skipped record.
  const changedLogicalIds = new Set(
    [...changes.values()].filter((c) => c.changeType !== 'NO_CHANGE').map((c) => c.logicalId)
  );
  const bindingSkipped = bindingSkippedOutputs(
    outputsDigestSource,
    currentState.skippedOutputs,
    changedLogicalIds
  );
  const noEchoSeed = noEchoParameterValueSeed(
    effectiveTemplate.Parameters,
    mergedParameters,
    inheritedForResolver,
    parameters
  );
  const recordDeclaresNoEchoAttribute = (logicalId: string, attribute: string): boolean => {
    const record = Object.hasOwn(stateForDiff.resources, logicalId)
      ? stateForDiff.resources[logicalId]
      : undefined;
    const names = record?.noEchoAttributeNames as unknown;
    return Array.isArray(names) && names.includes(attribute);
  };
  const resolved = await resolveTemplateOutputs(
    effectiveTemplate,
    resolveFn,
    conditions,
    currentState.outputs,
    bindingSkipped,
    {
      resolveInto,
      secrets: outputsPassSecrets,
      noEchoParameterValues: noEchoSeed,
      noEchoNameSources: {
        parameters: noEchoParameters,
        ...(knownConditions !== undefined && { conditions: knownConditions }),
      },
      ...(inheritedNoEchoParametersAnyVerdict !== undefined && {
        noEchoNameParametersAnyVerdict: inheritedNoEchoParametersAnyVerdict,
      }),
      noEchoAttributeIsNoEcho: recordDeclaresNoEchoAttribute,
    },
    heldVersionSources(stateForDiff.resources)
  );
  // An output an untrimmed binding gives as recorded is kept, as the deploy keeps it.
  if (untrimmedResolve !== undefined) {
    const kept = new Map<string, unknown>();
    for (const [name, definition] of Object.entries(effectiveTemplate.Outputs ?? {})) {
      const stored = currentState.outputs?.[name];
      const now = resolved.outputs[name];
      if (stored === undefined || now === undefined || isDeepStrictEqual(stored, now)) continue;
      const bound = await untrimmedResolve(
        structuredClone((definition as { Value?: unknown } | undefined)?.Value)
      ).catch(() => undefined);
      if (isDeepStrictEqual(bound, stored) && sameAroundPadding(bound, now)) {
        resolved.outputs[name] = stored;
        kept.set(name, now);
      }
    }
    // An export alias carries its output's value: the alias of a kept output is kept with it.
    for (const [name, now] of kept) {
      const exported = (effectiveTemplate.Outputs?.[name] as { Export?: { Name?: unknown } })
        ?.Export?.Name;
      if (exported === undefined) continue;
      const alias = await resolveFn(structuredClone(exported)).catch(() => undefined);
      if (typeof alias !== 'string' || !resolved.exportNames.has(alias)) continue;
      const stored = currentState.outputs?.[alias];
      // Only while the alias holds this output's value: another output may publish it last.
      if (
        isDeepStrictEqual(resolved.outputs[alias], now) &&
        isDeepStrictEqual(stored, currentState.outputs?.[name])
      ) {
        resolved.outputs[alias] = stored;
      }
    }
  }
  const templateHasSecretReference =
    resolved.templateHasSecretReference ||
    inheritSecretBearingTemplate === true ||
    (!everyConditionKnown && templateHasSecretDynamicReference(template));
  // An output served by a `NoEcho` source persists as `***`, so compare it as `***` on both sides;
  // an unchanged one is no change.
  const outputTemplateValues: Record<string, unknown> = Object.create(null) as Record<
    string,
    unknown
  >;
  for (const [name, definition] of Object.entries(effectiveTemplate.Outputs ?? {})) {
    outputTemplateValues[name] = (definition as { Value?: unknown } | undefined)?.Value;
  }
  const compareNoEchoOutputs = noEchoOutputsComparison(outputTemplateValues, {
    parameters: noEchoParameters,
    attributeIsNoEcho: recordDeclaresNoEchoAttribute,
    ...(knownConditions !== undefined && { conditions: knownConditions }),
  });
  /** The output and export names whose value the plan moves, as every other reader decides it. */
  const movedOutputKeys = async (readsMoved: (value: unknown) => boolean): Promise<Set<string>> => {
    const moved = new Set<string>();
    for (const [name, value] of Object.entries(outputTemplateValues)) {
      if (!Object.hasOwn(resolved.outputs, name) || !readsMoved(value)) continue;
      moved.add(name);
      const exported = (effectiveTemplate.Outputs?.[name] as { Export?: { Name?: unknown } })
        ?.Export?.Name;
      if (exported === undefined) continue;
      const alias = await resolveFn(structuredClone(exported)).catch(() => undefined);
      if (typeof alias === 'string' && resolved.exportNames.has(alias)) moved.add(alias);
    }
    return moved;
  };
  const diffOutputsAgainst = (
    movedKeys: ReadonlySet<string>,
    rawDesired: Record<string, unknown>,
    exportNames: ReadonlySet<string>,
    forceLegacyRecord = false
  ): OutputChange[] => {
    const { current: storedOutputs, desired } = compareNoEchoOutputs(
      currentState.outputs,
      rawDesired
    );
    return computeOutputsDiff(
      storedOutputs,
      desired,
      exportNames,
      resolved.secretSourceKeys,
      {
        declaredKeys: resolved.declaredKeys,
        templateHasSecretReference,
        forceLegacyRecord,
        secretBearingExportNames: resolved.secretBearingExportNames,
        refusedNoEchoExportNames: resolved.refusedNoEchoExportNames,
        exportNameReadsNoEcho: resolved.exportNameReadsNoEcho,
        storedExportNames: Array.isArray(currentState.exportNames)
          ? currentState.exportNames.filter((name): name is string => typeof name === 'string')
          : undefined,
      },
      movedKeys
    );
  };

  // Merge partial outputs only when the deploy takes the no-change path and failures mirror it;
  // else report no delta.
  const readsCreated = (value: unknown): boolean =>
    [...referencedLogicalIds({ Value: value })].some(
      (id) => changes.get(id)?.changeType === 'CREATE'
    );
  const warned = new Set<string>();
  const outputChangesAfter = async (nestedOutputs: MovedNestedOutputs): Promise<OutputChange[]> => {
    const readsMoved = movedValueReader({ ...plannedMoves, nestedOutputs });
    const against = diffOutputsAgainst.bind(undefined, await movedOutputKeys(readsMoved));
    if (!resolved.resolutionFailed) return against(resolved.outputs, resolved.exportNames);
    return outputChangesAfterResolutionFailure({
      diffCalculator,
      changes,
      resolved,
      everyConditionKnown,
      template,
      currentState,
      effectiveTemplate,
      outputsPassSecrets,
      noEchoSeed,
      diffOutputsAgainst: against,
      failedOutputMoves: [...resolved.failedOutputKeys].some(
        (name) =>
          Object.hasOwn(currentState.outputs ?? {}, name) &&
          readsMoved(outputTemplateValues[name]) &&
          !readsCreated(outputTemplateValues[name])
      ),
      stackName,
      warn: (message) => {
        if (!warned.has(message)) logger.warn(message);
        warned.add(message);
      },
    });
  };
  return {
    resolved,
    outputChanges: await outputChangesAfter(new Map()),
    outputChangesAfter,
    outputTemplateValues,
    compareNoEchoOutputs,
  };
}
