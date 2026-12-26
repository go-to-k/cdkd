import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import { withNameGenerationReached } from '../../state/name-generation.js';
import { canRecordSuperseded, namesSameResource } from '../superseded-resources.js';
import { keptCopyIdentity } from './replaced-survivor.js';
import { rollbackFinalSnapshotId } from './messages.js';
import type { ReplayOpScope } from './replay-scope.js';

export interface ReadoptRepoint {
  /** The delete is done: the save that follows drops the new copy's entry. */
  settle(): void;
  /** The delete failed: the record names the new copy again, as before the step. */
  undo(): void;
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
  inlinePolicyClaimed: unknown
): Promise<ReadoptRepoint | undefined> {
  const { op, stateResources, ctx, afterOp } = s;
  const hooks = s.movedIdCleanups;
  const record = hooks?.onSuperseded;
  const drop = hooks?.onSupersededSettled;
  if (record === undefined || drop === undefined) return undefined;
  if (!canRecordSuperseded(current, { inlinePolicyClaimed: inlinePolicyClaimed || undefined })) {
    return undefined;
  }
  const { verifiable, recorded } = await keptCopyIdentity(
    ctx,
    current.resourceType ?? op.resourceType,
    current.physicalId
  );
  if (!verifiable) return undefined;
  const policy = current.updateReplacePolicy;
  const finalSnapshotIdentifier = rollbackFinalSnapshotId(
    op.resourceType,
    current,
    op.provisionedBy
  );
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
  // The save drops every entry a record now names: an undo lists the old copy's again.
  const oldCopyEntries = (ctx.supersededResources ?? []).filter(
    (row) => row.heldForCredentialReaders === undefined && namesSameResource(row.state, prev)
  );
  stateResources[op.logicalId] = withNameGenerationReached(prev, op.logicalId, op.nameGeneration);
  record(entry);
  await afterOp?.(op.logicalId);
  return {
    settle: () => {
      drop(entry);
    },
    undo: () => {
      stateResources[op.logicalId] = current;
      drop(entry);
      for (const row of oldCopyEntries) record(row);
    },
  };
}
