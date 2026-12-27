import type { RollbackJournal, RollbackJournalSegment } from '../types/rollback-journal.js';
import { splitImportedOps } from '../types/rollback-journal.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../types/state.js';
import {
  isSegmentSupersededBySuccess,
  supersededJournalSegmentsOf,
} from '../types/state/superseded-journal-segments.js';
import { recordHoldsUnsentWork } from '../state/nested-child-record.js';
import { safeMsg } from '../utils/display-safe.js';
import { pasteableCommand } from '../utils/pasteable-command.js';
import { nestedChildStackName, NESTED_PENDING_PARENT_REASON } from './nested-child-journal.js';
import {
  appliedNothing,
  revertSkipsFailedCreate,
} from './deploy-engine/rollback/applied-nothing.js';
import type { FailedOperation } from './rollback-executor.js';
import { deepEqual } from './rollback-executor/plan/classify.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';
const MAX_DEPTH = 32;

export type JournalReader = (stackName: string, region: string) => Promise<RollbackJournal | null>;

export type StateReader = (
  stackName: string,
  region: string
) => Promise<Pick<StackState, 'resources'> | undefined>;

type Segments = readonly RollbackJournalSegment[];
/** `any`: the run is unknown, so every segment of the child's journal counts. */
type Runs = ReadonlySet<string> | 'any';

/**
 * The recorded nested stacks whose own update an earlier deploy left unfinished. A failed update
 * never reaches the parent's record, so the parent's diff cannot see it. Reads a child's journal
 * only when the parent's journal names that child, or cannot be read (`null`).
 */
export async function unfinishedNestedChildren(args: {
  segments: Segments | null | undefined;
  state: Pick<StackState, 'resources' | 'supersededJournalSegments'>;
  template: Pick<CloudFormationTemplate, 'Resources'>;
  stackName: string;
  region: string;
  loadJournal: JournalReader;
  loadState: StateReader;
}): Promise<ReadonlySet<string>> {
  const { state, template, stackName, region, loadJournal, loadState } = args;
  const unfinished = new Set<string>();
  if (args.segments === undefined || args.segments?.length === 0) return unfinished;
  const segments = walkable(args.segments);
  const stamp = supersededJournalSegmentsOf(state);
  const open = segments?.filter((s) => !isSegmentSupersededBySuccess(stamp, s));
  await Promise.all(
    declaredNestedRows(state, template).map(async ([logicalId, record]) => {
      const child = nestedChildStackName(stackName, logicalId);
      const left =
        open === undefined
          ? await childLeftUnfinished(child, region, 'any', loadJournal, false)
          : await rowLeftUnfinished(open, logicalId, record, child, region, loadJournal, loadState);
      if (left) unfinished.add(logicalId);
    })
  );
  return unfinished;
}

/** For `cdkd diff`, which reads the journal only of a stack that records a nested stack. */
export async function unfinishedNestedChildrenInBackend(args: {
  state: Pick<StackState, 'resources' | 'supersededJournalSegments'>;
  template: Pick<CloudFormationTemplate, 'Resources'>;
  stackName: string;
  region: string;
  loadJournal: JournalReader;
  loadState: StateReader;
}): Promise<ReadonlySet<string>> {
  const { state, template, stackName, region, loadJournal } = args;
  if (declaredNestedRows(state, template).length === 0) return new Set();
  let segments: Segments | null | undefined;
  try {
    segments = (await loadJournal(stackName, region))?.segments;
  } catch {
    segments = null;
  }
  return unfinishedNestedChildren({ ...args, segments });
}

function declaredNestedRows(
  state: Pick<StackState, 'resources'>,
  template: Pick<CloudFormationTemplate, 'Resources'>
): Array<[string, ResourceState]> {
  return Object.entries(state.resources ?? {}).filter(
    ([logicalId, record]) =>
      record?.resourceType === NESTED_STACK_TYPE &&
      Object.hasOwn(template.Resources ?? {}, logicalId)
  );
}

async function rowLeftUnfinished(
  segments: Segments,
  logicalId: string,
  record: ResourceState,
  child: string,
  region: string,
  loadJournal: JournalReader,
  loadState: StateReader
): Promise<boolean> {
  let runs = new Set<string>();
  let any = false;
  let failed = false;
  for (const segment of segments) {
    if (segment.operations.some((op) => isRow(op, logicalId) && landed(op, record))) {
      runs = new Set();
      any = false;
      failed = false;
    }
    for (const op of splitImportedOps(segment.failedOperations ?? [], segment).replay) {
      if (!isRow(op, logicalId) || op.changeType === 'CREATE') continue;
      failed = true;
      if (appliedNothing(op)) continue;
      // A child's destroy writes no segment of its own.
      if (op.changeType === 'DELETE') return true;
      if (segment.runId === undefined) any = true;
      else runs.add(segment.runId);
    }
    if (segment.supersededLogicalIds?.includes(logicalId) === true) {
      runs = new Set();
      any = false;
      failed = false;
    }
  }
  if (!failed) return false;
  const open = any || runs.size > 0;
  if (open && (await childLeftUnfinished(child, region, any ? 'any' : runs, loadJournal, true))) {
    return true;
  }
  // The child's own clean rollback can leave a value that only its record marks to be sent again.
  try {
    return recordHoldsUnsentWork(await loadState(child, region));
  } catch {
    return open;
  }
}

function isRow(op: { logicalId: string; resourceType: string }, logicalId: string): boolean {
  return op.logicalId === logicalId && op.resourceType === NESTED_STACK_TYPE;
}

/**
 * Whether a later completed update of the row still stands. An update that changed no property
 * reads the same reverted or not, so it proves nothing.
 */
function landed(
  op: RollbackJournalSegment['operations'][number],
  record: Pick<ResourceState, 'properties'>
): boolean {
  return (
    op.properties !== undefined &&
    deepEqual(op.properties, record.properties) &&
    !deepEqual(op.previousState?.properties, op.properties)
  );
}

/** A malformed journal reads as one that cannot be read: it must not stop a deploy. */
function walkable(segments: unknown): Segments | null {
  const lists = (s: unknown): boolean => {
    const { operations, failedOperations } = (s ?? {}) as Record<string, unknown>;
    return (
      Array.isArray(operations) &&
      (failedOperations === undefined || Array.isArray(failedOperations))
    );
  };
  return Array.isArray(segments) && segments.every(lists) ? (segments as Segments) : null;
}

/** `unproven`: the answer when the child's journal says nothing about the runs asked for. */
async function childLeftUnfinished(
  child: string,
  region: string,
  runs: Runs,
  loadJournal: JournalReader,
  unproven: boolean,
  depth = 0
): Promise<boolean> {
  if (depth >= MAX_DEPTH) return unproven;
  let segments: Segments | null;
  try {
    segments = walkable((await loadJournal(child, region))?.segments ?? []);
  } catch {
    return unproven;
  }
  if (segments === null) return unproven;
  const own = segments.filter(
    (s) => runs === 'any' || (s.runId !== undefined && runs.has(s.runId))
  );
  if (own.length === 0) return unproven;
  for (const segment of own) {
    if (await segmentLeftUnfinished(segment, child, region, runs, loadJournal, depth)) return true;
  }
  return false;
}

async function segmentLeftUnfinished(
  segment: RollbackJournalSegment,
  child: string,
  region: string,
  runs: Runs,
  loadJournal: JournalReader,
  depth: number
): Promise<boolean> {
  // The child finished, but the parent's record of it was never saved.
  if (segment.reason === NESTED_PENDING_PARENT_REASON) return runs !== 'any';
  if (splitImportedOps(segment.operations, segment).replay.length > 0) return true;
  // The rollback put back everything else, and reverted a failed update its provider marked.
  const reverted = segment.reason === 'auto-rollback-clean';
  for (const op of splitImportedOps(segment.failedOperations ?? [], segment).replay) {
    if (!mayHaveChangedARecord(op)) continue;
    if (op.resourceType !== NESTED_STACK_TYPE || op.changeType !== 'UPDATE') {
      if (reverted && op.changeType !== 'CREATE') continue;
      return true;
    }
    const below = segment.runId === undefined ? 'any' : new Set([segment.runId]);
    const grandchild = nestedChildStackName(child, op.logicalId);
    if (await childLeftUnfinished(grandchild, region, below, loadJournal, true, depth + 1)) {
      return true;
    }
  }
  return false;
}

/** A failed create no record names is settled by the journal, not by a deploy of its stack. */
function mayHaveChangedARecord(op: FailedOperation): boolean {
  if (op.changeType !== 'CREATE') return !appliedNothing(op);
  return !revertSkipsFailedCreate(op) && op.physicalIdRecoveredFromError === undefined;
}

/**
 * Whether dropping the parent's record of the failed update of `child` would hide what that update
 * left behind. `strict` throws when the child's journal cannot be read.
 */
export async function failedChildHoldsOperations(args: {
  child: string;
  region: string;
  runId: string | undefined;
  loadJournal: JournalReader;
  strict: boolean;
}): Promise<boolean> {
  const { child, region, runId, loadJournal, strict } = args;
  let unread: { error: unknown } | undefined;
  const load: JournalReader = async (stackName, stackRegion) => {
    try {
      return await loadJournal(stackName, stackRegion);
    } catch (error) {
      unread ??= { error };
      throw error;
    }
  };
  const runs = runId === undefined ? 'any' : new Set([runId]);
  const holds = await childLeftUnfinished(child, region, runs, load, false);
  if (strict && unread !== undefined) throw unread.error;
  return holds;
}

export function unionOfRows(
  a: ReadonlySet<string> | undefined,
  b: ReadonlySet<string> | undefined
): ReadonlySet<string> {
  return new Set([...(a ?? []), ...(b ?? [])]);
}

export function markUnfinishedChildRuns(
  changes: ReadonlyMap<string, ResourceChange>,
  unfinished: ReadonlySet<string> | undefined
): void {
  for (const logicalId of unfinished ?? []) {
    const change = changes.get(logicalId);
    if (change?.nestedChildHeal === true) change.nestedChildUnfinished = true;
  }
}

export function unfinishedChildNote(logicalId: string): string {
  return (
    safeMsg`Nested stack ${logicalId}: an earlier deploy left its update unfinished, so it is ` +
    `deployed again even if its template and parameters did not change`
  );
}

/** For a nested stack that cannot run: cdkd holds no value to pass to it. */
export function unfinishedChildSkippedWarning(stackName: string, logicalId: string): string {
  return (
    safeMsg`${logicalId}: an earlier deploy left the update of this nested stack unfinished, and ` +
    `this deploy does not run it again, because its Parameters read a value cdkd stores masked. ` +
    `Its resources may still hold the earlier deploy's values. Compare them with: ` +
    pasteableCommand(
      'cdkd diff',
      [{ value: stackName.split('~')[0]!, hole: 'stack' }],
      ['--recursive']
    ).command +
    `. To deploy it again, change the nested stack and the resource that value comes from in one deploy.`
  );
}
