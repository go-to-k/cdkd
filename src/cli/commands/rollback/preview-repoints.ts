import type {
  CompletedOperation,
  FailedOperation,
} from '../../../deployment/rollback-executor/types.js';
import type { RollbackPlanItem } from '../../../deployment/rollback-executor.js';
import { isReplacementOp } from '../../../deployment/rollback-executor/plan.js';
import { isCustomResourceType } from '../../../deployment/export-change-guard.js';
import type { ResourceState } from '../../../types/state.js';
import {
  repointReplacesLabel,
  type PlannedHold,
  type PlannedReader,
  type PlannedRepoints,
} from './preview-holds.js';
import { safe } from './render.js';
import {
  splitImportedOps,
  type RestoredRecords,
  type RollbackJournalSegment,
} from '../../../types/rollback-journal.js';
import {
  NESTED_PENDING_PARENT_REASON,
  newerJournalIds,
} from '../../../deployment/nested-child-journal.js';
import { carrySupersededIds } from '../../../state/s3-state-backend/shared.js';
import {
  leftNewCopies,
  noteLeftCopies,
  takeLeftCopies,
  type RevisionMoves,
} from '../../../deployment/rollback-executor/revision-readers.js';

/**
 * An op after a row the run decides at run time: what it meets depends on that row, so the plan
 * names the most it may do, never less.
 */
export function undecidedLabel(op: CompletedOperation | FailedOperation): string {
  const head = `  - (decided at run time) ${safe(op.logicalId)} (${safe(op.resourceType)}) —`;
  // Any op may then meet a record an earlier row moved, and refuse (classify.ts `refuse-*`).
  const tail = 'or be REFUSED, which keeps the journal), depending on what an earlier row leaves';
  if (op.changeType === 'CREATE') {
    return `${head} may delete it (or orphan it, or keep it, ${tail}`;
  }
  if (isReplacementOp(op as CompletedOperation)) {
    return (
      `${head} may re-create or re-adopt its old resource and delete the new one (or keep or ` +
      `retain it, ${tail}`
    );
  }
  // replay-moved-id-cleanup.ts: a custom resource's revert may move its id and delete the old one.
  return isCustomResourceType(op.resourceType)
    ? `${head} may revert it and delete a physical id it moves off (or skip it, ${tail}`
    : `${head} may revert it (or skip it, ${tail}`;
}

/**
 * Each re-pointed reader is shown at its own row when the segment has one, else after the first
 * row that may move it, as the sweep runs.
 */
export function readersByUpstream(
  plan: readonly RollbackPlanItem[],
  readers: readonly PlannedReader[]
): Map<RollbackPlanItem, PlannedReader[]> {
  const out = new Map<RollbackPlanItem, PlannedReader[]>();
  for (const reader of readers) {
    const after =
      plan.find((item) => item.op.logicalId === reader.logicalId) ??
      plan.find((item) => reader.upstreams.includes(item.op.logicalId)) ??
      plan[plan.length - 1];
    if (after === undefined) continue;
    out.set(after, [...(out.get(after) ?? []), reader]);
  }
  return out;
}

/** The re-points shown with a row: its own op's moved replay, and the readers swept after it. */
export function rowRepoints(
  view: Record<string, ResourceState>,
  item: RollbackPlanItem,
  readersAfter: ReadonlyMap<RollbackPlanItem, PlannedReader[]>,
  repoints: PlannedRepoints
): PlannedReader[] {
  const own = repoints.reaches(item.op, view[item.op.logicalId]);
  return [...(own === undefined ? [] : [own]), ...(readersAfter.get(item) ?? [])];
}

/** A skip row whose own op a re-point reaches shows the re-point instead of the skip. */
export function relabels(item: RollbackPlanItem, moved: readonly PlannedReader[]): boolean {
  return repointReplacesLabel(item.action) && moved.some((r) => r.logicalId === item.op.logicalId);
}

/**
 * Past a row decided at run time the plan's records are its guess, so the newer-reader check it
 * runs over them may pass where the run's refuses.
 */
export const UNDECIDED_REFUSAL =
  '    May be REFUSED at run time: what an earlier row decided at run time leaves decides ' +
  "whether a newer segment's resource reads what this segment changes";

/** As `UNDECIDED_REFUSAL`, where the run holds what a newer resource reads and runs the rest. */
export const UNDECIDED_HOLD =
  '    May be HELD at run time: what an earlier row decided at run time leaves decides which ' +
  "operations of this segment a newer segment's resource reads, and the run holds them";

/** Ends a possible hold's line when an earlier undecided row may leave more for the run to hold. */
export const UNDECIDED_MORE =
  '; and what an earlier row decided at run time leaves may hold other operations of this segment';

/** Ends a possible hold's line when this segment's failed pass may move what its ops read. */
export const MOVED_MORE =
  '; and a resource this rollback may move may hold other operations of this segment';

/** As `MOVED_REFUSAL`, where the run holds what a newer resource reads and runs the rest. */
export const MOVED_HOLD =
  '    May be HELD at run time: a resource this rollback may move is read here or by a newer ' +
  "segment's resource, so which operations of this segment a newer resource reads, which the run " +
  'holds, is decided when the run meets it';

/** The newer-reader check a move may trip, which the plan cannot evaluate before the run moves. */
export const MOVED_REFUSAL =
  '    May be REFUSED at run time: a resource this rollback may move is read here or by a newer ' +
  "segment's resource, so the check that no newer resource reads what this segment changes is " +
  'decided when the run meets it';

/**
 * The ops the plan's own verdict holds, outside a tail: they re-create nothing. A delete-first
 * reversal moves its readers onto the live copy all the same (replay-completed.ts `runOp`).
 */
export function keptOps(
  plan: readonly RollbackPlanItem[],
  held: ReadonlyMap<RollbackPlanItem, PlannedHold>,
  /** Whether the row shows its worst case: its hold may then not keep it. */
  tail: (op: CompletedOperation) => boolean,
  view: Record<string, ResourceState>
): Set<CompletedOperation> {
  const out = new Set<CompletedOperation>();
  for (const item of plan) {
    if (tail(item.op)) continue;
    const hold = held.get(item);
    // Its move is old id to the live copy's, none when the two ids are one (#5096).
    const moves =
      item.op.oldDeletedBeforeCreate === true &&
      view[item.op.logicalId]?.physicalId !== item.op.previousState?.physicalId;
    if (keeps(hold) && !moves) out.add(item.op);
  }
  return out;
}

/** A hold that leaves the record on the deploy's copy. */
export function keeps(hold: PlannedHold | undefined): boolean {
  return hold === 'held' || hold === 'in-use';
}

export function heldLabel(item: RollbackPlanItem, hold: 'held' | 'in-use'): string {
  const head = `${safe(item.op.logicalId)} (${safe(item.op.resourceType)})`;
  return hold === 'held'
    ? `  - keep     ${head} — a resource the rollback keeps still uses it, so it is left as ` +
        `the deploy made it`
    : `  - (REFUSED) ${head} — a resource the rollback keeps still uses its new copy: the ` +
        `rollback stops here and keeps the journal`;
}

/** The run's own verdict on a row's readers, written into its plan line. */
export function holdLabel(label: string, hold: PlannedHold | undefined): string {
  if (hold === 'kept-listed') {
    return label.replace(/delete new/, 'keep new listed for the next deploy, which still reads it');
  }
  if (hold === 'runtime') {
    return label.replace(/^ {2}- /, '  - (decided at run time; if not kept) ');
  }
  return label;
}

/** A planned segment by its timestamp and run: another run may share a timestamp. */
export const plannedKey = (segment: Pick<RollbackJournalSegment, 'timestamp' | 'runId'>): string =>
  `${segment.timestamp}|${segment.runId ?? ''}`;

/**
 * The ids a child's newer segments wrote that its planned proofs may not cover at run time. A
 * proof an earlier pass saved counts only while the record still matches it, and the run drops a
 * parent segment's planned pending segments, carrying their proofs down, only once that pass
 * warned of nothing: the run's own check over every journal it may hold. And the run strips a
 * failed op whose revert lands before the pop.
 */
export function childDoubts(
  all: readonly RollbackJournalSegment[],
  segment: RollbackJournalSegment,
  planned: ReadonlyMap<string, RestoredRecords>,
  /** The failed ops the child's run replays, by segment: only those may it strip. */
  replayed: ReadonlyMap<RollbackJournalSegment, readonly { logicalId: string }[]>,
  records: Readonly<Record<string, ResourceState>>,
  /** The segments this pass replays: their proofs are the run's in memory, never dropped yet. */
  pass: readonly RollbackJournalSegment[]
): string[] {
  const at = all.indexOf(segment);
  const newer = all.slice(at + 1);
  const saved = newer.filter((g) => !pass.includes(g) && planned.has(plannedKey(g)));
  // A displaced op always warns, so its pass never settles and its segments stay.
  const runs = [
    ...new Set(
      saved
        .filter((g) => g.reason === NESTED_PENDING_PARENT_REASON)
        .map((g) => g.runId)
        .filter((runId) =>
          saved.every(
            (g) => g.runId !== runId || splitImportedOps(g.operations, g).displaced.length === 0
          )
        )
    ),
  ].reverse();
  const journals =
    runs.length > MAX_DROP_RUNS
      ? undefined
      : Array.from({ length: 2 ** runs.length }, (_, bits) =>
          runs.filter((_, b) => bits & (2 ** b))
        );
  return [
    ...(journals === undefined
      ? [
          ...newerIdsAsSaved(all, segment, planned, records, pass, saved, []),
          ...saved.flatMap((g) => [
            ...g.operations.map((op) => op.logicalId),
            ...(g.supersededLogicalIds ?? []),
          ]),
        ]
      : journals.flatMap((drop) => [
          ...newerIdsAsSaved(all, segment, planned, records, pass, saved, drop),
        ])),
    // A failed op voids a proof only on an id a newer segment completed or this one supersedes.
    ...newer.flatMap((n) =>
      (replayed.get(n) ?? [])
        .filter(
          (op) =>
            newer.some((m) => m.operations.some((done) => done.logicalId === op.logicalId)) ||
            (segment.supersededLogicalIds ?? []).includes(op.logicalId)
        )
        .map((op) => op.logicalId)
    ),
  ];
}

/** Past this many parent runs whose drop is decided at run time, every id they wrote is in doubt. */
const MAX_DROP_RUNS = 6;

/** As the run's journal once `drop`'s parent segments popped (newest first) and settled. */
function newerIdsAsSaved(
  all: readonly RollbackJournalSegment[],
  segment: RollbackJournalSegment,
  planned: ReadonlyMap<string, RestoredRecords>,
  records: Readonly<Record<string, ResourceState>>,
  pass: readonly RollbackJournalSegment[],
  saved: readonly RollbackJournalSegment[],
  drop: readonly (string | undefined)[]
): Set<string> {
  let kept = all.map((g) => {
    const copy = structuredClone(g);
    if (saved.includes(g)) copy.ownRestoredRecords = planned.get(plannedKey(g))!;
    return { from: g, copy };
  });
  for (const runId of drop) {
    const next: typeof kept = [];
    for (const entry of kept) {
      const dropped =
        saved.includes(entry.from) &&
        entry.from.runId === runId &&
        entry.from.reason === NESTED_PENDING_PARENT_REASON;
      if (dropped) carrySupersededIds(entry.copy, next.at(-1)?.copy);
      else next.push(entry);
    }
    kept = next;
  }
  const target = kept.find((entry) => entry.from === segment)!.copy;
  const from = new Map(kept.map((entry) => [entry.copy, entry.from]));
  return newerJournalIds(
    kept.map((entry) => entry.copy),
    target,
    records,
    (n) => (pass.includes(from.get(n)!) ? planned.get(plannedKey(n)) : undefined)
  );
}

/** The plan actions the run counts as a skip or a failure: the op leaves the record's copy. */
const NOT_UNDONE: ReadonlySet<string> = new Set([
  'unrecoverable-delete',
  'skip-mismatch',
  'skip-absent',
  'refuse-stale-update',
  'refuse-replacement-routing',
]);

/** As the run's pop: what this segment leaves in the record is no older op's copy (#9446). */
export function markPlannedLeft(
  moves: RevisionMoves,
  plan: readonly RollbackPlanItem[],
  held: ReadonlyMap<RollbackPlanItem, PlannedHold>,
  view: Record<string, ResourceState>,
  segment: Parameters<typeof takeLeftCopies>[1]
): void {
  const notUndone = new Set(
    plan
      .filter((item) => keeps(held.get(item)) || NOT_UNDONE.has(item.action))
      .map((item) => item.op)
  );
  noteLeftCopies(
    moves,
    leftNewCopies(
      plan.map((item) => item.op),
      view,
      (op) => notUndone.has(op as RollbackPlanItem['op'])
    )
  );
  // Binds the older segments as the pop's carry does; a failed op not replayed leaves its copy.
  takeLeftCopies(moves, segment, view);
}

/** By child, what each segment this preview already planned (by timestamp) puts back. */
const PLANNED = new WeakMap<RevisionMoves, Map<string, RestoredRecords>>();

export function plannedSegments(moves: RevisionMoves): Map<string, RestoredRecords> {
  let planned = PLANNED.get(moves);
  if (planned === undefined) {
    planned = new Map();
    PLANNED.set(moves, planned);
  }
  return planned;
}
