import { type MovedGrantsInput, MovedReads } from '../../../analyzer/moved-grants.js';
import type { StackDiffResult } from './types.js';

/** What the permission check and the parent's own check read of the values this deploy moves. */
export function movedPermissionReads(
  input: Omit<MovedGrantsInput, 'nestedOutput'>,
  plannedOutputs: Readonly<Record<string, unknown>>
): Pick<StackDiffResult, 'settledOutput' | 'noteNestedOutputs'> & {
  movedGrants: MovedGrantsInput;
} {
  const nestedOutputsOf = new Map<string, StackDiffResult['settledOutput']>();
  const movedGrants: MovedGrantsInput = {
    ...input,
    nestedOutput: async (logicalId, output) => nestedOutputsOf.get(logicalId)?.(output),
  };
  const reads = new MovedReads(movedGrants);
  return {
    movedGrants,
    noteNestedOutputs: (logicalId, output) => {
      nestedOutputsOf.set(logicalId, output);
    },
    settledOutput: async (name) => {
      const output = input.template.Outputs?.[name] as { Value?: unknown } | undefined;
      if (output === undefined) return { kind: 'unknown' };
      return reads.valueOf(output.Value, () => Promise.resolve(plannedOutputs[name]));
    },
  };
}
