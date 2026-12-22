import { dynamicReferenceTokens } from '../../../deployment/secret-redaction.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import type { StateImportEntry, StateOutputReadEntry } from '../../../types/state.js';
import { escapeRegExp } from '../../../utils/regexp.js';

export interface CrossStackPrePassFindings {
  unverifiable: string[];
  /**
   * Subset of `unverifiable` from unreadable producer `outputs`: these exit 2 even without
   * `--fail`.
   */
  damagedProducerRecords: string[];
  /**
   * Names here are plaintext, as the resolver recorded them; `canRefuse` is whether the read's
   * position can refuse the stack.
   */
  performedReads: PerformedCrossStackReads;
}

export interface PerformedCrossStackReads {
  imports: Array<{ entry: StateImportEntry; canRefuse: boolean }>;
  outputReads: Array<{ entry: StateOutputReadEntry; canRefuse: boolean }>;
}

export interface UnrepairedCrossStackReadName {
  list: 'imports' | 'outputReads';
  index: number;
  /** May hold a secret this run cannot mask: never print its names. */
  entry: StateImportEntry | StateOutputReadEntry;
}

function literalParts(value: string, tokens: readonly string[]): string[] {
  const parts: string[] = [];
  let cursor = 0;
  for (const token of tokens) {
    const at = value.indexOf(token, cursor);
    parts.push(value.slice(cursor, at));
    cursor = at + token.length;
  }
  parts.push(value.slice(cursor));
  return parts;
}

function crossStackNameFit(stored: unknown, currentRedacted: string): 'equal' | 'wildcard' | 'no' {
  if (typeof stored !== 'string') return 'no';
  const tokens = dynamicReferenceTokens(currentRedacted);
  if (tokens.length === 0) return stored === currentRedacted ? 'equal' : 'no';
  // Check before the regex: its greedy groups can split a token containing a literal separator.
  const storedTokens = dynamicReferenceTokens(stored);
  if (
    storedTokens.length === tokens.length &&
    literalParts(stored, storedTokens).join('\u0000') ===
      literalParts(currentRedacted, tokens).join('\u0000')
  ) {
    return storedTokens.every((t, i) => t === tokens[i]) ? 'equal' : 'no';
  }
  let pattern = '^';
  let cursor = 0;
  for (const token of tokens) {
    const at = currentRedacted.indexOf(token, cursor);
    pattern += `${escapeRegExp(currentRedacted.slice(cursor, at))}([\\s\\S]+)`;
    cursor = at + token.length;
  }
  pattern += `${escapeRegExp(currentRedacted.slice(cursor))}$`;
  const match = new RegExp(pattern).exec(stored);
  if (!match) return 'no';
  const filled = match.slice(1).map((f) => f ?? '');
  const holdsText = filled.some((f) => {
    const inner = dynamicReferenceTokens(f);
    return !(inner.length === 1 && inner[0] === f);
  });
  return holdsText ? 'wildcard' : 'no';
}

export function findUnrepairedCrossStackReadNames(
  stored: {
    imports?: readonly StateImportEntry[] | undefined;
    outputReads?: readonly StateOutputReadEntry[] | undefined;
  },
  performed: PerformedCrossStackReads,
  redact: (name: string) => string
): UnrepairedCrossStackReadName[] {
  const found: UnrepairedCrossStackReadName[] = [];
  const region = (r: unknown): string => canonicalizeRegion(String(r));

  const currentImports = performed.imports.map(({ entry, canRefuse }) => ({
    sourceStack: entry.sourceStack,
    sourceRegion: region(entry.sourceRegion),
    exportName: redact(entry.exportName),
    canRefuse,
  }));
  const importKey = (e: {
    sourceStack: unknown;
    sourceRegion: unknown;
    exportName: unknown;
  }): string => JSON.stringify([e.sourceStack, region(e.sourceRegion), e.exportName]);
  const reproducedImports = new Set(currentImports.map(importKey));
  const secretImports = currentImports.filter(
    (c) => c.canRefuse && dynamicReferenceTokens(c.exportName).length > 0
  );
  (stored.imports ?? []).forEach((entry, index) => {
    if (reproducedImports.has(importKey(entry))) return;
    const flagged = secretImports.some(
      (c) =>
        c.sourceStack === entry.sourceStack &&
        c.sourceRegion === region(entry.sourceRegion) &&
        crossStackNameFit(entry.exportName, c.exportName) === 'wildcard'
    );
    if (flagged) found.push({ list: 'imports', index, entry });
  });

  const currentOutputReads = performed.outputReads.map(({ entry, canRefuse }) => ({
    sourceStack: redact(entry.sourceStack),
    sourceRegion: region(entry.sourceRegion),
    outputName: redact(entry.outputName),
    canRefuse,
  }));
  const outputReadKey = (e: {
    sourceStack: unknown;
    sourceRegion: unknown;
    outputName: unknown;
  }): string => JSON.stringify([e.sourceStack, region(e.sourceRegion), e.outputName]);
  const reproducedOutputReads = new Set(currentOutputReads.map(outputReadKey));
  const secretOutputReads = currentOutputReads.filter(
    (c) =>
      c.canRefuse &&
      (dynamicReferenceTokens(c.sourceStack).length > 0 ||
        dynamicReferenceTokens(c.outputName).length > 0)
  );
  (stored.outputReads ?? []).forEach((entry, index) => {
    if (reproducedOutputReads.has(outputReadKey(entry))) return;
    const flagged = secretOutputReads.some((c) => {
      if (c.sourceRegion !== region(entry.sourceRegion)) return false;
      const fits = [
        crossStackNameFit(entry.sourceStack, c.sourceStack),
        crossStackNameFit(entry.outputName, c.outputName),
      ];
      return !fits.includes('no') && fits.includes('wildcard');
    });
    if (flagged) found.push({ list: 'outputReads', index, entry });
  });
  return found;
}
