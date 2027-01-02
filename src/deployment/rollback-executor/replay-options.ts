import type { RevertsAhead } from './reverts-ahead.js';
import type { RolledBackCreate } from '../../state/name-generation.js';
import type {
  ResourceState,
  StackOrphanRecord,
  SupersededResourceRecord,
} from '../../types/state.js';
import type { RollbackInlinePolicyWriters } from '../inline-policy-claims.js';
import type { LateFailedOpsRun } from './replay-completed-settle.js';
import type { LeftLiveReaders, MovedIdCleanupQueue } from './replay-moved-id-cleanup.js';
import type { RecordCopyDeleted, RecordReversal } from './reversal-stamp.js';
import type { RevisionMoves } from './revision-readers.js';
import type { SegmentHolds } from './segment-holds.js';
import type { FailedOperation } from './types.js';
import type { UnrestoredReplacements } from './unrestored-replacements.js';

export interface ReplayRollbackOptions {
  /** How many steps may run at once where the order leaves them free. */
  concurrency?: number | undefined;
  orphanLogicalIds?: Set<string>;
  afterOp?: (logicalId: string) => Promise<void> | void;
  /** Whether the last `afterOp` save landed: an early moved-id cleanup waits for one that did. */
  stepSaved?: () => boolean;
  isInterrupted?: () => boolean;
  /** Call before `afterOp` saves, or a crash loses the only record of a live, billing resource. */
  onOrphan?: (record: StackOrphanRecord) => void;
  onRolledBackCreate?: (create: RolledBackCreate) => void;
  /**
   * A caller replaying more than once over one state bag must pass the same instance to every
   * call.
   */
  inlinePolicyWriters?: RollbackInlinePolicyWriters;
  failedOperations?: readonly FailedOperation[] | undefined;
  onSuperseded?: (entry: SupersededResourceRecord) => void;
  onSupersededSettled?: (entry: SupersededResourceRecord) => void;
  movedIdCleanups?: MovedIdCleanupQueue;
  /** As `segmentCleanupOptions` returns them: shared with the run's other queues. */
  leftLiveReaders?: LeftLiveReaders;
  supersededNaming?: (state: ResourceState) => SupersededResourceRecord[];
  revisionMoves?: RevisionMoves;
  reversalUpstreams?: readonly string[];
  heldReaders?: ReadonlySet<string>;
  /** Ops a newer record still reads (`segmentHolds`): never stepped, so still pending. */
  heldForNewer?: ReadonlySet<string>;
  /** The preflight's acting ops and later failed ops, which the run's closure holds as it does. */
  heldRun?: Pick<SegmentHolds, 'acting' | 'laterFailed' | 'inert' | 'sharesName'> | undefined;
  /** Every entry the run's saves list, loaded ones included, read live. */
  listedCopies?: () => readonly SupersededResourceRecord[];
  recordReversal?: RecordReversal | undefined;
  recordCopyDeleted?: RecordCopyDeleted | undefined;
  orphanedReaders?: ReadonlyMap<string, ReadonlySet<string>>;
  lateFailedOps?: {
    ops: readonly FailedOperation[];
    /** `unrestored`: a late op naming one's old copy is refused, not sent. */
    run: (ops: FailedOperation[], unrestored: UnrestoredReplacements) => Promise<LateFailedOpsRun>;
    /** The completed operations an op waits for, where its dependencies do not say it. */
    awaits?: ReadonlyMap<FailedOperation, ReadonlySet<string>>;
    /** The in-place reverts that run first, and whose end alone an op here waits for. */
    ahead?: ReadonlyMap<FailedOperation, RevertsAhead> | undefined;
  };
}
