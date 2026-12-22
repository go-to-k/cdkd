import type { StackState } from '../../../types/state.js';
import { redactForState, maskSecretsInText } from '../../../deployment/secret-redaction.js';
import { displayIdent, displayStackName, safeMsg } from '../../../utils/display-safe.js';
import {
  findUnrepairedCrossStackReadNames,
  type UnrepairedCrossStackReadName,
} from './cross-stack-findings.js';
import { allRecordedSecrets } from './outputs.js';
import type { ScrubStackRewriteInput } from './stack.js';

/**
 * Never redact `imports[].sourceStack` (destroy refusals match on it); the field set must match
 * the deploy's write side.
 */
export function repairCrossStackReadNames({
  state,
  outputSecrets,
  perResourceSecrets,
  orphanSecrets,
  prePassFindings,
  logger,
  shownStack,
}: Pick<
  ScrubStackRewriteInput,
  | 'outputSecrets'
  | 'perResourceSecrets'
  | 'orphanSecrets'
  | 'prePassFindings'
  | 'logger'
  | 'shownStack'
> & { state: StackState }): {
  newImports: StackState['imports'];
  newOutputReads: StackState['outputReads'];
  unrepairedReadNames: UnrepairedCrossStackReadName[];
  changed: number;
} {
  let changed = 0;
  const crossStackNeedles = allRecordedSecrets(outputSecrets, perResourceSecrets, orphanSecrets);
  const redactCrossStackName = (name: string): string =>
    redactForState(name, { provenance: 'value-scan', secrets: crossStackNeedles });
  const newImports = state.imports?.map((entry) => {
    const exportName = redactCrossStackName(entry.exportName);
    if (exportName === entry.exportName) return entry;
    changed++;
    return { ...entry, exportName };
  });
  const newOutputReads = state.outputReads?.map((entry) => {
    const sourceStack = redactCrossStackName(entry.sourceStack);
    const outputName = redactCrossStackName(entry.outputName);
    if (sourceStack === entry.sourceStack && outputName === entry.outputName) return entry;
    changed++;
    return { ...entry, sourceStack, outputName };
  });
  const unrepairedReadNames = findUnrepairedCrossStackReadNames(
    { imports: newImports, outputReads: newOutputReads },
    prePassFindings.performedReads,
    redactCrossStackName
  );
  for (const { list, index, entry } of unrepairedReadNames) {
    // Never print the stored name: it holds an old secret no needle can mask;
    // `outputReads[].sourceStack` may too.
    const producer =
      list === 'imports'
        ? `producer ${displayStackName(maskSecretsInText(entry.sourceStack, crossStackNeedles))}, `
        : '';
    logger.warn(
      safeMsg`Scrub of ${shownStack}: state.${list}[${index}] (${producer}${displayIdent(String(entry.sourceRegion))}) ` +
        `holds a cross-stack read name in plaintext that has the shape of a secret-bearing ` +
        `read in today's template but not the secret's current value — most likely a value ` +
        `from before the secret was ROTATED. Scrub cannot repair it (it matches only the ` +
        `current value) and does not print it; treat that earlier value as exposed. A deploy ` +
        safeMsg`that updates ${shownStack} rewrites this list from the reads it performs.`
    );
  }
  return { newImports, newOutputReads, unrepairedReadNames, changed };
}
