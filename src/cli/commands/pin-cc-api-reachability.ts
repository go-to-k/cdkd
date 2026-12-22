export interface PinCcApiStack {
  stackName: string;
  logicalIds: readonly string[];
}

export interface PinCcApiPartialMatch {
  logicalId: string;
  appliesTo: string[];
  absentFrom: string[];
}

export interface PinCcApiReachability {
  unmatched: string[];
  partial: PinCcApiPartialMatch[];
  errorMessage: string;
}

export function analyzePinCcApiReachability(
  pinnedLogicalIds: readonly string[],
  stacks: readonly PinCcApiStack[]
): PinCcApiReachability {
  const idSets = stacks.map((s) => ({ stackName: s.stackName, ids: new Set(s.logicalIds) }));
  const unmatched: string[] = [];
  const partial: PinCcApiPartialMatch[] = [];

  for (const logicalId of [...new Set(pinnedLogicalIds)]) {
    const appliesTo = idSets.filter((t) => t.ids.has(logicalId)).map((t) => t.stackName);
    const absentFrom = idSets.filter((t) => !t.ids.has(logicalId)).map((t) => t.stackName);
    if (appliesTo.length === 0) {
      unmatched.push(logicalId);
    } else if (absentFrom.length > 0) {
      partial.push({ logicalId, appliesTo, absentFrom });
    }
  }

  const errorMessage =
    unmatched.length === 0
      ? ''
      : `--pin-cc-api named ${unmatched.length} logical id(s) present in no stack of this run:\n` +
        unmatched.map((id) => `  - ${id}`).join('\n') +
        `\n  Stacks in this run: ${idSets.map((t) => t.stackName).join(', ')}` +
        `\n  Fix: pass the CFn-emitted logical id, not the CDK display path ` +
        `(\`cdkd synth\`, then read \`.Resources | keys\`). A resource inside a NESTED child ` +
        `stack cannot be pinned from its parent's deploy — name it in a deploy of that child.`;

  return { unmatched, partial, errorMessage };
}
