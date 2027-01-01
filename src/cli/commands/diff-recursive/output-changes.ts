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
import { bindingSkippedOutputs } from '../../../analyzer/skipped-outputs.js';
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
import { exportNameText } from '../../../deployment/intrinsic-resolver/number-text.js';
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
  readsUnknownRunValue,
  nestedStacksWalked,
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
  resolveInto: (
    bag: RecordedSecretValues,
    onMaskServed?: () => string | undefined
  ) => (value: unknown) => Promise<unknown>;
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
  /** Reads what another stack or resource of the run writes, so state has no value for it. */
  readsUnknownRunValue: (value: unknown) => boolean;
  nestedStacksWalked: boolean;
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
  const readsMovedBeforeWalk = movedValueReader(plannedMoves);
  const waitsForDeploy = (value: unknown): boolean =>
    readsMovedBeforeWalk(value) || readsUnknownRunValue(value);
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
    heldVersionSources(stateForDiff.resources),
    waitsForDeploy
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
      const alias = exportNameText(
        await resolveInto(new Map())(structuredClone(exported)).catch(() => undefined)
      );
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
  const diffOutputsAgainst = (
    moves: { movedKeys: ReadonlySet<string>; unprovenKeys: ReadonlySet<string> },
    rawDesired: Record<string, unknown>,
    exportNames: ReadonlySet<string>,
    forceLegacyRecord = false
  ): OutputChange[] => {
    const { current: storedOutputs, desired } = compareNoEchoOutputs(
      currentState.outputs,
      rawDesired
    );
    return computeOutputsDiff(storedOutputs, desired, exportNames, resolved.secretSourceKeys, {
      declaredKeys: resolved.declaredKeys,
      templateHasSecretReference,
      forceLegacyRecord,
      secretBearingExportNames: resolved.secretBearingExportNames,
      refusedNoEchoExportNames: resolved.refusedNoEchoExportNames,
      exportNameReadsNoEcho: resolved.exportNameReadsNoEcho,
      storedExportNames: Array.isArray(currentState.exportNames)
        ? currentState.exportNames.filter((name): name is string => typeof name === 'string')
        : undefined,
      ...moves,
    });
  };

  // Merge partial outputs only when the deploy takes the no-change path and failures mirror it;
  // else report no delta.
  const outputChangesAfter = (
    nestedOutputs: MovedNestedOutputs,
    warn: (message: string) => void = (message) => logger.warn(message)
  ): OutputChange[] => {
    const readsMoved = movedValueReader({ ...plannedMoves, nestedOutputs });
    const waits = (name: string): boolean =>
      readsMoved(outputTemplateValues[name]) || readsUnknownRunValue(outputTemplateValues[name]);
    const movedKeys = new Set(
      [...resolved.owners]
        .filter(([, owner]) =>
          resolved.pendingOutputs.has(owner)
            ? waits(owner)
            : readsMoved(outputTemplateValues[owner])
        )
        .map(([key]) => key)
    );
    const against = diffOutputsAgainst.bind(undefined, {
      movedKeys,
      unprovenKeys: new Set(
        [...resolved.owners]
          .filter(
            ([key, owner]) =>
              resolved.pendingOutputs.has(owner) ||
              (movedKeys.has(key) && readsOtherStack(outputTemplateValues[owner]))
          )
          .map(([key]) => key)
      ),
    });
    if (!resolved.failedOtherwise && [...resolved.pendingOutputs].every(waits)) {
      const desired = Object.assign(Object.create(null), resolved.outputs) as Record<
        string,
        unknown
      >;
      for (const [key, owner] of resolved.owners) {
        if (resolved.pendingOutputs.has(owner)) desired[key] = undefined;
      }
      return against(desired, new Set([...resolved.exportNames, ...resolved.pendingExportNames]));
    }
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
      failedOutputMoves: [...resolved.pendingOutputs].some(
        (name) => Object.hasOwn(currentState.outputs ?? {}, name) && waits(name)
      ),
      stackName,
      warn,
    });
  };
  return {
    resolved,
    // The walk settles the rows, so only its pass may warn.
    outputChanges: outputChangesAfter(new Map(), nestedStacksWalked ? () => undefined : undefined),
    outputChangesAfter,
    outputTemplateValues,
    compareNoEchoOutputs,
  };
}

/** This stack's masks do not know what another stack's record holds in plaintext. */
function readsOtherStack(value: unknown): boolean {
  return /"Fn::(ImportValue|GetStackOutput)":/.test(JSON.stringify(value) ?? '');
}
