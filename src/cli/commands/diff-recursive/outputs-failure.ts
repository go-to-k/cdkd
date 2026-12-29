import { verbosePointerSentence } from '../../../utils/aws-failure-text.js';
import { stripForDisplay } from '../../../utils/regexp.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { StackState } from '../../../types/state.js';
import { importableOutputKeys } from '../../../types/state.js';
import {
  keptWholeReasonText,
  mergeNoChangeOutputs,
} from '../../../deployment/no-change-outputs-merge.js';
import { DiffCalculator } from '../../../analyzer/diff-calculator.js';
import {
  isWholeSecretReferenceToken,
  resolveTemplateOutputs,
  templateLetsConditionsReachOutputs,
  type OutputChange,
} from '../../../analyzer/outputs-diff.js';
import {
  carriedExportAliasExposure,
  noEchoParameterValueSeed,
} from '../../../deployment/outputs-export-alias.js';
import type { RecordedSecretValues } from '../../../deployment/secret-redaction.js';

export function outputChangesAfterResolutionFailure({
  diffCalculator,
  changes,
  resolved,
  everyConditionKnown,
  template,
  currentState,
  effectiveTemplate,
  outputsPassSecrets,
  noEchoSeed,
  diffOutputsAgainst,
  failedOutputMoves,
  stackName,
  warn,
}: {
  diffCalculator: DiffCalculator;
  changes: Awaited<ReturnType<DiffCalculator['calculateDiff']>>;
  resolved: Awaited<ReturnType<typeof resolveTemplateOutputs>>;
  everyConditionKnown: boolean;
  template: CloudFormationTemplate;
  currentState: StackState;
  effectiveTemplate: CloudFormationTemplate;
  outputsPassSecrets: RecordedSecretValues;
  noEchoSeed: ReturnType<typeof noEchoParameterValueSeed>;
  diffOutputsAgainst: (
    rawDesired: Record<string, unknown>,
    exportNames: ReadonlySet<string>,
    forceLegacyRecord?: boolean
  ) => OutputChange[];
  /** A recorded output is among the failed ones because the plan moves what it reads. */
  failedOutputMoves: boolean;
  stackName: string;
  warn: (message: string) => void;
}): OutputChange[] {
  let outputChanges: OutputChange[] = [];
  const resourcesChange = diffCalculator.hasChanges(changes);
  const merge =
    resolved.failuresMirrorDeploy &&
    everyConditionKnown &&
    !templateLetsConditionsReachOutputs(template) &&
    !resourcesChange
      ? mergeNoChangeOutputs({
          persisted: currentState.outputs ?? {},
          resolved: withFailedOutputsUndefined(resolved.outputs, resolved.failedOutputKeys),
          declaredOutputs: effectiveTemplate.Outputs,
          previousExportNames: new Set(importableOutputKeys(currentState)),
          resolvedExportNames: [...resolved.exportNames],
          refusesCarriedAlias: (_outputKey, exportName) =>
            carriedExportAliasExposure(exportName, outputsPassSecrets, noEchoSeed) === undefined
              ? undefined
              : 'refused',
        })
      : undefined;
  if (merge?.kind === 'merged') {
    // A carried key hides what its resolved value showed: withhold old values unless its stored
    // value is one whole secret token.
    const storedOutputs = currentState.outputs ?? {};
    const withheld = merge.carriedKeys.some(
      (key) => !isWholeSecretReferenceToken(storedOutputs[key])
    );
    outputChanges = diffOutputsAgainst(merge.outputs, new Set(merge.exportNames), withheld);
    const failed = [...resolved.failedOutputKeys];
    const isStored = (key: string): boolean =>
      Object.prototype.hasOwnProperty.call(storedOutputs, key);
    const compared = failed.filter(isStored);
    const unstored = failed.filter((key) => !isStored(key));
    const names = (keys: string[]): string => keys.map(stripForDisplay).join(', ');
    const explainWithheld =
      withheld && outputChanges.some((change) => change.oldValueRedacted === true);
    warn(
      `Outputs of stack ${stripForDisplay(stackName)}: ${failed.length} output(s) could not be resolved for this diff.` +
        (compared.length > 0 ? ` Compared at their stored values: ${names(compared)}.` : '') +
        (unstored.length > 0 ? ` No stored value under their own names: ${names(unstored)}.` : '') +
        ` The next deploy may write a value for any of them it can resolve.` +
        (explainWithheld
          ? ` Previous values in this Outputs section are withheld because a value carried from state for a failed output is not a secret reference, so this diff cannot rule out legacy plaintext in state. That reason no longer applies once every failed output resolves, though other legacy-plaintext checks still can withhold them.`
          : '')
    );
  } else {
    const wouldHaveChanged = diffOutputsAgainst(resolved.outputs, resolved.exportNames).filter(
      (change) => !resolved.failedKeys.has(change.name)
    );
    if (failedOutputMoves || wouldHaveChanged.length > 0) {
      warn(
        `Outputs of stack ${stripForDisplay(stackName)} may have changed, but one or more could not be resolved ` +
          `against current state — omitting the Outputs section from this diff. ` +
          (merge?.kind === 'kept'
            ? keptWholeReasonText(merge.reason)
            : resourcesChange
              ? verbosePointerSentence().trim()
              : `The stack has no resource change; this diff cannot preview what the deploy does with the outputs that failed here.`)
      );
    }
  }
  return outputChanges;
}

/**
 * A failed output must be present as `undefined`: mergeNoChangeOutputs reads an absent key as
 * removed.
 */
function withFailedOutputsUndefined(
  outputs: Record<string, unknown>,
  failedOutputKeys: ReadonlySet<string>
): Record<string, unknown> {
  const bag = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(outputs)) bag[key] = value;
  for (const key of failedOutputKeys) bag[key] = undefined;
  return bag;
}
