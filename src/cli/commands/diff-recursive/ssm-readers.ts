import {
  type MovedValueInput,
  movedValueReader,
  readsUnknownPreviewValue,
} from '../../../analyzer/cross-stack-preview.js';
import {
  holdsUnknownSsmWrite,
  plannedSsmWrites,
  readsWrittenSsm,
  type SsmWrites,
} from '../../../analyzer/run-ssm-writes.js';
import type { SsmWriteLookup } from '../../../deployment/intrinsic-resolver/previewed-ssm.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { unknownConditionNames } from './parameters-conditions.js';
import { templatesMayWriteSsm } from './run-written-ssm.js';
import type { ComputeStackDiffOptions, StackDiffResult } from './types.js';

type Reads = (value: unknown) => boolean;

/** Which values read an SSM parameter that this run writes before the stack deploys. */
export function ssmReadersOf(args: {
  template: CloudFormationTemplate;
  /** The template parameters that such an SSM parameter feeds. */
  fed: Set<string>;
  previewedSsm: SsmWriteLookup | undefined;
  ssmWritesBefore: SsmWrites;
  crossStackPreview: ComputeStackDiffOptions['crossStackPreview'];
  region: string;
}): { readsSsmFed: Reads; readsUnknownSsm: Reads; readsUnknownRunValue: Reads } {
  const { template, fed, previewedSsm, ssmWritesBefore, crossStackPreview, region } = args;
  const readsFedParameter = movedValueReader({
    changes: new Map(),
    template,
    movedInputs: { parameters: fed, conditions: unknownConditionNames(template, fed) },
  });
  const readsUnknownSsm: Reads = (value) =>
    holdsUnknownSsmWrite(ssmWritesBefore) &&
    readsWrittenSsm(value, previewedSsm, (write) => write.kind !== 'known');
  return {
    readsSsmFed: (value) => readsWrittenSsm(value, previewedSsm) || readsFedParameter(value),
    readsUnknownSsm,
    readsUnknownRunValue: (value) =>
      (crossStackPreview !== undefined &&
        readsUnknownPreviewValue(crossStackPreview, region, value)) ||
      readsUnknownSsm(value),
  };
}

/** What a nested stack's row reads and writes, given the nested outputs known so far. */
export function ssmWritesOf(args: {
  plannedMoves: MovedValueInput;
  resources: Record<string, ResourceState>;
  stackName: string;
  region: string;
  resolve: (value: unknown) => Promise<unknown>;
  readsUnknownSsm: Reads;
  readsUnknownRunValue: Reads;
  holdsSecret: (text: string) => boolean;
  gated: ReadonlySet<string>;
}): Pick<StackDiffResult, 'readsMoved' | 'ssmWrites'> {
  const { plannedMoves, readsUnknownSsm, readsUnknownRunValue } = args;
  // Asked again for every nested stack, and a failed read is not cached.
  const values = new Map<string, Promise<unknown>>();
  const resolveOnce = (value: unknown): Promise<unknown> => {
    const text = JSON.stringify(value);
    const held = values.get(text) ?? args.resolve(value);
    values.set(text, held);
    return held;
  };
  return {
    readsMoved: (nestedOutputs) => {
      const readsMoved = movedValueReader({ ...plannedMoves, nestedOutputs });
      return (value) => readsMoved(value) || readsUnknownSsm(value);
    },
    ssmWrites: (nestedOutputs) => {
      const readsMoved = movedValueReader({ ...plannedMoves, nestedOutputs });
      return plannedSsmWrites({
        stackName: args.stackName,
        region: args.region,
        changes: plannedMoves.changes,
        template: plannedMoves.template,
        resources: args.resources,
        resolve: resolveOnce,
        readsUnknown: (value) => readsMoved(value) || readsUnknownRunValue(value),
        holdsSecret: args.holdsSecret,
        gated: args.gated,
        mayWriteFrom: (rows) => templatesMayWriteSsm(() => [rows]),
      });
    },
  };
}
