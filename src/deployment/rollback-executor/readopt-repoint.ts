import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import { withNameGenerationReached } from '../../state/name-generation.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../utils/display-safe.js';
import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../retryable-errors.js';
import { canRecordSuperseded, supersededKeptRemedy } from '../superseded-resources.js';
import { keptCopyIdentity } from './replaced-survivor.js';
import { shownLogicalId } from './messages.js';
import type { ReplayOpScope } from './replay-scope.js';

export interface ReadoptRepoint {
  /** A throwing save carried the re-point: the delete needs no `destroyUnsettled` marker. */
  readonly saved: boolean;
  /** The delete is done: the save that follows drops the new copy's entry. */
  settle(): void;
  /** The delete did not finish: the entry stays for the next deploy to delete. */
  kept(error: unknown): void;
}

/**
 * Before a re-adopt deletes the new copy: one save points the record at the old copy and lists the
 * new one superseded, so a kill at any later point leaves each live copy named by a record.
 * `undefined` when the new copy cannot be listed; the caller then re-points after the delete.
 */
export async function repointBeforeNewCopyDelete(
  s: ReplayOpScope,
  current: ResourceState,
  prev: ResourceState,
  deleteContext: { inlinePolicyClaimed: unknown; finalSnapshotIdentifier: string | undefined }
): Promise<ReadoptRepoint | undefined> {
  const { op, stateResources, ctx, afterOp, logger, mask, result, stackName } = s;
  const hooks = s.movedIdCleanups;
  // The readers' hook also tells the replay which kept copy still reads what.
  const record = s.readersOnNewCopy?.(true).recordSuperseded ?? hooks?.onSuperseded;
  const drop = hooks?.onSupersededSettled;
  if (record === undefined || drop === undefined) return undefined;
  const inlinePolicyClaimed = deleteContext.inlinePolicyClaimed || undefined;
  if (!canRecordSuperseded(current, { inlinePolicyClaimed })) return undefined;
  const { verifiable, recorded } = await keptCopyIdentity(
    ctx,
    current.resourceType ?? op.resourceType,
    current.physicalId
  );
  if (!verifiable) return undefined;
  const policy = current.updateReplacePolicy;
  const { finalSnapshotIdentifier } = deleteContext;
  const entry: SupersededResourceRecord = {
    logicalId: op.logicalId,
    supersededAt: Date.now(),
    state: current,
    ...recorded,
    ...((policy === 'Delete' || policy === 'Snapshot' || policy === 'RetainExceptOnCreate') && {
      updateReplacePolicy: policy,
    }),
    ...(finalSnapshotIdentifier !== undefined && { finalSnapshotIdentifier }),
  };
  // Both live copies stay named from here on, whatever happens to the delete: never put it back.
  stateResources[op.logicalId] = withNameGenerationReached(prev, op.logicalId, op.nameGeneration);
  record(entry);
  const shownNew = mask(String(displayPhysicalId(current.resourceType, current.physicalId)));
  const saveNow = ctx.deleteMarks?.saveNow;
  if (saveNow === undefined) {
    await afterOp?.(op.logicalId);
  } else {
    try {
      await saveNow();
    } catch (error) {
      throw markNonRetryable(
        new CdkdError(
          safeMsg`Could not save the state of ${stackName} naming the old ${shownLogicalId(op.logicalId)} before the rollback deletes its new resource (${shownNew}), so the delete was not sent: ` +
            safeMsg`${asIsMessage(describeAwsFailure(error).detail)}. A later save of this rollback records the old resource with the new one listed for the next ${'`cdkd deploy`'} to delete; until then the rollback journal names the old one.`,
          'ROLLBACK_READOPT_UNSAVED'
        )
      );
    }
  }
  return {
    saved: saveNow !== undefined,
    settle: () => {
      drop(entry);
    },
    kept: (error) => {
      logger.warn(
        safeMsg`  Rollback: ${shownLogicalId(op.logicalId)} is restored to its old resource, but its new resource (${shownNew}) was not deleted. ` +
          safeMsg`${supersededKeptRemedy({ error, resourceType: current.resourceType, physicalId: current.physicalId })}.`
      );
      result.warnings++;
    },
  };
}
