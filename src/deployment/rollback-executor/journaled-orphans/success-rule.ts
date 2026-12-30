import type { ResourceState } from '../../../types/state.js';
import type { ResourceIdentityVerdict } from '../../../types/resource.js';
import type { Logger } from '../../../types/config.js';
import {
  askForeignHolder,
  createdResourceStillThere,
  mintedRecordDiffers,
  recordHidesItsId,
  recordHoldsId,
} from '../orphan-identity.js';
import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import { isCustomResourceType } from '../../../provisioning/custom-resource-secure-references.js';
import { effectiveDeletionPolicy } from '../../../provisioning/final-snapshot.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import {
  type FailedOperation,
  type RollbackExecutorContext,
  isReplacedRecord,
  markProvenDistinctFromRecord,
} from '../../rollback-executor.js';
import type { JournaledOrphans } from '../journaled-orphans.js';
import type { ForeignHolding } from './foreign-holder-scan.js';
import { withGuardReadRetry } from '../../guard-read-retry.js';

export async function applySuccessRule(
  orphans: JournaledOrphans,
  stateResources: Record<string, ResourceState>,
  deployLogicalIds: ReadonlySet<string>,
  foreignHolder: (resourceType: string, physicalId: string) => Promise<ForeignHolding>,
  stack: string,
  logger: Logger,
  isInterrupted: (() => boolean) | undefined,
  identityCtx: Pick<RollbackExecutorContext, 'providerRegistry' | 'region'>
): Promise<{
  unreadable: Set<FailedOperation>;
  tracked: Set<FailedOperation>;
  proven: Set<FailedOperation>;
}> {
  const unreadable = new Set<FailedOperation>();
  const tracked = new Set<FailedOperation>();
  const proven = new Set<FailedOperation>();
  let interrupted = false;
  for (const { ops } of orphans.segments) {
    for (const op of ops) {
      if (op.physicalIdRecoveredFromError !== true || !op.physicalId) continue;
      if (interrupted || isInterrupted?.()) {
        interrupted = true;
        unreadable.add(op);
        continue;
      }
      const opId = op.physicalId;
      const holders = isCustomResourceType(op.resourceType)
        ? [Object.hasOwn(stateResources, op.logicalId) ? stateResources[op.logicalId] : undefined]
        : Object.values(stateResources);
      if (holders.some((r) => recordHoldsId(r, op.resourceType, opId))) {
        tracked.add(op);
        continue;
      }
      const retained =
        effectiveDeletionPolicy(op.resourceType, op.deletionPolicy, op.attemptedProperties) ===
        'Retain';
      if (
        !retained &&
        Object.values(stateResources).some((r) => recordHidesItsId(r, op.resourceType))
      ) {
        logger.warn(
          safeMsg`${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)}), which a failed deploy ` +
            safeMsg`of stack ${stack} created, is not deleted: a record of this stack names one of that type by an ` +
            'alias or address, so whether it is this one is unknown.'
        );
        op.physicalIdRecoveredFromError = false;
        continue;
      }
      const hasRecord = Object.prototype.hasOwnProperty.call(stateResources, op.logicalId);
      const record = hasRecord ? stateResources[op.logicalId] : undefined;
      const recordUnderId = hasRecord && !isReplacedRecord(op, record);
      if (recordUnderId || deployLogicalIds.has(op.logicalId)) {
        const verdict = recordUnderId
          ? await recordIdentity(op, record, identityCtx, logger)
          : 'unknown';
        if (verdict === 'same') {
          tracked.add(op);
          continue;
        }
        if (verdict !== 'different') {
          op.physicalIdRecoveredFromError = false;
          continue;
        }
        markProvenDistinctFromRecord(op, record!);
      }
      const answer = await askForeignHolder(foreignHolder, { ...op, physicalId: op.physicalId });
      const holding =
        retained && answer?.kind === 'unreadable' && answer.byAlias === true ? undefined : answer;
      if (holding === undefined) {
        const created = await createdResourceStillThere(op, identityCtx);
        if (created === 'proven') proven.add(op);
        else if (created === 'gone') {
          // Settle now: a delete sent later could hit a resource since created under the same
          // name.
          logger.info(
            safeMsg`${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)}), which a failed deploy ` +
              safeMsg`of stack ${stack} created, is already gone: nothing to delete.`
          );
          tracked.add(op);
        } else if (created === 'mismatch') {
          logger.warn(
            safeMsg`${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)}), which a failed deploy ` +
              safeMsg`of stack ${stack} created, is not deleted: the resource now under its physical id is another ` +
              'one (its identity differs from the one that deploy recorded, so its name was reused).'
          );
          op.physicalIdRecoveredFromError = false;
        } else if (created === 'unproven') {
          logger.warn(
            safeMsg`${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)}), which a failed deploy ` +
              safeMsg`of stack ${stack} created, is not deleted: nothing proves the resource now under its physical ` +
              'id is the one that deploy created (it may have been deleted and its name reused).'
          );
          op.physicalIdRecoveredFromError = false;
        }
        continue;
      }
      if (holding.kind === 'held') {
        logger.warn(
          safeMsg`${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)}), which a failed deploy ` +
            safeMsg`of stack ${stack} created, is not deleted: ${holding.by} holds a resource of that type under ` +
            'the same physical id.'
        );
        op.physicalIdRecoveredFromError = false;
        continue;
      }
      logger.warn(
        safeMsg`${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)}), which a failed deploy ` +
          safeMsg`of stack ${stack} created, is not deleted: ${holding.what}, so whether another stack holds it is unknown.`
      );
      // Its record reads the same next time, so waiting for a readable one never ends.
      if (holding.byAlias === true) op.physicalIdRecoveredFromError = false;
      else unreadable.add(op);
    }
  }
  return { unreadable, tracked, proven };
}

async function recordIdentity(
  op: FailedOperation,
  record: ResourceState | undefined,
  ctx: Pick<RollbackExecutorContext, 'providerRegistry' | 'region'>,
  logger: Logger
): Promise<ResourceIdentityVerdict> {
  if (
    typeof record !== 'object' ||
    record === null ||
    record.resourceType !== op.resourceType ||
    typeof record.physicalId !== 'string' ||
    record.physicalId === '' ||
    !op.physicalId
  ) {
    return 'unknown';
  }
  try {
    const { provider } = ctx.providerRegistry.getProviderFor({
      resourceType: op.resourceType,
      provisionedBy: op.provisionedBy,
    });
    if (typeof provider.isSameResource !== 'function') {
      return mintedRecordDiffers(op, record) ? 'different' : 'unknown';
    }
    const same = provider.isSameResource.bind(provider);
    const journaledId = op.physicalId;
    return await withGuardReadRetry(
      () =>
        same(
          journaledId,
          {
            physicalId: record.physicalId,
            ...(record.provisionedBy !== undefined && { provisionedBy: record.provisionedBy }),
          },
          op.resourceType,
          { expectedRegion: ctx.region }
        ),
      op.resourceType,
      { silent: true }
    );
  } catch (err) {
    // Log the error class only: AWS text may quote the account, role or an unmasked resource name.
    logger.debug(
      safeMsg`Could not compare ${logicalIdShown(op.logicalId)}'s journaled resource with its state record (${displaySafe(err instanceof Error ? err.name : typeof err)}).`
    );
    return 'unknown';
  }
}
