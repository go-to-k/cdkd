import { safeMsg } from '../../utils/display-safe.js';
import { onCopyRemoved } from './delete-gate.js';
import type { MovedIdCleanupQueue } from './replay-moved-id-cleanup.js';
import { shownLogicalId } from './messages.js';
import { settledReadersWhy, type NewCopyReaders } from './replay-scope.js';
import type { CompletedOperation } from './types.js';

/** A new copy a reversal kept in `supersededResources`, and what to do with it once decided. */
export interface KeptNewCopy {
  /** The kept copy's id, which a carried re-create moved off the op's (#9741). */
  physicalId: string;
  /** Deletes it and settles its entry; reports its own failure. */
  release: () => Promise<void>;
  /** Reports that it stays listed, and why. */
  keep: (why: string) => void;
}

/**
 * The new copies kept only for moved-off copies this replay's cleanup still deletes, or for each
 * other: once the cleanup is done, one that nothing reads any more is deleted too. Left to the next
 * deploy, it would still hold its name when that deploy creates the same resource again.
 */
export function keptUntilCleanup(
  queue: MovedIdCleanupQueue,
  readersOf: (op: CompletedOperation, peek: boolean) => NewCopyReaders,
  /** False when the last state save failed: state may still name the new copy as the record's. */
  stepSaved: (() => boolean) | undefined
) {
  const waiting = new Map<CompletedOperation, KeptNewCopy & { for: readonly string[] }>();
  const removed = new Set<string>();
  const unsubscribe = onCopyRemoved(queue, (logicalId) => removed.add(logicalId));
  const isWaiting = (logicalId: string): boolean =>
    [...waiting.keys()].some((op) => op.logicalId === logicalId);
  queue.awaitsCleanup = (row) =>
    [...waiting].some(
      ([op, kept]) => op.logicalId === row.logicalId && kept.physicalId === row.state.physicalId
    );
  const whyKept = (op: CompletedOperation, interrupted: boolean): string => {
    if (interrupted) return 'the rollback was interrupted before its delete';
    if (stepSaved?.() === false) return 'the state that no longer names it could not be saved';
    const readers = readersOf(op, true);
    const failed = readers.blocking.map(shownLogicalId).join(', ');
    if (failed !== '') return safeMsg`${failed} did not revert and may still use it`;
    const ids = readers.settled;
    if (ids.length === 0) return 'a moved-off id that used it was not deleted';
    const named = safeMsg`${ids.map(shownLogicalId).join(', ')}, ${settledReadersWhy({ ...readers, settled: ids })}`;
    return `${named}, still ${ids.length === 1 ? 'uses' : 'use'} it`;
  };
  /** Deletes what nothing reads now. A copy another waiting copy reads goes after that one. */
  const releaseFree = async (interrupted: () => boolean): Promise<boolean> => {
    let released = false;
    for (let progressed = true; progressed;) {
      progressed = false;
      for (const [op, kept] of [...waiting]) {
        if (interrupted() || stepSaved?.() === false) return released;
        const { blocking, settled } = readersOf(op, true);
        // Each copy it waited for was deleted: one given up or failing may still use it.
        if (blocking.length + settled.length > 0 || !kept.for.every((id) => removed.has(id))) {
          continue;
        }
        waiting.delete(op);
        progressed = released = true;
        await kept.release();
      }
    }
    return released;
  };
  return {
    /** Takes the copy over when the cleanup may free it; false leaves the report to the caller. */
    take: (op: CompletedOperation, kept: KeptNewCopy): boolean => {
      const { blocking, settled, settledListedQueued } = readersOf(op, true);
      if (blocking.length > 0 || settled.length === 0) return false;
      if (!settled.every((id) => settledListedQueued?.includes(id) === true || isWaiting(id))) {
        return false;
      }
      waiting.set(op, { ...kept, for: settled });
      return true;
    },
    /**
     * After the cleanup, which ran with `deferWaiting`: a moved-off id only a waiting copy reads
     * is still queued, and is decided once that copy is.
     */
    settle: async (
      interrupted: () => boolean,
      runCleanups: (deferWaiting?: boolean) => Promise<void>
    ): Promise<void> => {
      if (waiting.size === 0 && queue.pending.length === 0) {
        unsubscribe();
        return;
      }
      // A Ctrl-C during a release is recorded before the cleanup it stops, so the journal stays.
      while ((await releaseFree(interrupted)) && queue.pending.length > 0) {
        interrupted();
        await runCleanups(true);
      }
      if (queue.pending.length > 0) {
        interrupted();
        await runCleanups();
        await releaseFree(interrupted);
      }
      const stopped = waiting.size > 0 && interrupted();
      for (const [op, kept] of waiting) kept.keep(whyKept(op, stopped));
      waiting.clear();
      unsubscribe();
    },
  };
}
