import type { RollbackJournalSegment } from '../types/rollback-journal.js';
import { importableOutputKeys, type StackState } from '../types/state.js';
import { recordedNestedStackTagsOf } from './nested-stack-tags.js';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What a nested child's success segment keeps of its record, for its parent's revert. */
export function nestedPendingSnapshot(
  state: Pick<
    StackState,
    'outputs' | 'exportNames' | 'imports' | 'outputReads' | 'nestedStackTags'
  >,
  /**
   * Omit a refused export name (key and export), so a child revert cannot republish an alias
   * spelling a NoEcho value.
   */
  refusesExportName: (name: string) => boolean
): Pick<
  RollbackJournalSegment,
  'previousOutputs' | 'previousCrossStackReads' | 'previousNestedStackTags'
> {
  const outputs: Record<string, unknown> = {
    ...(isPlainRecord(state.outputs) ? state.outputs : {}),
  };
  let exportNames = Array.isArray(state.exportNames) ? [...state.exportNames] : undefined;
  const refused = new Set(importableOutputKeys(state).filter((name) => refusesExportName(name)));
  if (refused.size > 0) {
    for (const name of refused) Reflect.deleteProperty(outputs, name);
    if (exportNames !== undefined) exportNames = exportNames.filter((name) => !refused.has(name));
  }
  const tags = recordedNestedStackTagsOf(state);
  return {
    previousOutputs: {
      outputs,
      ...(exportNames !== undefined && { exportNames }),
    },
    previousCrossStackReads: {
      ...(Array.isArray(state.imports) && { imports: [...state.imports] }),
      ...(Array.isArray(state.outputReads) && { outputReads: [...state.outputReads] }),
    },
    // A malformed field is left out: the revert then drops the child's, which re-runs each row.
    ...(tags !== undefined && { previousNestedStackTags: structuredClone(tags) }),
  };
}

/**
 * The child's success recorded this run's tags. A clean revert puts back the snapshot's; any other
 * save, or a snapshot without the field, drops them so the next deploy runs every tagged row
 * (#9538). No snapshot: the child never succeeded in this run, so its record is left as it is.
 */
export function restoreNestedStackTags(
  state: Pick<StackState, 'nestedStackTags'>,
  snapshot: Pick<RollbackJournalSegment, 'previousNestedStackTags'> | undefined,
  revertedClean: boolean
): void {
  if (snapshot === undefined) return;
  const tags = snapshot.previousNestedStackTags;
  if (revertedClean && tags !== undefined && Object.keys(tags).length > 0) {
    state.nestedStackTags = structuredClone(tags);
  } else {
    delete state.nestedStackTags;
  }
}
