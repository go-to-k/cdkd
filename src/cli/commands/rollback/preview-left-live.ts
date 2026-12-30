import type { ResourceState } from '../../../types/state.js';
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../deployment/rollback-executor/types.js';
import { seedMayBeLive } from '../../../deployment/rollback-executor/left-live-seed.js';
import {
  holdingEntries,
  type LeftLiveReaders,
} from '../../../deployment/rollback-executor/replay-moved-id-cleanup.js';
import type { RollbackJournalSegment } from '../../../types/rollback-journal.js';
import { isPasteableIdent } from '../../../utils/display-safe.js';

/** A completed or failed plan row: what the gate asks of its step. */
interface GateItem {
  readonly action: string;
  readonly op: { readonly logicalId: string };
}

/** A row that sends nothing, so it neither sends a delete the gate asks nor leaves a copy live. */
const inert = (item: GateItem): boolean =>
  item.action.startsWith('skip') ||
  item.action.startsWith('refuse-') ||
  item.action === 'restore-policies';

/** A plain delete notes no copy: a delete that fails keeps its record. */
const PLAIN_DELETES: ReadonlySet<string> = new Set([
  'delete',
  'delete-with-final-snapshot',
  'delete-failed-create',
  'delete-failed-create-with-final-snapshot',
]);

/**
 * Whether the run's delete registry (delete-gate.ts) may hold a delete. Its seeds are a failed op's
 * attempt, a saved read, a copy a completed op made, a listed copy, and any copy a row other than a
 * plain delete leaves live (a kept new copy, a Retain or orphaned record, a partial replacement). Once one may
 * be there, every later row that may send a delete is the run's to decide: the plan does not guess
 * which copy reads what. A copy never holds its own logical id's delete (`movedIdReaders`).
 */
export class PlannedGate {
  /** The logical ids whose copies the registry may hold. */
  private readonly seeds = new Set<string>();
  /** Those a confirmed delete never retires: an attempt, a saved read, a listed copy, a row's. */
  private readonly fixed = new Set<string>();
  /** The ids only the current completed pass seeded: the run retires those copies alone. */
  private pass = new Set<string>();

  private note(ids: Iterable<string>, fixed = true): void {
    for (const id of ids) {
      this.seeds.add(id);
      if (fixed) this.fixed.add(id);
    }
  }

  /** The listed copies the run starts with: one naming an id a replacement moves off holds it. */
  startWith(listed: readonly { readonly logicalId: string }[]): void {
    this.note(listed.map((row) => row.logicalId));
  }

  /** A nested child's run notes every segment's saved reads before it replays one. */
  startChild(journal: readonly RollbackJournalSegment[]): void {
    for (const segment of journal) this.noteSavedReads(segment);
  }

  /** As `segmentCleanupOptions`: a segment's failed ops' attempts and its saved reads. */
  noteSegment(segment: RollbackJournalSegment): void {
    this.note((segment.failedOperations ?? []).map((op) => op.logicalId));
    this.noteSavedReads(segment);
  }

  private noteSavedReads(segment: RollbackJournalSegment): void {
    for (const read of segment.leftLiveReads ?? []) {
      this.note([...read.readers, ...(read.leftBy ?? []).map((copy) => copy.logicalId)]);
    }
  }

  /** As the run's completed-op pass, before it acts: the copies `seedMayBeLive` seeds. */
  noteCompleted(
    view: Record<string, ResourceState>,
    completed: readonly CompletedOperation[],
    alongside: readonly FailedOperation[] | undefined
  ): void {
    const queue = { leftLiveReaders: [] as LeftLiveReaders };
    seedMayBeLive(queue, view, { completed, alongside });
    // A copy its own record still names holds nothing until a row changes that record, and a row
    // that does seeds its id itself.
    const ids = holdingEntries({ ...queue, records: view }).map((seed) => seed.logicalId);
    this.pass = new Set(ids.filter((id) => !this.seeds.has(id)));
    this.note(ids, false);
  }

  /**
   * In run order, the rows that may send a delete while the registry may hold one. A row the plan
   * keeps sends none, but what it keeps may be left live.
   */
  held<T extends GateItem>(
    plan: readonly T[],
    kept: (item: T) => boolean = () => false,
    afterCompleted: (item: T) => boolean = () => false
  ): Set<T> {
    const out = new Set<T>();
    for (const item of plan) {
      if (inert(item)) continue;
      const { logicalId } = item.op;
      if (!kept(item) && (afterCompleted(item) || [...this.seeds].some((id) => id !== logicalId))) {
        out.add(item);
      }
      if (!PLAIN_DELETES.has(item.action)) this.note([logicalId]);
      // The delete the plan is sure of lands, and retires the copy its own pass seeded.
      else if (item.action === 'delete' && !out.has(item) && this.pass.has(logicalId)) {
        this.pass.delete(logicalId);
        if (!this.fixed.has(logicalId)) this.seeds.delete(logicalId);
      }
    }
    return out;
  }
}

/** A row decided at run time whose child main's plan never reads: the plan reads none either. */
export const childNotPreviewed = (indent: string, childStackName: string): string =>
  `${indent}(${isPasteableIdent(childStackName) ? `nested stack ${childStackName}` : 'its nested stack'}: ` +
  'its revert is decided at run time, so the plan does not preview it)';
