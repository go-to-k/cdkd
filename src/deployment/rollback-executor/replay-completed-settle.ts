/**
 * Pieces of the completed-op replay split out of `replay-completed.ts` to keep
 * it under the file-size cap: what a late failed-op re-create reports back
 * (go-to-k/cdkd#7725), the debug marker for a record an earlier replay put back
 * (go-to-k/cdkd#7746), and the settle of a revert that can never succeed
 * (go-to-k/cdkd#7747).
 */
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { ResourceState } from '../../types/state.js';
import { recordRollbackSkip, safe, shownLogicalId } from './messages.js';
import { classifyRollbackOp } from './plan.js';
import type { CompletedOperation, RollbackExecutorContext, RollbackReplayResult } from './types.js';

/** What a {@link replayRollbackUnbound} `lateFailedOps.run` reports back. */
export interface LateFailedOpsRun {
  /** Stopped by Ctrl-C: the replay stops too. */
  interrupted: boolean;
  /** The re-creates that moved an id (noted in the shared moves map). */
  movedUpstreams: readonly string[];
}

export function stringDependencies(deps: unknown): string[] {
  return Array.isArray(deps) ? deps.filter((d): d is string => typeof d === 'string') : [];
}

/**
 * go-to-k/cdkd#7746: a debug line when the replay reads a record an earlier
 * replay put back (a newer segment's, or a re-run's) as this op's copy, its
 * new one re-created or its old one with moved ids, where the op as journaled
 * reads a later attempt's.
 */
export function noteEarlierReplayCopy(
  op: CompletedOperation,
  action: string,
  forwardRecord: ResourceState | undefined,
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: Set<string>,
  ctx: RollbackExecutorContext
): void {
  if (
    action !== 'skip-mismatch' &&
    action !== '' &&
    typeof op.physicalId === 'string' &&
    forwardRecord?.physicalId !== op.physicalId &&
    forwardRecord?.physicalId !== op.previousState?.physicalId &&
    classifyRollbackOp(op, stateResources, orphanLogicalIds) === 'skip-mismatch'
  ) {
    ctx.logger.debug(
      safeMsg`  Rollback: ${safe(op.logicalId)} reads the copy an earlier replay put back`
    );
  }
}

/**
 * go-to-k/cdkd#7747: whether `op` is an in-place revert that can never
 * succeed, settled here as unrecoverable. Its old record depends on a resource
 * this segment CREATED (it had no record before the deploy), or on one whose
 * op the replay skipped with its old copy held by no record (`lostCopies`):
 * the copy that old record names was lost earlier (an outage run's failed
 * re-create), and AWS refuses the revert on every run. The resource stays as
 * the deploy left it (on the created copy, which is then kept for it), and the
 * segment can pop; `cdkd deploy` re-converges both.
 */
export function settleLostProducerRevert(
  op: CompletedOperation,
  action: string,
  lost: { createdInSegment: ReadonlySet<string>; lostCopies: ReadonlySet<string> },
  scope: { ctx: RollbackExecutorContext; stackName: string; result: RollbackReplayResult }
): boolean {
  if (action !== 'revert') return false;
  const producers = stringDependencies(op.previousState?.dependencies).filter(
    (id) => lost.createdInSegment.has(id) || lost.lostCopies.has(id)
  );
  if (producers.length === 0) return false;
  scope.ctx.logger.warn(
    safeMsg`  Rollback: not reverting ${shownLogicalId(op.logicalId)}: its previous configuration names ${producers.map(shownLogicalId).join(', ')} from before ${producers.length === 1 ? 'it was' : 'they were'} lost, and no such copy exists any more, so it is left as the deploy made it. Run ${proseQuoted(cdkdRemedy('cdkd deploy', scope.stackName))} to re-converge it.`
  );
  recordRollbackSkip(
    { ...scope, mask: (text) => text },
    op,
    'Its previous configuration names a resource copy lost before this deploy, so it cannot be reverted; it is left as the deploy made it.'
  );
  return true;
}
