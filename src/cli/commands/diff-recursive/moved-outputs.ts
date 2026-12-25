import {
  type CrossStackPreview,
  markProducerTaint,
  type MovedValueInput,
  movedValueReader,
  previewProducerValues,
  recordProducerPreview,
} from '../../../analyzer/cross-stack-preview.js';
import { isMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { producerReadsSecretFedName } from './cross-stack-taint.js';
import { unknownConditionNames } from './parameters-conditions.js';
import type { StackDiffResult } from './types.js';

const printable = (value: unknown): string =>
  typeof value === 'object' ? JSON.stringify(value) : String(value);

type PreviewInput = Parameters<typeof previewProducerValues>[0];

type OwnOutputs = { planned: MovedValueInput } & Pick<
  PreviewInput,
  | 'stackName'
  | 'desiredOutputs'
  | 'storedOutputs'
  | 'holdsSecret'
  | 'noEchoOutputs'
  | 'readsUnknownPreview'
>;

/** Records what this stack's deploy gives the other stacks of the run. */
export async function previewOutputsForOthers(
  input: OwnOutputs & {
    preview: CrossStackPreview | undefined;
    record: boolean | undefined;
    region: string;
    resolve: (value: unknown) => Promise<unknown>;
    secretFedNames: ReadonlySet<string> | undefined;
    storedExportNames: readonly string[] | undefined;
  }
): Promise<void> {
  const { preview, record, region, resolve, secretFedNames, planned, ...outputs } = input;
  if (preview === undefined) return;
  const readsSecretFed = producerReadsSecretFedName(secretFedNames);
  const producer = {
    ...planned,
    ...outputs,
    ...(readsSecretFed && { readsSecretFedName: readsSecretFed }),
  };
  if (record) await recordProducerPreview(preview, region, resolve, producer);
  else if (readsSecretFed) await markProducerTaint(preview, resolve, producer);
}

/** Which outputs of this stack its deploy moves, for the parent row that reads them. */
export function movedOutputsReader(
  input: OwnOutputs & {
    declaredTemplate: CloudFormationTemplate;
    outputTemplateValues: Readonly<Record<string, unknown>>;
  }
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
