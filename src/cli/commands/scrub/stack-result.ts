import {
  printingCorpusOf,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import {
  secretSafeKeyDisplay,
  type SecretSafeKeyDisplay,
} from '../../../deployment/outputs-export-alias.js';
import type { NestedChildScrubTarget } from './nested.js';
import { addStoredStringLeaves } from './outputs.js';

export interface ScrubStackResult {
  /** Must reach the caller, or `--dry-run --fail` reports clean over resources it never read. */
  malformedResources?: true;
  malformedOutputs?: true;
  malformedOrphans?: true;

  malformedOrphanRows?: true;
  malformedResourceRows?: true;
  recordsChanged: number;
  secretsFound: number;
  secretBearingKeys: number;
  unverifiableReads: number;
  /** Subset of unverifiableReads that exits 2 regardless of --fail. */
  unverifiableProducerRecords: number;
  unverifiableLeaves: number;
  unrepairedReadNames: number;
  unverifiableNoEchoRecords?: number;
  droppedOutputKeys?: number;
  keptReadOutputKeys?: number;
  keptAliasOutputKeys?: number;
  /** Exits 2 regardless of --fail. */
  droppedOutputReadersUnverified?: true;
  /**
   * Under --dry-run this must be the post-scrub bag: the persisted one holds plaintext that would
   * compare equal to the index entry.
   */
  outputs?: Record<string, unknown> | undefined;
  holdsCredential?: ((value: unknown) => boolean) | undefined;
  /**
   * An export name can hold secret plaintext: print it only through this, never with just a
   * control-character strip.
   */
  exportNameDisplay: (exportName: string, alsoMask?: unknown) => SecretSafeKeyDisplay;
  nestedChildren: NestedChildScrubTarget[];
  resolveRecordedExpressions: (value: unknown) => unknown;
  holdsRecordedPlaintext: (value: unknown) => boolean;
  noRecord?: true;
  historyPurged?: true;
}

/** Printing only: the secret-bearing key scan reads the secrets map alone. */
export function exportNameDisplayOver(
  outputSecrets: RecordedSecretValues,
  extra?: RecordedSecretValues,
  withheld?: ReadonlySet<string>
): (exportName: string, alsoMask?: unknown) => SecretSafeKeyDisplay {
  const corpus = new Map([...printingCorpusOf(outputSecrets), ...(extra ?? [])]);
  return (exportName, alsoMask) => {
    if (withheld?.has(exportName)) return { kind: 'withheld' };
    if (alsoMask === undefined) return secretSafeKeyDisplay(exportName, corpus);
    const withValue = new Map(corpus);
    addStoredStringLeaves(alsoMask, withValue);
    return secretSafeKeyDisplay(exportName, withValue);
  };
}
