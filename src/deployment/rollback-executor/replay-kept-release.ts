import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import { namesSameResource } from '../superseded-resources.js';
import { safeMsg } from '../../utils/display-safe.js';
import { shownLogicalId } from './messages.js';
import type { NewCopyReaders } from './replay-scope.js';
import type { RollbackExecutorContext, RollbackReplayResult } from './types.js';

/** A copy a step kept for its readers, with the delete the step would have sent unheld. */
export interface KeptCopy {
  readonly copy: ResourceState;
  /** True only once the copy is confirmed gone; it re-checks for a record holding its id. */
  readonly release?: (() => Promise<boolean>) | undefined;
}

export interface KeptRelease {
  readonly logicalId: string;
  readonly copy: ResourceState;
  readonly release: () => Promise<boolean>;
  /** The listed copies that read it at the keep: each must be confirmed deleted. */
  readonly listedReaders: readonly SupersededResourceRecord[];
  /** The created resources kept in state that read it at the keep: each must be released. */
  readonly keptReaders: readonly string[];
  /** Main's full check, run now: true when nothing holds the copy. */
  readonly unheld: () => boolean;
}

/**
 * Whether a keep may be released later: every reader holding it is a listed copy or a created
 * resource this replay kept, either of which a delete at the end of the run can remove.
 */
export function releasableKeep(readers: NewCopyReaders): boolean {
  const removable = new Set([...(readers.settledListed ?? []), ...(readers.settledKept ?? [])]);
  return (
    readers.blocking.length === 0 &&
    readers.settled.length > 0 &&
    readers.settled.every((id) => removable.has(id)) &&
    [
      readers.settledLost,
      readers.settledOrphaned,
      readers.settledStarted,
      readers.settledHeldKeys,
      readers.failedCopies,
    ].every((ids) => (ids?.length ?? 0) === 0) &&
    readers.credentialHold?.() === undefined
  );
}

/**
 * After the moved-id cleanup: releases, in fixpoint order, each kept copy whose readers at its keep
 * are all confirmed deleted and that main's full reader check, run now, no longer holds. Any doubt,
 * an interrupt included, leaves the keep as it was.
 */
export async function releaseKeptCopies(
  kept: KeptRelease[],
  scope: {
    /** Copies the cleanup confirmed deleted. */
    readonly deleted: readonly ResourceState[];
    readonly isInterrupted: () => boolean;
    readonly ctx: Pick<RollbackExecutorContext, 'logger'>;
    readonly result: RollbackReplayResult;
  }
): Promise<void> {
  const gone = [...scope.deleted];
  const released = new Set<string>();
  const ready = (entry: KeptRelease): boolean =>
    entry.listedReaders.every((row) => gone.some((g) => namesSameResource(g, row.state))) &&
    entry.keptReaders.every((id) => released.has(id)) &&
    entry.unheld();
  for (let progress = true; progress;) {
    progress = false;
    for (const entry of [...kept]) {
      if (!ready(entry)) continue;
      if (scope.result.interrupted || scope.isInterrupted()) {
        scope.result.interrupted = true;
        return;
      }
      kept.splice(kept.indexOf(entry), 1);
      scope.ctx.logger.info(
        safeMsg`  Rollback: deleting the copy of ${shownLogicalId(entry.logicalId)} kept above: ` +
          `the copies that used it were deleted at the end of this rollback`
      );
      // The keep counted a warning; the release reports its own outcome.
      scope.result.warnings--;
      if (await entry.release()) {
        gone.push(entry.copy);
        released.add(entry.logicalId);
        progress = true;
      }
    }
  }
}
