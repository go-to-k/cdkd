import {
  type CrossStackPreview,
  markProducerTaint,
  type MovedNestedOutputs,
  type MovedValueInput,
  movedValueReader,
  previewProducerValues,
  recordProducerPreview,
} from '../../../analyzer/cross-stack-preview.js';
import { inOuterCutScope } from '../../../deployment/secret-redaction/cut-parameter-scope.js';
import {
  holdsMaskLeaf,
  isMaskLeaf,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';
import {
  attributeReads,
  maskedReadRunNote,
  needsDigest,
  outputDigestsFor,
  recordedDigest,
  runStacksForMaskedReads,
  secretParameterReads,
  writtenInputsOf,
} from '../../../deployment/nested-output-digests.js';
import { noEchoParameterNamesOf } from '../../../deployment/deploy-engine/noecho.js';
import { passedSecretParametersOf } from '../../../deployment/noecho-value-macs.js';
import type { MaskedInputSources } from '../../../deployment/masked-property-fingerprints.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { StackState } from '../../../types/state.js';
import { producerReadsSecretFedName } from './cross-stack-taint.js';
import { unknownConditionNames } from './parameters-conditions.js';
import { maskPassedSecretOutputs } from './passed-secret-display.js';
import type { ComputeStackDiffOptions, DiffTreeNode, StackDiffResult } from './types.js';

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

/** Plans the runs of nested stacks that the deploy makes for the masked outputs it reads. */
export function planMaskedReadRuns(
  { changes, effectiveTemplate }: Pick<StackDiffResult, 'changes' | 'effectiveTemplate'>,
  { resources }: Pick<StackState, 'resources'>,
  nestedChild: boolean,
  logger: { info(line: string): void }
): void {
  const rows = runStacksForMaskedReads(changes, effectiveTemplate, resources, nestedChild);
  for (const row of rows) logger.info(maskedReadRunNote(row));
}

/** What each unchecked output of a nested stack is built from now; no keyed hash is made. */
async function outputInputsNow(
  template: CloudFormationTemplate,
  storedOutputs: Readonly<Record<string, unknown>> | undefined,
  inputs: MaskedInputSources,
  given: Pick<
    ComputeStackDiffOptions,
    'inheritedInputs' | 'inheritedNoEchoParameters' | 'previewMaskedInputs'
  >
): Promise<ReadonlyMap<string, string>> {
  const names = Object.keys(storedOutputs ?? {}).filter((name) =>
    needsDigest(storedOutputs![name])
  );
  if (given.previewMaskedInputs === true || names.length === 0) return new Map();
  const inheritedNoEcho = given.inheritedNoEchoParameters ?? new Set<string>();
  const classes = given.inheritedInputs?.classes;
  const digests = await outputDigestsFor(template, names, {
    inputs,
    ...secretParameterReads({
      noEcho: [...noEchoParameterNamesOf(template), ...inheritedNoEcho],
      passedSecret: passedSecretParametersOf({
        template,
        // Bound here or not, the parent passes it.
        parameterValues: Object.fromEntries([...(classes?.keys() ?? [])].map((name) => [name, ''])),
        passedClasses: classes,
        inheritedNoEcho,
        nestedChild: true,
      }),
      texts: given.inheritedInputs?.texts,
      conditions: inputs.conditions,
    }),
    macs: () => Promise.resolve(undefined),
  });
  return new Map(
    Object.entries(digests).map(([name, digest]) => [name, writtenInputsOf(digest)!] as const)
  );
}

/** Which outputs of this stack its deploy moves, for the parent row that reads them. */
export async function movedOutputsReader(
  input: OwnOutputs & {
    declaredTemplate: CloudFormationTemplate;
    outputTemplateValues: Readonly<Record<string, unknown>>;
    inputSources: MaskedInputSources;
    options: ComputeStackDiffOptions;
  }
): Promise<StackDiffResult['movedOutputs']> {
  const { planned, declaredTemplate, outputTemplateValues, inputSources, options, ...preview } =
    input;
  const inputsNow = await outputInputsNow(
    planned.template,
    preview.storedOutputs,
    inputSources,
    options
  );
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
    // Nothing in the run gives a value that only an unchanged resource's `***` stands for.
    const suppliedByDeploy = (value: unknown): boolean =>
      attributeReads(value).every(([id, attribute]) => {
        const row = planned.state?.resources[id];
        return (
          row === undefined ||
          row.resourceType === 'AWS::CloudFormation::Stack' ||
          planned.changes.get(id)?.changeType === 'UPDATE' ||
          !holdsMaskLeaf(row.attributes?.[attribute])
        );
      });
    const readsPlannedMove = movedValueReader({ ...planned, nestedOutputs });
    for (const [name, value] of Object.entries(outputTemplateValues)) {
      const stored = preview.storedOutputs?.[name];
      // A masked output cannot be compared, so ask whether what feeds it changes.
      if (isMaskLeaf(stored) && readsChangedParameter(value)) moved.add(name);
      // A killed deploy can leave the nested stack's record ahead of the parent's.
      const attribute = `Outputs.${name}`;
      const before = writtenInputsOf(recordedDigest(parentRow.record, attribute));
      const now = inputsNow.get(name);
      if (before !== undefined && now !== undefined) {
        if (before !== now && suppliedByDeploy(value)) moved.add(name);
        // The mask makes the preview differ from the record.
        else if (holdsMaskLeaf(stored) && !readsPlannedMove(value)) moved.delete(name);
      }
      const recorded = parentRow.recordedAttributes?.[attribute];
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

/** Rewrites a node's output rows once its nested stacks are walked; bound to the stack's scope. */
export function outputRowsAfterWalk(
  stackDiff: Pick<StackDiffResult, 'outputChangesAfter'>,
  template: CloudFormationTemplate,
  passedSecretNames: ReadonlySet<string>
): (node: DiffTreeNode, nestedOutputs: MovedNestedOutputs) => void {
  const rowsAfter = inOuterCutScope(stackDiff.outputChangesAfter);
  return (node, nestedOutputs) => {
    const rows = rowsAfter(nestedOutputs);
    node.outputChanges = maskPassedSecretOutputs(rows, template, passedSecretNames);
  };
}
