/**
 * `cdkd rollback`'s failed-op journal bookkeeping, and go-to-k/cdkd#6597's
 * deferred failed readers of a regenerated secret.
 *
 * A failed UPDATE whose record reads, through a token, a secret a completed
 * op's revert regenerates is reverted AFTER the completed ops, at the secret's
 * new value, as CloudFormation restores a reader after the secret it reads.
 * One whose attempt names a resource a completed CREATE made keeps its place:
 * the completed replay deletes those CREATEs.
 */
import type { ResourceState } from '../../../types/state.js';
import { withPrintingSecrets } from '../../../deployment/resource-secrets-scope.js';
import { journaledOrphanPrintingBag } from '../../../deployment/secret-name-needles.js';
import {
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type FailedOpReplayResult,
  type RollbackExecutorContext,
  type RollbackReplayResult,
} from '../../../deployment/rollback-executor.js';
import {
  failedOpsAfterCompleted,
  seedsDeleteFirstGuard,
} from '../../../deployment/rollback-executor/plan.js';
import {
  attemptUsesCompletedCreate,
  readsRegeneratingSecret,
} from '../../../deployment/rollback-executor/regenerated-secrets.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import {
  movesRecord,
  type RevisionMoves,
} from '../../../deployment/rollback-executor/revision-readers.js';
import { backendErrorText } from './render.js';

/** Where a segment's still-pending failed ops are persisted. */
export interface FailedOpsJournal {
  segment: { failedOperations?: FailedOperation[] | undefined };
  /** False after a declined divergent rewrite (go-to-k/cdkd#3370). */
  writable: () => boolean;
  set: (ops: FailedOperation[]) => Promise<void>;
  logger: Pick<ConsoleLogger, 'warn'>;
  stackName: string;
  region: string;
}

/**
 * Persist ONLY the still-pending failed ops (per-op strip). A handled op must
 * never be re-issued on a re-run: replaying `attemptedProperties` as the
 * previous diff side against an already-reverted resource would generate a
 * patch undoing changes that no longer exist. Best-effort: on a strip failure
 * the re-run merely re-attempts the revert. Not after a declined divergent
 * rewrite: the handled ops' state rows were never saved, so stripping them
 * would leave the record describing work the journal no longer carries.
 */
export async function stripFailedOpsJournal(
  journal: FailedOpsJournal,
  remaining: FailedOperation[]
): Promise<void> {
  const { segment } = journal;
  if (!journal.writable() || remaining.length === (segment.failedOperations ?? []).length) return;
  try {
    await journal.set(remaining);
    if (remaining.length === 0) delete segment.failedOperations;
    else segment.failedOperations = remaining;
  } catch (stripError) {
    journal.logger.warn(
      safeMsg`Failed to strip replayed failed-ops from the journal: ${backendErrorText(stripError, journal.stackName, journal.region)}`
    );
  }
}

/** The failed ops still pending after the first failed-op replay. */
export function remainingAfterFailedReplay(
  failedOps: {
    imported: FailedOperation[];
    displaced: FailedOperation[];
    replay: FailedOperation[];
  },
  failedToReplay: readonly FailedOperation[],
  failedResult: FailedOpReplayResult,
  completedOps: readonly CompletedOperation[]
): FailedOperation[] {
  return [
    ...failedOps.imported,
    ...failedOps.displaced,
    ...failedOps.replay.filter((op) => !failedToReplay.includes(op)),
    ...failedResult.remainingFailedOps,
    // go-to-k/cdkd#4690: a handled delete-first replacement stays while this
    // segment's completed ops remain, so a re-run's delete-first guard still
    // sees the resource it removed; it leaves with the segment once it pops.
    // go-to-k/cdkd#7725: and one whose re-create moved its old copy's id, so a
    // re-run (the segment kept for a failed re-point) rebuilds that move.
    // On a `--revert-failed` re-run, the `replacementOrphaned` shape
    // re-classifies as the same skip and repeats its warning; the bare shape
    // (no orphan) re-attempts its forced revert against the deleted old id,
    // which normally fails not-found and keeps it pending.
    ...failedToReplay.filter((op) => keptAfterHandled(op, failedResult, completedOps.length > 0)),
  ];
}

/**
 * A handled failed op that stays in the journal until its segment pops
 * (go-to-k/cdkd#4690 / #7725): see {@link remainingAfterFailedReplay}.
 */
function keptAfterHandled(
  op: FailedOperation,
  result: FailedOpReplayResult,
  completedOpsRemain: boolean
): boolean {
  return (
    seedsDeleteFirstGuard(op) &&
    !result.remainingFailedOps.includes(op) &&
    (completedOpsRemain || (result.movedUpstreams ?? []).includes(op.logicalId))
  );
}

/**
 * The failed ops to replay now; the readers of a regenerated secret deferred
 * past the completed ops (go-to-k/cdkd#6597); and the re-creates of a deleted
 * old copy whose old record depends on a resource a completed op replaced,
 * which run inside the completed replay (go-to-k/cdkd#7725,
 * `failedOpsAfterCompleted`). In journal order.
 */
export function splitDeferredReaders(
  failedToReplay: readonly FailedOperation[],
  stateResources: Record<string, ResourceState>,
  completedOps: readonly CompletedOperation[]
): { now: FailedOperation[]; deferred: FailedOperation[]; late: FailedOperation[] } {
  const late = failedOpsAfterCompleted(failedToReplay, completedOps);
  const deferred = failedToReplay.filter(
    (op) =>
      !late.includes(op) &&
      op.changeType === 'UPDATE' &&
      // A delete-first replacement keeps its place and its #4690 journal entry.
      !seedsDeleteFirstGuard(op) &&
      readsRegeneratingSecret(op.logicalId, stateResources, completedOps) &&
      !attemptUsesCompletedCreate(op.attemptedProperties, completedOps)
  );
  return {
    now: failedToReplay.filter((op) => !deferred.includes(op) && !late.includes(op)),
    deferred,
    late,
  };
}

/**
 * Replay the deferred readers after the completed ops, with the secrets that
 * replay regenerated, and strip the handled ones from the journal.
 */
export async function replayDeferredReaders(
  deferred: readonly FailedOperation[],
  /** The completed replay's result, or `{}` when it is still running (a late re-create). */
  completed: Pick<RollbackReplayResult, 'regeneratedSecrets'>,
  scope: {
    stateResources: Record<string, ResourceState>;
    stackName: string;
    ctx: RollbackExecutorContext;
    printing: Parameters<typeof withPrintingSecrets>[0];
    journal: FailedOpsJournal;
  },
  options: NonNullable<Parameters<typeof replayFailedOperations>[4]>,
  /** Whether the segment's completed ops remain (go-to-k/cdkd#4690's keep rule). */
  completedOpsRemain = false
): Promise<{
  failures: number;
  warnings: number;
  interrupted: boolean;
  movedUpstreams: string[];
}> {
  // Nested as the first pass nests it (go-to-k/cdkd#3869): judged NOW,
  // after the completed replay put the old records back.
  const result = await withPrintingSecrets(scope.printing, () =>
    withPrintingSecrets(journaledOrphanPrintingBag([...deferred], scope.stateResources), () =>
      replayFailedOperations([...deferred], scope.stateResources, scope.stackName, scope.ctx, {
        ...options,
        emitEnvelope: false,
        regeneratedSecrets: new Set(
          [...(completed.regeneratedSecrets?.values() ?? [])].flatMap((a) => [...a])
        ),
      })
    )
  );
  const handled = deferred.filter(
    (op) =>
      !result.remainingFailedOps.includes(op) && !keptAfterHandled(op, result, completedOpsRemain)
  );
  await stripFailedOpsJournal(
    scope.journal,
    (scope.journal.segment.failedOperations ?? []).filter((op) => !handled.includes(op))
  );
  return {
    failures: result.failures,
    warnings: result.warnings,
    interrupted: result.interrupted,
    movedUpstreams: result.movedUpstreams ?? [],
  };
}

/**
 * The failed-op passes `cdkd rollback` runs after its first one, over one
 * scope and option set: `late`, the re-creates the completed replay runs as
 * soon as their producers' reversals ran (go-to-k/cdkd#7725, its
 * `lateFailedOps.run`); `deferred`, the regenerated-secret readers after it
 * (go-to-k/cdkd#6597), which reports whether it was interrupted. Each hands
 * its counts to `tally`.
 */
export function laterFailedOpPasses(
  scope: Parameters<typeof replayDeferredReaders>[2],
  options: Parameters<typeof replayDeferredReaders>[3],
  completedOpsRemain: boolean,
  tally: (counts: { failures: number; warnings: number }) => void
): {
  late: (ops: FailedOperation[]) => Promise<{ interrupted: boolean; movedUpstreams: string[] }>;
  deferred: (ops: FailedOperation[], completed: RollbackReplayResult) => Promise<boolean>;
} {
  return {
    late: async (ops) => {
      const late = await replayDeferredReaders(ops, {}, scope, options, completedOpsRemain);
      tally(late);
      return late;
    },
    deferred: async (ops, completed) => {
      const { newCopyOf: _late, ...rest } = options;
      const result = await replayDeferredReaders(ops, completed, scope, rest, completedOpsRemain);
      tally(result);
      return result.interrupted;
    },
  };
}

/**
 * `cdkd rollback`'s first failed-op pass, under a PRINTING bag judged from
 * the ops' journal entries, as `cdkd destroy`'s orphans do (go-to-k/cdkd#3869):
 * a provider's delete lines and the events mask a name derived from a secret,
 * and one an orphan READ from a record. Nested inside the batch bag: judged
 * against the state as it stands NOW, so a name a newer segment's
 * completed-op revert restored is caught too.
 *
 * `emitEnvelope` for a failed-only segment: `replayRollback` then returns
 * early without the STARTED / FINISHED envelope, so this pass owns it (events
 * symmetry). For a MIXED segment its ROLLBACK_RESOURCE_* events land just
 * before replayRollback's ROLLBACK_STARTED, an accepted cosmetic ordering (the
 * events stream is informational). The REPLAYED list decides, not the
 * segment's operations: an all-imported segment hands replayRollback nothing,
 * and it then emits no envelope (cosmetic, unpinned on purpose).
 */
export async function firstFailedOpPass(
  ops: readonly FailedOperation[],
  scope: Parameters<typeof replayDeferredReaders>[2],
  options: Parameters<typeof replayDeferredReaders>[3],
  emitEnvelope: boolean
): Promise<FailedOpReplayResult> {
  return await withPrintingSecrets(scope.printing, () =>
    withPrintingSecrets(journaledOrphanPrintingBag([...ops], scope.stateResources), () =>
      replayFailedOperations([...ops], scope.stateResources, scope.stackName, scope.ctx, {
        ...options,
        emitEnvelope,
      })
    )
  );
}

/**
 * go-to-k/cdkd#7746: pop the replayed segment, carrying the ids this run's
 * replay moved onto the nearest older segment in the same write (evidence,
 * then pop), so a re-run after an interrupt still reads a copy that replay
 * put back as its own.
 */
export async function popCarryingMoves(
  backend: {
    popRollbackJournalSegment: (
      stack: string,
      region: string,
      moves?: Record<string, Record<string, string>>
    ) => Promise<number>;
  },
  stackName: string,
  region: string,
  moves: RevisionMoves
): Promise<void> {
  await backend.popRollbackJournalSegment(stackName, region, movesRecord(moves));
}

/** go-to-k/cdkd#7746: add a segment's journaled `restoredMoves` to `moves`. */
export { addRestoredMoves } from '../../../deployment/rollback-executor/revision-readers.js';
