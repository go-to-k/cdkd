/**
 * Two of the failed-op replay's skip arms, split out of `replay-failed.ts`
 * to keep it under the file-size cap: the no-op skip (with the move a re-run
 * rebuilds for an old copy already re-created, go-to-k/cdkd#7725) and the
 * warned mismatch (go-to-k/cdkd#4552, a delete-first UPDATE's since #7726).
 */
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { MaskerFn } from '../../provisioning/masked-retry-logger.js';
import type { ResourceState } from '../../types/state.js';
import { recordRollbackSkip, refusalResourceType, safe, shownLogicalId } from './messages.js';
import { recreatesDeletedOld } from './plan.js';
import type { ReplayFailedOperationsOptions } from './replay-failed-checks.js';
import { noteRecreatedOldMove } from './replay-failed-replaced-deleted.js';
import type { FailedOperation, FailedOpReplayResult, RollbackExecutorContext } from './types.js';

/** What both arms read from the replay's iteration. */
export interface FailedSkipScope {
  ctx: RollbackExecutorContext;
  stackName: string;
  result: FailedOpReplayResult;
  mask: MaskerFn;
  stateResources: Record<string, ResourceState>;
}

/** `skip-failed-noop`: nothing left to revert. */
export function skipFailedNoop(
  s: FailedSkipScope,
  op: FailedOperation,
  options: Pick<ReplayFailedOperationsOptions, 'revisionMoves'>
): void {
  const { logger } = s.ctx;
  logger.info(
    safeMsg`  Rollback: failed ${safe(op.changeType)} of ${safe(op.logicalId)} (${safe(op.resourceType)}) left nothing to revert, skipping`
  );
  // go-to-k/cdkd#7725: an old copy an earlier run (or a newer segment)
  // already re-created: the move lives only in memory, so it is rebuilt for
  // the reader sweep and the reverts that follow.
  if (recreatesDeletedOld(op)) {
    logger.debug(
      safeMsg`  Rollback: ${safe(op.logicalId)}'s deleted old copy was already re-created`
    );
    noteRecreatedOldMove({ ...s, op, options });
  }
}

/**
 * `skip-failed-mismatch` (go-to-k/cdkd#4552): the failed op may have
 * provisioned the resource it recorded, which state no longer tracks. Nothing
 * is deleted (state names another resource here); the recorded one is named,
 * masked, since once the op leaves the journal this line is the only place it
 * appears. The event, like every skip event, carries no physical id.
 */
export function skipFailedMismatch(s: FailedSkipScope, op: FailedOperation): void {
  s.ctx.logger.warn(
    safeMsg`  Rollback: Skipping failed ${safe(op.changeType)} of ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}) — it recorded ${s.mask(String(displayPhysicalId(op.resourceType, op.physicalId)))}, which is not the resource state tracks under this id; manual attention may be required`
  );
  recordRollbackSkip(
    s,
    op,
    safeMsg`The failed ${safe(op.changeType)} recorded a physical id other than the one state now tracks under this logical id, so the rollback left it as it is; manual attention may be required.`
  );
}
