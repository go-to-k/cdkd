import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { replacementDeletePolicy } from '../../provisioning/final-snapshot.js';
import { owedDeleteContext } from '../../state/unsettled-properties.js';
import { protectionRefusalNote } from '../../provisioning/protection-refusal.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { convertDeleteBag } from '../scalar-coerce.js';
import { supersededHolderOf, supersededKeptRemedy } from '../superseded-resources.js';
import { confirmsRemoval, sendGatedDelete } from './delete-gate.js';
import { noteDeletedCopy } from './delete-first-readers.js';
import { rollbackFinalSnapshotId, shownLogicalId, throwIfDeleteSkipped } from './messages.js';
import { replayStackMask, type ReplayOpScope } from './replay-scope.js';

/**
 * Deletes the new copy a re-adopt kept in `entry` until the cleanup, and settles the entry. A
 * failure leaves the entry for the next deploy.
 */
export async function releaseReadoptedNewCopy(
  s: ReplayOpScope,
  current: ResourceState,
  entry: SupersededResourceRecord,
  keep: (why: string) => void
): Promise<void> {
  const { op, ctx, stackName, stateResources, logger, mask, result } = s;
  if (supersededHolderOf(entry, stateResources) !== undefined) {
    keep('a record of this stack has its physical id');
    return;
  }
  const shown = mask(String(displayPhysicalId(current.resourceType, current.physicalId)));
  try {
    const { provider, provisionedBy } = ctx.providerRegistry.getProviderFor({
      resourceType: op.resourceType,
      provisionedBy: current.provisionedBy ?? op.provisionedBy,
    });
    const finalSnapshotIdentifier = rollbackFinalSnapshotId(
      op.resourceType,
      current,
      op.provisionedBy
    );
    const inlinePolicyClaimed = s.inlinePolicyWriters.claimedFor(
      op.resourceType,
      op.logicalId,
      stateResources
    );
    const answer = await sendGatedDelete({
      target: {
        kind: 'kept-copy',
        logicalId: op.logicalId,
        physicalId: current.physicalId,
        resourceType: current.resourceType,
        properties: current.properties,
        provisionedBy: current.provisionedBy,
        dependencies: current.dependencies,
      },
      registry: s.movedIdCleanups,
      provider,
      resourceType: op.resourceType,
      properties: await convertDeleteBag(
        op.resourceType,
        current.properties,
        [s.secrets, ctx.logOnlyNeedlesFor?.(op.logicalId)],
        current
      ),
      context: {
        expectedRegion: ctx.region,
        maskStackSecretNames: replayStackMask(s),
        stackHoldersStillAttached: true,
        ...(inlinePolicyClaimed && { inlinePolicyClaimed }),
        ...(finalSnapshotIdentifier !== undefined && { finalSnapshotIdentifier }),
        deletionPolicy: replacementDeletePolicy(current.updateReplacePolicy),
        supersededCopy: true,
        recordedAttributes: current.attributes,
        recordedCreateOnlyDrops: current.acceptedCreateOnlyDrops,
        recordedNoEchoLeaves: current.noEchoLeaves,
        recordedTypedPayloadLeaves: current.typedPayloadLeaves,
        recordedCustomResourceStackId: current.customResourceStackId,
        ...owedDeleteContext(current),
        maskSecrets: mask,
      },
      printing: s,
      retry: s,
    });
    throwIfDeleteSkipped(
      answer,
      op.logicalId,
      current.physicalId,
      'while deleting the new resource its reversed replacement had kept',
      { ctx, stackName, resourceType: op.resourceType, provisionedBy, mask }
    );
    if (confirmsRemoval(answer)) noteDeletedCopy(stateResources, op, 'readopt');
  } catch (error) {
    logger.warn(
      mask(
        safeMsg`  Rollback: deleting the new ${shownLogicalId(op.logicalId)} (${shown}) failed: ` +
          `${displaySafe(describeAwsFailure(error).detail)}${protectionRefusalNote(error, current.physicalId)}. ` +
          `${supersededKeptRemedy({ error, resourceType: current.resourceType, physicalId: current.physicalId })}.`
      )
    );
    result.warnings++;
    return;
  }
  s.movedIdCleanups.onSupersededSettled?.(entry);
  await s.afterOp?.(op.logicalId);
  logger.info(
    safeMsg`  Rollback: the new ${shownLogicalId(op.logicalId)} (${shown}), kept until nothing used it, is deleted`
  );
}
