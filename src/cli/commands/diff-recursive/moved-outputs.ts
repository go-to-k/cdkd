import {
  type MovedValueInput,
  movedValueReader,
  previewProducerValues,
  readsUnknownPreviewValue,
} from '../../../analyzer/cross-stack-preview.js';
import { isMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { unknownConditionNames } from './parameters-conditions.js';
import type { ComputeStackDiffOptions, StackDiffResult } from './types.js';

const printable = (value: unknown): string =>
  typeof value === 'object' ? JSON.stringify(value) : String(value);

/** Which outputs a parent must take as changed by this deploy. */
export function movedOutputsReader({
  plannedMoves,
  stackName,
  region,
  template,
  desiredOutputs,
  storedOutputs,
  outputTemplateValues,
  holdsSecret,
  noEchoOutputs,
  crossStackPreview,
}: {
  plannedMoves: MovedValueInput;
  stackName: string;
  region: string;
  template: CloudFormationTemplate;
  desiredOutputs: Record<string, unknown>;
  storedOutputs: Record<string, unknown> | undefined;
  outputTemplateValues: Readonly<Record<string, unknown>>;
  holdsSecret: (text: string) => boolean;
  noEchoOutputs: Set<string>;
  crossStackPreview: ComputeStackDiffOptions['crossStackPreview'];
}): StackDiffResult['movedOutputs'] {
  return (nestedOutputs, parentRow) => {
    const moved = new Set(
      previewProducerValues({
        ...plannedMoves,
        nestedOutputs,
        stackName,
        desiredOutputs,
        storedOutputs,
        exportNameOf: new Map(),
        holdsSecret,
        noEchoOutputs,
        ...(crossStackPreview && {
          readsUnknownPreview: (value: unknown) =>
            readsUnknownPreviewValue(crossStackPreview, region, value),
        }),
      }).outputs.keys()
    );
    const readsChangedParameter = movedValueReader({
      changes: new Map(),
      template: plannedMoves.template,
      ...(plannedMoves.settledConditions !== undefined && {
        settledConditions: plannedMoves.settledConditions,
      }),
      movedInputs: {
        parameters: parentRow.changedParameters,
        conditions: unknownConditionNames(template, parentRow.changedParameters),
      },
    });
    for (const [name, value] of Object.entries(outputTemplateValues)) {
      const stored = storedOutputs?.[name];
      // A masked output cannot be compared, so ask whether what feeds it changes.
      if (isMaskLeaf(stored) && readsChangedParameter(value)) moved.add(name);
      // A killed deploy can leave the nested stack's record ahead of the parent's.
      const recorded = parentRow.recordedAttributes?.[`Outputs.${name}`];
      if (
        stored !== undefined &&
        recorded !== undefined &&
        !isMaskLeaf(stored) &&
        !isMaskLeaf(recorded) &&
        printable(stored) !== printable(recorded)
      ) {
        moved.add(name);
      }
    }
    return moved;
  };
}
