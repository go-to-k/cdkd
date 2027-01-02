import type { ResourceState } from '../../types/state.js';
import type { MaskerFn } from '../../provisioning/masked-retry-logger.js';
import { noteRetainedResource } from '../../provisioning/providers/create-token-ledger.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { safeMsg } from '../../utils/display-safe.js';
import { currentAttemptGuard } from './attempt-guard.js';
import { effectiveProvisionedBy, safe } from './messages.js';
import { failedOpOwnRecord, keptAccessKeyRecord, recordUnderIdIsNotOwn } from './plan.js';
import type { ReplayFailedOperationsOptions } from './replay-failed-checks.js';
import { noteRetainedCreate, type MovedIdCleanupQueue } from './replay-moved-id-cleanup.js';
import { noteRolledBackCreate } from './replay-scope.js';
import { noteKnownCopy } from './revision-readers.js';
import type { FailedOperation, FailedOpReplayResult, RollbackExecutorContext } from './types.js';

/** A failed CREATE under `DeletionPolicy: Retain`: left in AWS, its record dropped. Its route. */
export async function replayFailedCreateRetain(s: {
  op: FailedOperation;
  stateResources: Record<string, ResourceState>;
  stackName: string;
  ctx: RollbackExecutorContext;
  options: ReplayFailedOperationsOptions & { movedIdCleanups: MovedIdCleanupQueue };
  result: FailedOpReplayResult;
  rolledBack: Parameters<typeof noteRolledBackCreate>[0];
  mask: MaskerFn;
}): Promise<'sdk' | 'cc-api' | undefined> {
  const { op, stateResources, stackName, ctx, options, result, rolledBack, mask } = s;
  // A replacement orphan's id holds what it replaced: never orphan or drop that record.
  const failedCreateRecord = failedOpOwnRecord(op, stateResources);
  const orphanProvisionedBy = effectiveProvisionedBy(failedCreateRecord, op.provisionedBy);
  const dropsRecord = !recordUnderIdIsNotOwn(op, stateResources);
  if (dropsRecord && failedCreateRecord !== undefined) {
    await currentAttemptGuard()?.admit({
      logicalId: op.logicalId,
      physicalId: failedCreateRecord.physicalId,
      resourceType: failedCreateRecord.resourceType,
      kind: 'move',
    });
  }
  // A kept access key with no record still gets one: delete guards read only recorded keys.
  const keptKey = failedCreateRecord === undefined ? keptAccessKeyRecord(op) : undefined;
  await noteRetainedResource(
    op.resourceType,
    op.logicalId,
    failedCreateRecord?.physicalId,
    op.physicalId
  );
  noteKnownCopy(options.revisionMoves, op.physicalId);
  noteRetainedCreate(options.movedIdCleanups.leftLiveReaders, op, failedCreateRecord);
  const orphanRecord = failedCreateRecord ?? keptKey;
  if (orphanRecord) {
    const orphaned = {
      logicalId: op.logicalId,
      orphanedAt: Date.now(),
      state: orphanRecord,
    };
    result.orphaned.push(orphaned);
    options.onOrphan?.(orphaned);
  }
  if (dropsRecord) {
    delete stateResources[op.logicalId];
    noteRolledBackCreate(rolledBack, op, failedCreateRecord);
  }
  ctx.logger.info(
    safeMsg`  Rollback: leaving partially-created ${safe(op.logicalId)} (${safe(op.resourceType)}) in AWS ` +
      '(DeletionPolicy: Retain)' +
      (op.physicalId
        ? safeMsg` as ${mask(String(displayPhysicalId(op.resourceType, op.physicalId)))}`
        : '') +
      (failedCreateRecord
        ? ' — removed from state'
        : keptKey
          ? ' — it was never in state; recorded as a rollback orphan'
          : ' — it was never in state')
  );
  await options.afterOp?.(op.logicalId);
  ctx.recordEvent?.({
    eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
    stackName,
    operation: 'CREATE',
    logicalId: op.logicalId,
    resourceType: op.resourceType,
    ...(orphanProvisionedBy && { provisionedBy: orphanProvisionedBy }),
  });
  return orphanProvisionedBy;
}
