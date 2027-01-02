import type { ResourceState } from '../types/state.js';
import { handlerChanges } from './rollback-executor/failed-after-completed.js';
import { heldFromSweep } from './rollback-executor/plan.js';
import { type LateFailedOpsRun, revertedIds } from './rollback-executor/replay-completed-settle.js';
import type { ReplayRollbackOptions } from './rollback-executor/replay-options.js';
import { replayRunView } from './rollback-executor/replay-view.js';
import { revertsAhead, withOtherWaits } from './rollback-executor/reverts-ahead.js';
import type { RevisionMoves } from './rollback-executor/revision-readers.js';
import type {
  CompletedOperation,
  FailedOperation,
  FailedOpReplayResult,
} from './rollback-executor/types.js';
import type { UnrestoredReplacements } from './rollback-executor/unrestored-replacements.js';

/**
 * The passes over the failed operations of one segment of a nested child, ordered as the child's
 * own rollback orders them: `first` before the completed replay, `late` from inside it.
 */
export async function childFailedOpPasses(
  failed: readonly FailedOperation[],
  completed: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  moves: RevisionMoves,
  replay: (
    ops: FailedOperation[],
    unrestoredReplacements?: UnrestoredReplacements
  ) => Promise<FailedOpReplayResult>
): Promise<{
  late: Pick<ReplayRollbackOptions, 'lateFailedOps' | 'heldReaders'>;
  counts: { failures: number; warnings: number };
}> {
  const handlers = handlerChanges(failed, stateResources, completed);
  const ahead = withOtherWaits(
    revertsAhead(
      failed,
      stateResources,
      completed,
      undefined,
      replayRunView(moves, () => [])
    ),
    handlers
  );
  const counts = { failures: 0, warnings: 0 };
  const run = async (
    ops: FailedOperation[],
    unrestored?: UnrestoredReplacements
  ): Promise<LateFailedOpsRun> => {
    const result = await replay(ops, unrestored);
    counts.failures += result.failures;
    counts.warnings += result.warnings;
    return {
      interrupted: result.interrupted === true,
      movedUpstreams: result.movedUpstreams ?? [],
      reverted: revertedIds(ops, result),
    };
  };
  const ops = failed.filter((op) => ahead.has(op) || handlers.has(op));
  const now = failed.filter((op) => !ops.includes(op));
  if (now.length > 0) await run(now);
  return {
    late:
      ops.length > 0
        ? {
            heldReaders: heldFromSweep(ops, failed, stateResources),
            lateFailedOps: { ops, run, awaits: handlers, ahead },
          }
        : {},
    counts,
  };
}
