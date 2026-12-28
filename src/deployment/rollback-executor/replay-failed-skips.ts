import { effectiveDeletionPolicy } from '../../provisioning/final-snapshot.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { MaskerFn } from '../../provisioning/masked-retry-logger.js';
import type { ResourceState } from '../../types/state.js';
import { recordRollbackSkip, refusalResourceType, safe, shownLogicalId } from './messages.js';
import { recordHidesItsId } from './orphan-identity.js';
import { recreatedOwnRemoval, recreatesDeletedOld } from './plan.js';
import { readSuspect } from '../deploy-engine/deploy-flow/destroy-unsettled.js';
import { currentReplaySegmentStart } from '../stack-access-keys.js';
import type { ReplayFailedOperationsOptions } from './replay-failed-checks.js';
import { noteRecreatedOldMove } from './replay-failed-replaced-deleted.js';
import { noteRecreatedRecord } from './replay-delete-marks.js';
import type { FailedOperation, FailedOpReplayResult, RollbackExecutorContext } from './types.js';

export interface FailedSkipScope {
  ctx: RollbackExecutorContext;
  stackName: string;
  result: FailedOpReplayResult;
  mask: MaskerFn;
  stateResources: Record<string, ResourceState>;
}

export async function skipFailedNoop(
  s: FailedSkipScope,
  op: FailedOperation,
  options: Pick<ReplayFailedOperationsOptions, 'revisionMoves'>
): Promise<void> {
  const { logger } = s.ctx;
  logger.info(
    safeMsg`  Rollback: failed ${safe(op.changeType)} of ${safe(op.logicalId)} (${safe(op.resourceType)}) left nothing to revert, skipping`
  );
  const record = Object.hasOwn(s.stateResources, op.logicalId)
    ? s.stateResources[op.logicalId]
    : undefined;
  const restored = recreatedOwnRemoval(op, record, options.revisionMoves);
  // Moves live only in memory, so a re-run rebuilds them for an already re-created old copy.
  if (recreatesDeletedOld(op) || restored) {
    logger.debug(
      safeMsg`  Rollback: ${safe(op.logicalId)}'s deleted old copy was already re-created`
    );
    noteRecreatedOldMove({ ...s, op, options });
    await noteRestoredMarkedCopy(s.ctx, s.stackName, op.logicalId, record, {
      op,
      result: s.result,
    });
  }
}

/**
 * A copy an earlier run re-created and saved is noted for the settle again. A later run may be
 * deleting it: only a delete sent before the segment, of a copy AWS reads, settles.
 */
export async function noteRestoredMarkedCopy(
  ctx: Pick<RollbackExecutorContext, 'deleteMarks' | 'providerRegistry' | 'logger'>,
  stackName: string,
  logicalId: string,
  record: ResourceState | undefined,
  kept?: Parameters<typeof noteRecreatedRecord>[2]
): Promise<void> {
  const segmentAt = currentReplaySegmentStart();
  if (
    record === undefined ||
    segmentAt === undefined ||
    ctx.deleteMarks?.heldMarkedBy?.(logicalId, segmentAt) !== true
  ) {
    return;
  }
  const verdict = await readSuspect(
    {
      providerRegistry: ctx.providerRegistry,
      childState: () => Promise.resolve(undefined),
      logger: ctx.logger,
    },
    stackName,
    logicalId,
    record
  );
  if (verdict === 'present') noteRecreatedRecord(ctx.deleteMarks, logicalId, kept);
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
