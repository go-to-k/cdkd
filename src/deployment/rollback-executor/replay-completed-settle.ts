/**
 * Pieces of the completed-op replay split out of `replay-completed.ts` to keep
 * it under the file-size cap: what a late failed-op re-create reports back
 * (go-to-k/cdkd#7725), the debug marker for a record an earlier replay put back
 * (go-to-k/cdkd#7746), and the settle of a revert AWS refused for good
 * (go-to-k/cdkd#7747).
 */
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { ResourceState } from '../../types/state.js';
import { recordRollbackSkip, safe, shownLogicalId } from './messages.js';
import { classifyRollbackOp } from './plan.js';
import { isRetryableTransientError, retryClassificationText } from '../retryable-errors.js';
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
 * go-to-k/cdkd#7747: settle an in-place revert AWS refused for good because
 * its old configuration names a copy lost before the deploy. Only after the
 * revert was SENT and refused non-retryably (not found / invalid), and only
 * when the old properties (as the replay sent them, moved ids applied) hold,
 * where the current record holds a dependency's live id, another id that no
 * record holds any more. Every re-run would repeat that refusal, so it is
 * reported once as unrecoverable (the failure the replay counted becomes a
 * recorded skip): the resource stays as the deploy left it, and what it uses
 * is kept for it. `cdkd deploy` re-converges both.
 */
export function settleLostCopyRevert(
  op: CompletedOperation,
  action: string,
  error: unknown,
  replayed: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  scope: { ctx: RollbackExecutorContext; stackName: string; result: RollbackReplayResult }
): boolean {
  if (action !== 'revert' || error === undefined) return false;
  const text = retryClassificationText(error);
  if (isRetryableTransientError(error, text) || !REFUSED_FOR_GOOD.test(text)) return false;
  const current = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  const producers = lostCopyProducers(replayed.previousState?.properties, current, stateResources);
  if (producers.length === 0) return false;
  scope.result.failures--;
  scope.ctx.logger.warn(
    safeMsg`  Rollback: not reverting ${shownLogicalId(op.logicalId)}: its previous configuration names a copy of ${producers.map(shownLogicalId).join(', ')} lost before this deploy, which AWS refuses, so it is left as the deploy made it. Run ${proseQuoted(cdkdRemedy('cdkd deploy', scope.stackName))} to re-converge it.`
  );
  recordRollbackSkip(
    { ...scope, mask: (t) => t },
    op,
    'Its previous configuration names a resource copy lost before this deploy, which AWS refuses, so it cannot be reverted; it is left as the deploy made it.'
  );
  return true;
}

/** A refusal no wait or re-run changes: a missing referent, an invalid value. */
const REFUSED_FOR_GOOD = /not.?found|does not exist|NoSuch|Invalid|Validation/i;

/**
 * The dependencies whose live id the current record holds where the old
 * properties hold another id that no record holds: walked in parallel, by
 * key and by index.
 */
function lostCopyProducers(
  oldProps: unknown,
  current: ResourceState | undefined,
  stateResources: Record<string, ResourceState>
): string[] {
  if (current === undefined) return [];
  const live = new Map<string, string>();
  for (const dep of stringDependencies(current.dependencies)) {
    const id = Object.hasOwn(stateResources, dep) ? stateResources[dep]?.physicalId : undefined;
    if (typeof id === 'string') live.set(id, dep);
  }
  const held = new Set(Object.values(stateResources).map((r) => r?.physicalId));
  const out = new Set<string>();
  const walk = (oldValue: unknown, curValue: unknown): void => {
    if (typeof curValue === 'string') {
      const dep = live.get(curValue);
      if (
        dep !== undefined &&
        typeof oldValue === 'string' &&
        oldValue !== curValue &&
        !held.has(oldValue)
      ) {
        out.add(dep);
      }
      return;
    }
    if (Array.isArray(curValue) && Array.isArray(oldValue)) {
      curValue.forEach((v, k) => walk(oldValue[k], v));
      return;
    }
    if (
      curValue !== null &&
      typeof curValue === 'object' &&
      oldValue !== null &&
      typeof oldValue === 'object'
    ) {
      for (const [k, v] of Object.entries(curValue))
        walk((oldValue as Record<string, unknown>)[k], v);
    }
  };
  walk(oldProps, current.properties);
  return [...out].sort();
}
