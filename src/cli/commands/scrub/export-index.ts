import { holdsMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import type { CdkdError } from '../../../utils/error-handler.js';
import type { ExportIndexStore, ExportIndexEntry } from '../../../state/export-index-store.js';
import { carriesDynamicReference } from '../../../deployment/intrinsic-function-resolver.js';
import { displayIdent } from '../../../utils/display-safe.js';
import { ScrubIndexInvariantError, ScrubRefusalError } from './errors.js';

export type ExportIndexFinding =
  | { kind: 'converge'; exportName: string; stateValue: unknown; entryValue: unknown }
  | { kind: 'absent'; exportName: string; entryValue: unknown };

export interface ExportIndexRepairPlan {
  examined: string[];
  findings: ExportIndexFinding[];
}

/**
 * Converge onto state.outputs, not live secrets (may be rotated); ownership comes from producer
 * fields, never the name.
 */
export function planExportIndexRepair(
  entries: ReadonlyMap<string, ExportIndexEntry>,
  stackName: string,
  producerRegion: string,
  outputs: Record<string, unknown> | undefined
): ExportIndexRepairPlan {
  const examined: string[] = [];
  const findings: ExportIndexFinding[] = [];
  for (const [exportName, entry] of entries) {
    if (entry.producerStack !== stackName || entry.producerRegion !== producerRegion) continue;
    examined.push(exportName);
    if (outputs === undefined || !Object.hasOwn(outputs, exportName)) {
      findings.push({ kind: 'absent', exportName, entryValue: entry.value });
      continue;
    }
    const stateValue = outputs[exportName];
    // Converge only onto an expression or mask; never move plaintext into the shared index.
    if (!carriesDynamicReference(stateValue) && !holdsMaskLeaf(stateValue)) continue;
    if (JSON.stringify(entry.value) === JSON.stringify(stateValue)) continue;
    findings.push({ kind: 'converge', exportName, stateValue, entryValue: entry.value });
  }
  return { examined, findings };
}

/**
 * `patchEntry` returns false rather than throwing on failure, so unwritten entries must raise this
 * error.
 */
export function exportIndexIncompleteError(
  unwritten: ReadonlyArray<{ region: string; shown: string }>,
  unreadable: ReadonlyArray<{ region: string; reason: string }>,
  dryRun: boolean
): CdkdError {
  const parts: string[] = [dryRun ? 'no state written (--dry-run)' : 'state.json complete'];
  if (unwritten.length > 0) {
    parts.push(
      `${unwritten.length} exports index entr${unwritten.length === 1 ? 'y' : 'ies'} unwritten ` +
        `(${unwritten.map((u) => `${u.shown} in ${displayIdent(u.region)}`).join(', ')})`
    );
  }
  if (unreadable.length > 0) {
    parts.push(
      `${unreadable.length} region(s) whose exports index could not be read ` +
        `(${unreadable.map((u) => `${displayIdent(u.region)}: ${u.reason}`).join('; ')})`
    );
  }
  return new ScrubRefusalError(
    `${parts.join('; ')}. Re-run the same command once the cause is cleared: each entry is ` +
      `written only while its value differs from the producer's state.outputs, so a re-run ` +
      `writes the remainder and leaves the rest alone.`,
    'SCRUB_EXPORT_INDEX_INCOMPLETE'
  );
}

/**
 * Runs outside the stack lock (exports.json has its own If-Match); keep `exportIndex` out of
 * scrub's resolve contexts.
 */
export async function repairExportIndexForStack(
  store: ExportIndexStore,
  stackName: string,
  producerRegion: string,
  outputs: Record<string, unknown> | undefined,
  opts: {
    dryRun: boolean;
    onWriteAttempt?: () => void;
    holdsCredential?: ((value: unknown) => boolean) | undefined;
  }
): Promise<ExportIndexRepairPlan & { unwritten: string[] }> {
  const entries = await store.readPersistedEntries();
  if (!entries) return { examined: [], findings: [], unwritten: [] };
  const plan = planExportIndexRepair(entries, stackName, producerRegion, outputs);
  const unwritten: string[] = [];
  if (opts.dryRun) return { ...plan, unwritten };
  for (const finding of plan.findings) {
    if (finding.kind !== 'converge') continue;
    const entry = entries.get(finding.exportName);
    if (!entry) {
      throw new ScrubIndexInvariantError(
        'exports index repair: a planned entry is absent from the snapshot it was planned from'
      );
    }
    // Value only, never index membership; `requireOwner` rechecks ownership on every retry,
    // against concurrent deploys.
    opts.onWriteAttempt?.();
    const { credential: _carried, ownText: _judged, ...owner } = entry;
    const converged: ExportIndexEntry = {
      ...owner,
      value: finding.stateValue,
      ...(opts.holdsCredential?.(finding.stateValue) === true && { credential: true as const }),
    };
    const written = await store.patchEntry(finding.exportName, converged, {
      requireOwner: { producerStack: stackName, producerRegion },
    });
    if (!written) unwritten.push(finding.exportName);
  }
  return { ...plan, unwritten };
}
