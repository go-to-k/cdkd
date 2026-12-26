import {
  type MovedValueInput,
  movedValueReader,
  previewProducerValues,
} from '../../../analyzer/cross-stack-preview.js';
import { isMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { unknownConditionNames } from './parameters-conditions.js';
import type { StackDiffResult } from './types.js';

const printable = (value: unknown): string =>
  typeof value === 'object' ? JSON.stringify(value) : String(value);

type PreviewInput = Parameters<typeof previewProducerValues>[0];

/** Which outputs of this stack its deploy moves, for the parent row that reads them. */
export function movedOutputsReader(
  input: {
    planned: MovedValueInput;
    declaredTemplate: CloudFormationTemplate;
    outputTemplateValues: Readonly<Record<string, unknown>>;
  } & Pick<
    PreviewInput,
    | 'stackName'
    | 'desiredOutputs'
    | 'storedOutputs'
    | 'holdsSecret'
    | 'noEchoOutputs'
    | 'readsUnknownPreview'
  >
): StackDiffResult['movedOutputs'] {
  const { planned, declaredTemplate, outputTemplateValues, ...preview } = input;
  return (nestedOutputs, parentRow) => {
    const moved = new Set(
      previewProducerValues({
        ...planned,
        ...preview,
        nestedOutputs,
        exportNameOf: new Map(),
      }).outputs.keys()
    );
    const readsChangedParameter = movedValueReader({
      changes: new Map(),
      template: planned.template,
      ...(planned.settledConditions !== undefined && {
        settledConditions: planned.settledConditions,
      }),
      movedInputs: {
        parameters: parentRow.changedParameters,
        conditions: unknownConditionNames(declaredTemplate, parentRow.changedParameters),
      },
    });
    for (const [name, value] of Object.entries(outputTemplateValues)) {
      const stored = preview.storedOutputs?.[name];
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
