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
import { readsRotatedCredential } from '../../../deployment/rollback-executor/landed-credential-readers.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import {
  movesRecord,
  type RevisionMoves,
} from '../../../deployment/rollback-executor/revision-readers.js';
import { backendErrorText } from './render.js';

export interface FailedOpsJournal {
  segment: { failedOperations?: FailedOperation[] | undefined };
  writable: () => boolean;
  set: (ops: FailedOperation[]) => Promise<void>;
  logger: Pick<ConsoleLogger, 'warn'>;
  stackName: string;
  region: string;
}

/**
 * Persist only pending ops (re-running a handled one undoes changes); not after a declined
 * rewrite, whose state rows were never saved.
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
    // Keep handled delete-first replacements while completed ops remain (re-run guard), and those
    // whose re-create moved an id (re-point rebuild).
    ...failedToReplay.filter((op) => keptAfterHandled(op, failedResult, completedOps.length > 0)),
    // The rotation's step reads it to decide whether the new copy is held.
    ...failedToReplay.filter(
      (op) =>
        !failedResult.remainingFailedOps.includes(op) &&
        !keptAfterHandled(op, failedResult, completedOps.length > 0) &&
        readsRotatedCredential(op, completedOps)
    ),
  ];
}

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
 * A failed UPDATE reading a secret that a completed op's revert regenerates must replay after the
 * completed ops, to see the new value.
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

export async function replayDeferredReaders(
  deferred: readonly FailedOperation[],
  completed: Pick<RollbackReplayResult, 'regeneratedSecrets'>,
  scope: {
    stateResources: Record<string, ResourceState>;
    stackName: string;
    ctx: RollbackExecutorContext;
    printing: Parameters<typeof withPrintingSecrets>[0];
    journal: FailedOpsJournal;
  },
  options: NonNullable<Parameters<typeof replayFailedOperations>[4]>,
  completedOps: readonly CompletedOperation[] = []
): Promise<{
  failures: number;
  warnings: number;
  interrupted: boolean;
  movedUpstreams: string[];
}> {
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
      !result.remainingFailedOps.includes(op) &&
      !keptAfterHandled(op, result, completedOps.length > 0) &&
      // The rotation's step reads it to decide whether the new copy is held.
      !readsRotatedCredential(op, completedOps)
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

export function laterFailedOpPasses(
  scope: Parameters<typeof replayDeferredReaders>[2],
  options: Parameters<typeof replayDeferredReaders>[3],
  completedOps: readonly CompletedOperation[],
  tally: (counts: { failures: number; warnings: number }) => void
): {
  late: (ops: FailedOperation[]) => Promise<{ interrupted: boolean; movedUpstreams: string[] }>;
  deferred: (ops: FailedOperation[], completed: RollbackReplayResult) => Promise<boolean>;
} {
  return {
    late: async (ops) => {
      const late = await replayDeferredReaders(ops, {}, scope, options, completedOps);
      tally(late);
      return late;
    },
    deferred: async (ops, completed) => {
      const { newCopyOf: _late, ...rest } = options;
      const result = await replayDeferredReaders(ops, completed, scope, rest, completedOps);
      tally(result);
      return result.interrupted;
    },
  };
}

/**
 * emitEnvelope: for a failed-only segment replayRollback emits no STARTED/FINISHED, so this pass
 * must; the replayed list decides.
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
 * Carry the moved ids to the older segment in the same write as the pop, so a re-run after an
 * interrupt still knows them.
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

export { addRestoredMoves } from '../../../deployment/rollback-executor/revision-readers.js';
