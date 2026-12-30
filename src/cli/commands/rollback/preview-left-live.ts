import type { ResourceState } from '../../../types/state.js';
import type { FailedOperation } from '../../../deployment/rollback-executor/types.js';
import type { RollbackPlanItem } from '../../../deployment/rollback-executor.js';
import { seedMayBeLive } from '../../../deployment/rollback-executor/left-live-seed.js';
import {
  registryHolders,
  type DeleteRegistry,
  type GatedDeleteKind,
} from '../../../deployment/rollback-executor/delete-gate.js';
import {
  noteLeftLive,
  savedReaders,
  type LeftLiveReaders,
} from '../../../deployment/rollback-executor/replay-moved-id-cleanup.js';
import { attemptReader } from '../../../deployment/rollback-executor/moved-id-readers.js';
import {
  attemptReadsReader,
  journaledCopiesOf,
} from '../../../deployment/rollback-executor/attempt-reads.js';
import type { RollbackJournalSegment } from '../../../types/rollback-journal.js';
import { isCustomResourceType } from '../../../deployment/export-change-guard.js';

/** What a plan item's step may delete, as the run's delete gate names it. */
function gatedKind(item: RollbackPlanItem): GatedDeleteKind | undefined {
  const { op, action } = item;
  if (op.changeType === 'CREATE' && action.startsWith('delete')) return 'created';
  if (action === 'reverse-replacement-readopt') return 'readopt';
  if (action.startsWith('reverse-replacement')) return 'new-copy';
  if (action === 'revert' && isCustomResourceType(op.resourceType)) return 'moved-off';
  return undefined;
}

/**
 * The run's delete registry as each segment starts (`segmentCleanupOptions`) and its failed-op pass
 * seeds it (`seedMayBeLive`): failed attempts AWS may hold, saved reads, and copies left live with
 * no record. Each holds every later delete of what it may read, across segments, until the run
 * confirms it gone or its revert lands, which the plan cannot tell: a delete one may hold is the
 * run's.
 */
export class PlannedLeftLive {
  private readonly registry: DeleteRegistry & { leftLiveReaders: LeftLiveReaders } = {
    leftLiveReaders: [],
    pending: [],
  };

  /** As the run, before a segment replays. `journal`: every segment of the stack's journal. */
  noteSegment(
    segment: Pick<RollbackJournalSegment, 'failedOperations' | 'leftLiveReads'>,
    journal: readonly RollbackJournalSegment[]
  ): void {
    const journaled = journaledCopiesOf(journal);
    noteLeftLive(this.registry.leftLiveReaders, [
      ...(segment.failedOperations ?? []).flatMap((op) =>
        [attemptReader(op), attemptReadsReader(op, false, journaled)].filter((r) => r !== undefined)
      ),
      ...savedReaders(segment.leftLiveReads),
    ]);
  }

  /** As the run's failed-op pass, before it acts. */
  seedFailed(view: Record<string, ResourceState>, failed: readonly FailedOperation[]): void {
    if (failed.length === 0) return;
    seedMayBeLive(this.registry, view, { failed });
  }

  /** The items whose delete a seeded copy may hold. */
  held(plan: readonly RollbackPlanItem[]): Set<RollbackPlanItem> {
    const out = new Set<RollbackPlanItem>();
    if (this.registry.leftLiveReaders.length === 0) return out;
    for (const item of plan) {
      const kind = gatedKind(item);
      const physicalId = item.op.physicalId;
      if (kind === undefined || typeof physicalId !== 'string') continue;
      const holders = registryHolders(
        {
          kind,
          logicalId: item.op.logicalId,
          physicalId,
          resourceType: item.op.resourceType,
          properties: item.op.properties,
          provisionedBy: item.op.provisionedBy,
        },
        this.registry
      );
      const by = [...holders.leftLive, ...holders.queued, ...holders.attempting];
      if (by.some((id) => id !== item.op.logicalId)) out.add(item);
    }
    return out;
  }
}
