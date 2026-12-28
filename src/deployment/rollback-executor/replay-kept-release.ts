import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import { namesSameResource } from '../superseded-resources.js';
import { listedCopyReaders } from './listed-copy-readers.js';
import type { NewCopyReaders } from './replay-scope.js';
import type { LeftLiveReaders } from './replay-moved-id-cleanup.js';
import { safeMsg } from '../../utils/display-safe.js';
import { shownLogicalId } from './messages.js';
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
  /** Main's full check, run now: true when nothing holds the copy. */
  readonly unheld: () => boolean;
}

/** The listed copies that read `targetId`, each row on its own. */
function listedRowsReading(
  targetId: string,
  listed: readonly SupersededResourceRecord[],
  stateResources: Record<string, ResourceState>,
  restored: ReadonlyMap<string, ResourceState>
): SupersededResourceRecord[] {
  return listed.filter(
    (row) => listedCopyReaders(targetId, [row], stateResources, restored).length > 0
  );
}

/** A copy confirmed deleted, by its own logical id: a physical id is unique per provider only. */
export interface GoneCopy {
  readonly logicalId: string;
  readonly state: ResourceState;
}

/**
 * Whether another record of the stack names the copy's physical id, of any type (a custom
 * resource's id is the handler's, not the type's), or a resource the replay left live reads it.
 */
function heldElsewhere(
  stateResources: Record<string, ResourceState>,
  leftLive: LeftLiveReaders,
  logicalId: string,
  copy: ResourceState
): boolean {
  return (
    Object.entries(stateResources).some(
      ([id, record]) =>
        id !== logicalId &&
        typeof record === 'object' &&
        record !== null &&
        record.physicalId === copy.physicalId
    ) ||
    leftLive.some(
      (left) =>
        left.logicalId !== logicalId &&
        Array.isArray(left.record.dependencies) &&
        left.record.dependencies.includes(logicalId)
    )
  );
}

/** What the release step needs of a keep; a created resource's is re-run through its own op. */
export function keptRelease(
  target: { logicalId: string; changeType: string; physicalId?: string | undefined },
  kept: KeptCopy,
  deps: {
    listed: readonly SupersededResourceRecord[];
    stateResources: Record<string, ResourceState>;
    restored: ReadonlyMap<string, ResourceState>;
    /** Resources the replay left live, the cleanup's undeleted moved-off copies included. */
    leftLive: () => LeftLiveReaders;
    /** Main's reader check for the copy, run now. */
    readers: () => Pick<NewCopyReaders, 'blocking' | 'settled'>;
    releaseCreated: () => Promise<boolean>;
  }
): KeptRelease | undefined {
  const created = target.changeType === 'CREATE';
  const release = kept.release ?? (created ? deps.releaseCreated : undefined);
  if (release === undefined) return undefined;
  const unheld = (): boolean => {
    if (created && deps.stateResources[target.logicalId]?.physicalId !== target.physicalId) {
      return false;
    }
    if (heldElsewhere(deps.stateResources, deps.leftLive(), target.logicalId, kept.copy)) {
      return false;
    }
    const now = deps.readers();
    return now.blocking.length === 0 && now.settled.length === 0;
  };
  return {
    logicalId: target.logicalId,
    copy: kept.copy,
    release,
    listedReaders: listedRowsReading(
      target.logicalId,
      deps.listed,
      deps.stateResources,
      deps.restored
    ),
    unheld,
  };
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
    readonly deleted: readonly GoneCopy[];
    readonly isInterrupted: () => boolean;
    readonly ctx: Pick<RollbackExecutorContext, 'logger'>;
    readonly result: RollbackReplayResult;
  }
): Promise<void> {
  const gone = [...scope.deleted];
  const ready = (entry: KeptRelease): boolean =>
    entry.listedReaders.every((row) =>
      gone.some((g) => g.logicalId === row.logicalId && namesSameResource(g.state, row.state))
    ) && entry.unheld();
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
        safeMsg`  Rollback: the copies that used the kept copy of ${shownLogicalId(entry.logicalId)} ` +
          `were deleted at the end of this rollback; deleting it`
      );
      // The keep counted a warning; the release reports its own outcome.
      scope.result.warnings--;
      if (await entry.release()) {
        gone.push({ logicalId: entry.logicalId, state: entry.copy });
        progress = true;
      }
    }
  }
}
