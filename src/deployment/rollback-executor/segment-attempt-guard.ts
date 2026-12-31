import type { ResourceState } from '../../types/state.js';
import type { RollbackJournalSegment } from '../../types/rollback-journal.js';
import {
  mergeLeftAttempts,
  setLeftAttempts,
  type LeftAttempt,
} from '../../types/rollback-journal-left-attempts.js';
import type { ProviderRegistry } from '../../provisioning/provider-registry.js';
import type { FailedOperation } from './types.js';
import { attemptGuard, setScopedAttemptGuard, type AttemptGuard } from './attempt-guard.js';
import { leftAttemptsOf } from './left-attempts.js';
import { getLogger } from '../../utils/logger.js';
import {
  isJournaledOrphan,
  recreatesDeletedOld,
  replacementNeverSwapped,
} from './plan/failed-ops.js';

interface LeftAttemptsWriter {
  addRollbackJournalEvidence(
    stackName: string,
    region: string,
    evidence: { leftAttempts: LeftAttempt[] },
    at: { timestamp: number; runId?: string }
  ): Promise<boolean | void>;
}

/** A failed op the replay sends whether or not `--orphan` names it. */
function replayedDespiteOrphan(op: FailedOperation, _: number, ops: FailedOperation[]): boolean {
  return (
    isJournaledOrphan(op) ||
    (op.changeType === 'UPDATE' && replacementNeverSwapped(op, ops)) ||
    recreatesDeletedOld(op)
  );
}

/**
 * The guard over `segment`'s replay: `entries` (its own `leftAttempts` by default), each retirement
 * saved onto the segment on disk, then in memory, before the write it lets go.
 */
export function segmentAttemptGuard(
  segment: RollbackJournalSegment,
  run: {
    journal: { segments: readonly RollbackJournalSegment[] };
    stateResources: Readonly<Record<string, ResourceState>>;
    providerRegistry: Pick<ProviderRegistry, 'getProviderFor'>;
    stackName: string;
    region: string;
    /** For a nested child: its own entries, carried from the newer segments this run replayed. */
    entries?: readonly LeftAttempt[] | undefined;
    nestedChild?: boolean;
  },
  backend: LeftAttemptsWriter,
  /** Whether the journal may still be written. */
  writable: () => boolean = () => true
): AttemptGuard | undefined {
  const pending = new Set(
    run.journal.segments
      .flatMap((s) => s.failedOperations ?? [])
      .filter((op) => op.pendingCloudControlRequest !== undefined)
      .map((op) => op.logicalId)
  );
  return attemptGuard({
    entries: run.entries ?? segment.leftAttempts,
    records: run.stateResources,
    registry: run.providerRegistry,
    pending,
    stackName: run.stackName,
    warn: (message) => getLogger().warn(message),
    nestedChild: run.nestedChild === true,
    unorphanable: new Set(
      (segment.failedOperations ?? []).filter(replayedDespiteOrphan).map((op) => op.logicalId)
    ),
    persist: async (entries) => {
      if (!writable()) throw new Error('the rollback journal is not writable');
      await backend.addRollbackJournalEvidence(
        run.stackName,
        run.region,
        { leftAttempts: entries },
        {
          timestamp: segment.timestamp,
          ...(typeof segment.runId === 'string' && { runId: segment.runId }),
        }
      );
      setLeftAttempts(segment, entries);
    },
  });
}

/**
 * What a nested child's segment holds off at its replay: its own entries, and those every newer
 * segment of the child journal leaves, as this run replayed it (`replayed`) or as it is journaled.
 */
export function nestedLeftAttempts(
  journalSegments: readonly RollbackJournalSegment[],
  segment: RollbackJournalSegment,
  replayed: ReadonlyMap<RollbackJournalSegment, readonly LeftAttempt[]>
): LeftAttempt[] {
  const at = journalSegments.indexOf(segment);
  const newer = at < 0 ? [] : journalSegments.slice(at + 1);
  return mergeLeftAttempts(
    segment.leftAttempts,
    ...newer.map(
      (n) =>
        replayed.get(n) ??
        mergeLeftAttempts(n.leftAttempts, leftAttemptsOf(n.failedOperations ?? []))
    )
  );
}

/**
 * Saves onto the segment below `segment` the reverts it sent that did not land whole, before the
 * strip drops them; `false` keeps them journaled.
 */
export function unprovenMarker(
  backend: LeftAttemptsWriter,
  run: Pick<Parameters<typeof segmentAttemptGuard>[1], 'journal' | 'stackName' | 'region'>,
  segment: RollbackJournalSegment
): (ops: readonly FailedOperation[]) => Promise<boolean> {
  return async (ops) => {
    const below = run.journal.segments[run.journal.segments.indexOf(segment) - 1];
    const left = leftAttemptsOf(ops, segment.failedOperations ?? ops);
    if (left.length === 0) return true;
    if (below === undefined) return false;
    const merged = mergeLeftAttempts(below.leftAttempts, left);
    try {
      await backend.addRollbackJournalEvidence(
        run.stackName,
        run.region,
        { leftAttempts: merged },
        {
          timestamp: below.timestamp,
          ...(typeof below.runId === 'string' && { runId: below.runId }),
        }
      );
    } catch {
      return false;
    }
    setLeftAttempts(below, merged);
    return true;
  };
}

/** What a replayed segment leaves the older ones: entries not retired, and its failed ops not reverted. */
export function leftByReplay(
  guard: AttemptGuard | undefined,
  entries: readonly LeftAttempt[],
  failed: readonly FailedOperation[],
  sent: ReadonlySet<FailedOperation>,
  remaining: ReadonlySet<FailedOperation>
): LeftAttempt[] {
  return mergeLeftAttempts(
    guard?.remaining() ?? entries,
    leftAttemptsOf(
      failed.filter((op) => !sent.has(op) || remaining.has(op)),
      failed
    )
  );
}

/**
 * A nested child's guards, one per segment newest first: each holds off what the child journal's
 * newer segments leave, as this run replayed them. `begin` sets it for the scope the child runs in.
 */
export function nestedAttemptGuards(
  run: Omit<Parameters<typeof segmentAttemptGuard>[1], 'entries' | 'nestedChild'>,
  backend: LeftAttemptsWriter
) {
  const leftNow = new Map<RollbackJournalSegment, LeftAttempt[]>();
  const remaining = new Set<FailedOperation>();
  let current: { entries: LeftAttempt[]; guard: AttemptGuard | undefined } | undefined;
  return {
    begin(segment: RollbackJournalSegment): void {
      const entries = nestedLeftAttempts(run.journal.segments, segment, leftNow);
      const guard = segmentAttemptGuard(segment, { ...run, entries, nestedChild: true }, backend);
      current = { entries, guard };
      setScopedAttemptGuard(guard);
    },
    /** The failed ops a pass of this segment sent and left unreverted, or reverted unproven. */
    noteRemaining(
      result:
        | { remainingFailedOps: FailedOperation[]; unprovenReverts?: FailedOperation[] }
        | undefined
    ): void {
      for (const op of result?.remainingFailedOps ?? []) remaining.add(op);
      for (const op of result?.unprovenReverts ?? []) remaining.add(op);
    },
    markLeft: (segment: RollbackJournalSegment) => unprovenMarker(backend, run, segment),
    /** After `segment`'s replay ended clean: what it leaves the older ones. */
    end(segment: RollbackJournalSegment, sent: readonly FailedOperation[] | undefined): void {
      if (current === undefined) return;
      const failed = segment.failedOperations ?? [];
      leftNow.set(
        segment,
        leftByReplay(current.guard, current.entries, failed, new Set(sent ?? []), remaining)
      );
    },
    close(): void {
      setScopedAttemptGuard(undefined);
    },
  };
}
