import type { ResourceState, StackState } from '../../../types/state.js';
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../deployment/rollback-executor/types.js';
import { seedMayBeLive } from '../../../deployment/rollback-executor/left-live-seed.js';
import {
  registryHolders,
  type DeleteRegistry,
  type GatedDeleteKind,
} from '../../../deployment/rollback-executor/delete-gate.js';
import {
  leftLiveReadersOf,
  noteLeftLiveCopy,
  noteSavedReads,
  segmentCleanupOptions,
} from '../../../deployment/rollback-executor/replay-moved-id-cleanup.js';
import { journaledCopiesOf } from '../../../deployment/rollback-executor/attempt-reads.js';
import type { RollbackJournalSegment } from '../../../types/rollback-journal.js';
import { isCustomResourceType } from '../../../deployment/export-change-guard.js';

/** A completed or failed plan row: what the gate asks of its step. */
interface GateItem {
  readonly action: string;
  readonly op: {
    readonly logicalId: string;
    readonly resourceType: string;
    readonly physicalId?: string | undefined;
    readonly provisionedBy?: 'sdk' | 'cc-api' | undefined;
    readonly previousState?: ResourceState | undefined;
  };
}

const EVERY_KIND: Record<GatedDeleteKind, true> = {
  'new-copy': true,
  readopt: true,
  created: true,
  'moved-off': true,
  'in-update-old': true,
  'recreate-leftover': true,
  'failed-create': true,
};

function opProperties(op: GateItem['op']): Record<string, unknown> | undefined {
  const bag = (op as { properties?: unknown }).properties;
  return typeof bag === 'object' && bag !== null ? (bag as Record<string, unknown>) : undefined;
}

/**
 * The run's delete registry, built by the run's own code (`segmentCleanupOptions`,
 * `noteSavedReads`, `seedMayBeLive`) from the journal. A delete the registry may hold, under any
 * of the run's gates, is the run's to decide.
 */
export class PlannedLeftLive {
  private readonly host: Pick<StackState, 'supersededResources'> = {};
  /** Rows whose copy the plan noted live: the run's record of them may name another copy by then. */
  private readonly left = new Set<string>();

  private registry(view: Record<string, ResourceState>): DeleteRegistry {
    const records = Object.fromEntries(Object.entries(view).filter(([id]) => !this.left.has(id)));
    return { leftLiveReaders: leftLiveReadersOf(this.host), pending: [], records };
  }

  /** A nested child's run notes every segment's saved reads before it replays one. */
  startChild(journal: readonly RollbackJournalSegment[]): void {
    noteSavedReads(this.host, journal);
  }

  /** As the run, before a segment replays. `journal`: every segment of the stack's journal. */
  noteSegment(segment: RollbackJournalSegment, journal: readonly RollbackJournalSegment[]): void {
    segmentCleanupOptions(false, this.host, undefined, {
      ...segment,
      journaled: journaledCopiesOf(journal),
    });
  }

  /** As the run's failed-op pass, before it acts. */
  seedFailed(view: Record<string, ResourceState>, failed: readonly FailedOperation[]): void {
    if (failed.length === 0) return;
    seedMayBeLive(this.registry(view), view, { failed });
  }

  /** As the run's completed-op pass, before it acts. */
  seedCompleted(
    view: Record<string, ResourceState>,
    completed: readonly CompletedOperation[],
    alongside: readonly FailedOperation[] | undefined
  ): void {
    seedMayBeLive(this.registry(view), view, { completed, alongside });
  }

  /** The rows past a skip whose step a seeded copy may hold, under any of the run's gates. */
  held<T extends GateItem>(plan: readonly T[], view: Record<string, ResourceState>): Set<T> {
    const out = new Set<T>();
    const registry = this.registry(view);
    if (registry.leftLiveReaders.length === 0) return out;
    for (const item of plan) {
      if (item.action.startsWith('skip')) continue;
      const { op } = item;
      const record = view[op.logicalId];
      const ids = new Set([record?.physicalId, op.physicalId]);
      for (const physicalId of ids) {
        if (typeof physicalId !== 'string' || physicalId === '') continue;
        // Only a custom resource's handler moves its id off: no other delete is a moved-off one.
        const kinds = Object.keys(EVERY_KIND).filter(
          (kind) =>
            kind !== 'moved-off' || isCustomResourceType(record?.resourceType ?? op.resourceType)
        );
        const by = kinds.flatMap((kind) => {
          const holders = registryHolders(
            {
              kind: kind as GatedDeleteKind,
              logicalId: op.logicalId,
              physicalId,
              resourceType: record?.resourceType ?? op.resourceType,
              properties: record?.properties ?? opProperties(op),
              provisionedBy: op.provisionedBy,
              ...(record !== undefined && { record }),
            },
            registry
          );
          return [...holders.leftLive, ...holders.queued, ...holders.attempting];
        });
        if (by.some((id) => id !== op.logicalId)) out.add(item);
      }
    }
    return out;
  }

  /**
   * A copy an in-update replacement keeps under `UpdateReplacePolicy: Retain`, which the run notes
   * once AWS answers (in-update-repoint.ts). A held row's copy, and a moved-off id, need no note:
   * every row after one the gate may hold or one that may move is shown at its worst case.
   */
  mayKeepByPolicy(plan: readonly GateItem[], view: Record<string, ResourceState>): void {
    const registry = this.registry(view);
    for (const item of plan) {
      const record = view[item.op.logicalId] ?? item.op.previousState;
      if (record?.updateReplacePolicy !== 'Retain' || item.action.startsWith('skip')) continue;
      noteLeftLiveCopy(registry, item.op.logicalId, record, 'policy');
      this.left.add(item.op.logicalId);
    }
  }
}
