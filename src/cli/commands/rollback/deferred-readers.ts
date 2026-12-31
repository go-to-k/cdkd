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
  keptAfterHandled,
  seedsDeleteFirstGuard,
} from '../../../deployment/rollback-executor/plan.js';
import { handlerChanges } from '../../../deployment/rollback-executor/failed-after-completed.js';
import {
  attemptUsesCompletedCreate,
  readsRegeneratingSecret,
} from '../../../deployment/rollback-executor/regenerated-secrets.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { regeneratedSecretsSoFar } from '../../../deployment/rollback-executor/regenerated-scope.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import { backendErrorText } from './render.js';
import { leftAttemptsOf } from '../../../deployment/rollback-executor/left-attempts.js';
import {
  mergeLeftAttempts,
  setLeftAttempts,
  type LeftAttempt,
} from '../../../types/rollback-journal-left-attempts.js';
import {
  journalRecreateStamp,
  sameJournalSegment,
  stampsWritten,
  stampUnwritten,
  type RecordRecreate,
  type RecreateStampTarget,
} from '../../../deployment/rollback-executor/recreate-stamp.js';
import {
  journalCopyDeletedStamp,
  journalReversalStamp,
  type RecordCopyDeleted,
  type RecordReversal,
  type ReversalStampTarget,
} from '../../../deployment/rollback-executor/reversal-stamp.js';

/** Writes a segment's remaining failed ops, with the secrets this run regenerated so far. */
export function failedOpsSetter(
  backend: {
    setRollbackJournalFailedOperations(
      stackName: string,
      region: string,
      remaining: FailedOperation[],
      match?: undefined,
      regenerated?: Iterable<string>
    ): Promise<void>;
  },
  stackName: string,
  region: string,
  /**
   * Runs first with the logical ids whose failed ops the write may remove; `false` keeps the ops
   * journaled (what a skipped op left live is saved there).
   */
  before: (leaving: (logicalId: string) => boolean) => Promise<boolean>
): (ops: FailedOperation[], journaled?: readonly FailedOperation[]) => Promise<void> {
  return async (ops, journaled = []) => {
    const ids = new Set(journaled.map((op) => op.logicalId));
    if (!(await before((id) => ids.has(id))))
      throw new Error('the resources it left in AWS were not saved first');
    const regenerated = regeneratedSecretsSoFar();
    return regenerated.size === 0
      ? backend.setRollbackJournalFailedOperations(stackName, region, ops)
      : backend.setRollbackJournalFailedOperations(stackName, region, ops, undefined, regenerated);
  };
}

export interface FailedOpsJournal {
  segment: {
    failedOperations?: FailedOperation[] | undefined;
    timestamp?: number | undefined;
    runId?: string | undefined;
  };
  writable: () => boolean;
  /** The segment below, which the write marks with what a stripped op may leave in AWS. */
  below?: { leftAttempts?: LeftAttempt[] } | undefined;
  /** Whether the last state save landed; absent, nothing is stamped. */
  saved?: () => boolean;
  /** `journaled`: the ops the segment holds now, which the write may remove. */
  set: (ops: FailedOperation[], journaled?: readonly FailedOperation[]) => Promise<void>;
  logger: Pick<ConsoleLogger, 'warn'> & Partial<Pick<ConsoleLogger, 'debug'>>;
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
  const unchanged = remaining.length === (segment.failedOperations ?? []).length;
  if (!journal.writable() || (unchanged && !stampUnwritten(remaining))) return;
  try {
    const was = segment.failedOperations ?? [];
    await journal.set(remaining, was);
    stampsWritten(remaining);
    const kept = new Set(remaining.map((op) => op.logicalId));
    const stripped = was.filter((op) => !kept.has(op.logicalId));
    if (journal.below !== undefined && stripped.length > 0) {
      const left = leftAttemptsOf(stripped, was);
      setLeftAttempts(journal.below, mergeLeftAttempts(journal.below.leftAttempts, left));
    }
    if (remaining.length === 0) delete segment.failedOperations;
    else segment.failedOperations = remaining;
  } catch (stripError) {
    journal.logger.warn(
      safeMsg`Failed to strip replayed failed-ops from the journal: ${backendErrorText(stripError, journal.stackName, journal.region)}`
    );
  }
}

/** Stamps a re-create, and a finished reversal, on the segment this journal rewrites. */
export function journalStamps(
  journal: FailedOpsJournal,
  backend: RecreateStampTarget['backend'] & ReversalStampTarget['backend']
): {
  recordRecreate: RecordRecreate;
  recordReversal: RecordReversal;
  recordCopyDeleted: RecordCopyDeleted;
} {
  const target = { ...journal, backend, saved: journal.saved ?? (() => false) };
  const ours = sameJournalSegment(journal.segment);
  return {
    recordRecreate: journalRecreateStamp(target, ours),
    recordReversal: journalReversalStamp(target, ours),
    recordCopyDeleted: journalCopyDeletedStamp(target, ours),
  };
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
  ];
}

/**
 * A failed UPDATE reading a secret that a completed op's revert regenerates must replay after the
 * completed ops, to see the new value.
 */
export function splitDeferredReaders(
  failedToReplay: readonly FailedOperation[],
  stateResources: Record<string, ResourceState>,
  completedOps: readonly CompletedOperation[]
): {
  now: FailedOperation[];
  deferred: FailedOperation[];
  late: FailedOperation[];
  awaits: ReturnType<typeof handlerChanges>;
} {
  const awaits = handlerChanges(failedToReplay, stateResources, completedOps);
  const late = [...failedOpsAfterCompleted(failedToReplay, completedOps), ...awaits.keys()];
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
    awaits,
  };
}

export async function replayDeferredReaders(
  deferred: readonly FailedOperation[],
  completed: Pick<RollbackReplayResult, 'unrestoredSecrets' | 'unrestoredReplacements'>,
  scope: {
    stateResources: Record<string, ResourceState>;
    stackName: string;
    ctx: RollbackExecutorContext;
    printing: Parameters<typeof withPrintingSecrets>[0];
    journal: FailedOpsJournal;
  },
  options: NonNullable<Parameters<typeof replayFailedOperations>[4]>,
  completedOpsRemain = false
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
        unrestoredSecrets: completed.unrestoredSecrets,
        unrestoredReplacements: completed.unrestoredReplacements,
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

export function laterFailedOpPasses(
  scope: Parameters<typeof replayDeferredReaders>[2],
  options: Parameters<typeof replayDeferredReaders>[3],
  completedOpsRemain: boolean,
  tally: (counts: { failures: number; warnings: number }) => void
): {
  late: (
    ops: FailedOperation[],
    unrestored: NonNullable<RollbackReplayResult['unrestoredReplacements']>
  ) => Promise<{ interrupted: boolean; movedUpstreams: string[] }>;
  deferred: (ops: FailedOperation[], completed: RollbackReplayResult) => Promise<boolean>;
} {
  return {
    late: async (ops, unrestored) => {
      const late = await replayDeferredReaders(
        ops,
        { unrestoredReplacements: unrestored },
        scope,
        options,
        completedOpsRemain
      );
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

export { addRestoredMoves } from '../../../deployment/rollback-executor/revision-readers.js';
