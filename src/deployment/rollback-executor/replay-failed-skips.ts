import { effectiveDeletionPolicy } from '../../provisioning/final-snapshot.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { MaskerFn } from '../../provisioning/masked-retry-logger.js';
import type { ResourceState } from '../../types/state.js';
import { recordRollbackSkip, refusalResourceType, safe, shownLogicalId } from './messages.js';
import { recordHidesItsId } from './orphan-identity.js';
import { recreatesDeletedOld } from './plan.js';
import type { ReplayFailedOperationsOptions } from './replay-failed-checks.js';
import { noteRecreatedOldMove } from './replay-failed-replaced-deleted.js';
import type { FailedOperation, FailedOpReplayResult, RollbackExecutorContext } from './types.js';

export interface FailedSkipScope {
  ctx: RollbackExecutorContext;
  stackName: string;
  result: FailedOpReplayResult;
  mask: MaskerFn;
  stateResources: Record<string, ResourceState>;
}

export function skipFailedNoop(
  s: FailedSkipScope,
  op: FailedOperation,
  options: Pick<ReplayFailedOperationsOptions, 'revisionMoves'>
): void {
  const { logger } = s.ctx;
  logger.info(
    safeMsg`  Rollback: failed ${safe(op.changeType)} of ${safe(op.logicalId)} (${safe(op.resourceType)}) left nothing to revert, skipping`
  );
  // Moves live only in memory, so a re-run rebuilds them for an already re-created old copy.
  if (recreatesDeletedOld(op)) {
    logger.debug(
      safeMsg`  Rollback: ${safe(op.logicalId)}'s deleted old copy was already re-created`
    );
    noteRecreatedOldMove({ ...s, op, options });
  }
}

export function skipFailedMismatch(s: FailedSkipScope, op: FailedOperation): void {
  if (
    op.changeType === 'CREATE' &&
    Object.values(s.stateResources).some((r) => recordHidesItsId(r, op.resourceType))
  ) {
    const retained =
      effectiveDeletionPolicy(op.resourceType, op.deletionPolicy, op.attemptedProperties) ===
      'Retain';
    const finish = retained
      ? 'its DeletionPolicy retains it'
      : 'if it is not in use, delete it by hand';
    s.ctx.logger.warn(
      safeMsg`  Rollback: Skipping failed CREATE of ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}) — it created ${s.mask(String(displayPhysicalId(op.resourceType, op.physicalId)))} before failing, but a record of this stack names one of that type by an alias or address, so whether it is this one is unknown. It is left in AWS: ${finish}`
    );
    recordRollbackSkip(
      s,
      op,
      `The failed CREATE created its resource before failing, but a record of this stack names one of that type by an alias or address, so whether it is this one is unknown and it is left in AWS; ${finish}.`
    );
    return;
  }
  s.ctx.logger.warn(
    safeMsg`  Rollback: Skipping failed ${safe(op.changeType)} of ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}) — it recorded ${s.mask(String(displayPhysicalId(op.resourceType, op.physicalId)))}, which is not the resource state tracks under this id; manual attention may be required`
  );
  recordRollbackSkip(
    s,
    op,
    safeMsg`The failed ${safe(op.changeType)} recorded a physical id other than the one state now tracks under this logical id, so the rollback left it as it is; manual attention may be required.`
  );
}
