import type { RollbackJournalSegment } from '../types/rollback-journal.js';
import { importableOutputKeys, type ResourceState, type StackState } from '../types/state.js';
import { NESTED_STACK_ROW_TYPE, sameTags } from '../provisioning/stack-tags.js';
import { defineOwnKey, hasOwnKey } from '../utils/own-keys.js';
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
 * An `aws:` key CloudFormation refuses on a stack tag: no expected tag set equals a row holding it,
 * so the next deploy runs that row and records its real tags.
 */
export const UNKNOWN_NESTED_STACK_TAGS: Readonly<Record<string, string>> = Object.freeze({
  'aws:cdkd:unknown': 'true',
});

type Snapshot = Pick<RollbackJournalSegment, 'previousNestedStackTags'> | undefined;

function sameRecorded(
  a: Record<string, Record<string, string>>,
  b: Record<string, Record<string, string>> | undefined
): boolean {
  if (b === undefined) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((row) => hasOwnKey(b, row) && sameTags(a[row]!, b[row]!))
  );
}

type Resources = Record<string, ResourceState> | undefined;

function unknownRows(before: Snapshot, current: unknown, resources: Resources): Set<string> {
  return new Set([
    ...Object.keys(before?.previousNestedStackTags ?? {}),
    ...Object.keys(recordedNestedStackTagsOf({ nestedStackTags: current as never }) ?? {}),
    ...Object.entries(isPlainRecord(resources) ? resources : {})
      .filter(
        ([, record]) => isPlainRecord(record) && record['resourceType'] === NESTED_STACK_ROW_TYPE
      )
      .map(([row]) => row),
  ]);
}

/** Whether the child's revert must change its `nestedStackTags`: the run moved them. */
export function nestedStackTagsMoved(
  snapshot: Snapshot,
  current: unknown,
  resources: Resources
): boolean {
  if (snapshot === undefined) return false;
  const before = snapshot.previousNestedStackTags;
  const recorded = recordedNestedStackTagsOf({ nestedStackTags: current as never });
  if (before !== undefined) return !sameRecorded(before, recorded);
  return (
    recorded === undefined ||
    Object.keys(recorded).length > 0 ||
    unknownRows(snapshot, current, resources).size > 0
  );
}

/**
 * The child's success recorded this run's tags (#9538). A clean revert puts back the snapshot's;
 * any other save, or a snapshot without the field, marks every nested row unknown, so the next
 * deploy runs each one whatever its tags. No snapshot: the child never succeeded in this run.
 */
export function restoreNestedStackTags(
  state: Pick<StackState, 'nestedStackTags'> & { resources?: Record<string, ResourceState> },
  snapshot: Snapshot,
  current: unknown,
  revertedClean: boolean
): void {
  if (!nestedStackTagsMoved(snapshot, current, state.resources)) return;
  const before = snapshot!.previousNestedStackTags;
  if (revertedClean && before !== undefined) {
    if (Object.keys(before).length > 0) state.nestedStackTags = structuredClone(before);
    else delete state.nestedStackTags;
    return;
  }
  const rows = unknownRows(snapshot, current, state.resources);
  const unknown: Record<string, Record<string, string>> = {};
  for (const row of rows) defineOwnKey(unknown, row, { ...UNKNOWN_NESTED_STACK_TAGS });
  if (rows.size > 0) state.nestedStackTags = unknown;
  else delete state.nestedStackTags;
}
