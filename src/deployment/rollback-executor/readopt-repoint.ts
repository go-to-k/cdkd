import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import { withNameGenerationReached } from '../../state/name-generation.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { deleteChangedNothing } from '../../provisioning/delete-started.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../utils/display-safe.js';
import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../retryable-errors.js';
import { canRecordSuperseded, namesSameResource } from '../superseded-resources.js';
import { keptCopyIdentity } from './replaced-survivor.js';
import { shownLogicalId } from './messages.js';
import type { ReplayOpScope } from './replay-scope.js';

export interface ReadoptRepoint {
  /** A throwing save carried the re-point: the delete needs no `destroyUnsettled` marker. */
  readonly saved: boolean;
  /** The delete is done: the save that follows drops the new copy's entry. */
  settle(): void;
  /** The delete did not finish: the record names the new copy again, as before the step. */
  undo(error: unknown): Promise<void>;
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
  const record = hooks?.onSuperseded;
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
  // A save drops every entry a record names from the loaded state: an undo lists the old copy's again.
  const oldCopyEntries = (
    hooks?.supersededNaming?.(prev) ??
    (ctx.supersededResources ?? []).filter((row) => namesSameResource(row.state, prev))
  ).filter((row) => row.heldForCredentialReaders === undefined);
  const putBack = (): void => {
    stateResources[op.logicalId] = current;
    drop(entry);
    for (const row of oldCopyEntries) record(row);
  };
  const repointed = withNameGenerationReached(prev, op.logicalId, op.nameGeneration);
  const repoint = (): void => {
    stateResources[op.logicalId] = repointed;
    record(entry);
  };
  repoint();
  const marks = ctx.deleteMarks;
  const saveNow = marks?.saveNow;
  if (saveNow === undefined) {
    await afterOp?.(op.logicalId);
  } else {
    try {
      await saveNow();
    } catch (error) {
      putBack();
      throw markNonRetryable(
        new CdkdError(
          safeMsg`Could not save the state of ${stackName} naming the old ${shownLogicalId(op.logicalId)} before the rollback deletes its new resource, so the delete was not sent: ` +
            safeMsg`${asIsMessage(describeAwsFailure(error).detail)}. State and the rollback journal keep the new resource.`,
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
    undo: async (error) => {
      putBack();
      if (marks === undefined || saveNow === undefined) return;
      // The marker names the record again unless the delete changed nothing. A save that does not
      // land leaves the re-point save in S3: keep it in memory too, so later saves name both copies.
      try {
        if (!deleteChangedNothing(error)) await marks.beforeDelete(op.logicalId);
        await saveNow();
      } catch (saveError) {
        marks.settle(op.logicalId);
        repoint();
        logger.warn(
          safeMsg`  Rollback: could not save the state of ${stackName} after ${shownLogicalId(op.logicalId)}'s new resource ` +
            safeMsg`(${mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}) was not deleted: ` +
            safeMsg`${asIsMessage(describeAwsFailure(saveError).detail)}. The rollback keeps the old resource's record, with the new one listed for the next ${'`cdkd deploy`'} to delete.`
        );
        result.warnings++;
      }
    },
  };
}
