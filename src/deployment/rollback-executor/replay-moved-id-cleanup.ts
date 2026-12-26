import { owedDeleteContext } from '../../state/unsettled-properties.js';
import type { ResourceProvider, ResourceUpdateResult } from '../../types/resource.js';
import type { ResourceState, StackState, SupersededResourceRecord } from '../../types/state.js';
import {
  oldCopyGoneCause,
  unrecordedOldCopyRemedy,
  untrackedOldCopyNote,
} from '../old-copy-mismatch.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { protectionRefusalNote } from '../../provisioning/protection-refusal.js';
import { replacementDeletePolicy } from '../../provisioning/final-snapshot.js';
import { displaySafe } from '../../utils/display-safe.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  addSuperseded,
  canRecordSuperseded,
  namesSameResource,
  removeSuperseded,
  supersededResourcesOf,
  supersededKeptRemedy,
} from '../superseded-resources.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import { replayStackMask, withReplayDeletePrinting } from './replay-scope.js';
import { convertDeleteBag } from '../scalar-coerce.js';
import { safe, shownLogicalId, throwIfDeleteSkipped } from './messages.js';
import { deleteWithRollbackRetry } from './replay-retry.js';
import type { MaskerFn } from '../../provisioning/masked-retry-logger.js';
import type { RollbackExecutorContext, RollbackReplayResult } from './types.js';
import { keepRetainedAccessKeys } from '../stack-access-keys.js';

interface MovedIdCleanup {
  readonly logicalId: string;
  readonly sent: ResourceState;
  readonly provider: ResourceProvider;
  readonly provisionedBy: 'sdk' | 'cc-api' | undefined;
  readonly superseded: SupersededResourceRecord | undefined;
  readonly secrets: RecordedSecretValues;
  readonly mask: MaskerFn;
}

export interface MovedIdCleanupQueue {
  readonly pending: MovedIdCleanup[];
  readonly onSuperseded: ((entry: SupersededResourceRecord) => void) | undefined;
  readonly onSupersededSettled: ((entry: SupersededResourceRecord) => unknown) | undefined;
  /** The entries the run's saves list for `state`'s resource, loaded ones included. */
  readonly supersededNaming?: ((state: ResourceState) => SupersededResourceRecord[]) | undefined;
}

export function newMovedIdCleanupQueue(hooks: {
  onSuperseded?: ((entry: SupersededResourceRecord) => void) | undefined;
  onSupersededSettled?: ((entry: SupersededResourceRecord) => unknown) | undefined;
  supersededNaming?: ((state: ResourceState) => SupersededResourceRecord[]) | undefined;
}): MovedIdCleanupQueue {
  return {
    pending: [],
    onSuperseded: hooks.onSuperseded,
    onSupersededSettled: hooks.onSupersededSettled,
    supersededNaming: hooks.supersededNaming,
  };
}

/**
 * One queue per segment: an id a --revert-failed update moved off is deleted only after completed
 * ops revert too.
 */
export function segmentCleanupOptions(
  shared: boolean,
  host: Pick<StackState, 'supersededResources'>,
  /**
   * Settled entries must leave `base` too, or the save carries them and the next deploy re-sends
   * Delete.
   */
  base?: Pick<StackState, 'supersededResources'>
): {
  onSuperseded: (entry: SupersededResourceRecord) => void;
  onSupersededSettled: (entry: SupersededResourceRecord) => boolean;
  supersededNaming: (state: ResourceState) => SupersededResourceRecord[];
  listedCopies: () => SupersededResourceRecord[];
  movedIdCleanups?: MovedIdCleanupQueue;
} {
  const lists = base === undefined ? [host] : [host, base];
  const listedCopies = (): SupersededResourceRecord[] => [
    ...new Set(lists.flatMap((list) => supersededResourcesOf(list))),
  ];
  const hooks = {
    supersededNaming: (state: ResourceState) =>
      lists.flatMap((list) =>
        supersededResourcesOf(list).filter((own) => namesSameResource(own.state, state))
      ),
    onSuperseded: (entry: SupersededResourceRecord) => addSuperseded(host, entry),
    onSupersededSettled: (entry: SupersededResourceRecord) => {
      let removed = false;
      for (const list of lists) {
        for (const own of supersededResourcesOf(list)) {
          if (!namesSameResource(own.state, entry.state)) continue;
          removeSuperseded(list, own);
          removed = true;
        }
      }
      return removed;
    },
  };
  return shared
    ? { ...hooks, listedCopies, movedIdCleanups: newMovedIdCleanupQueue(hooks) }
    : { ...hooks, listedCopies };
}

/**
 * Retain (and Snapshot without --skip-final-snapshot) keeps the old id; else record it superseded
 * BEFORE the delete.
 */
export async function queueMovedIdCleanup(
  queue: MovedIdCleanupQueue | undefined,
  scope: {
    ctx: Pick<RollbackExecutorContext, 'logger' | 'skipFinalSnapshot'>;
    result: Pick<RollbackReplayResult, 'warnings'>;
    mask: MaskerFn;
    stateResources: Record<string, ResourceState>;
  },
  op: { logicalId: string },
  sent: ResourceState,
  answer: Pick<ResourceUpdateResult, 'oldPhysicalIdLeftForCleanup'> | undefined,
  route: {
    provider: ResourceProvider;
    provisionedBy: 'sdk' | 'cc-api' | undefined;
    secrets: RecordedSecretValues;
  }
): Promise<void> {
  const { logicalId } = op;
  const { mask } = scope;
  if (queue === undefined || answer?.oldPhysicalIdLeftForCleanup !== true) return;
  if (scope.stateResources[logicalId]?.physicalId === sent.physicalId) return;
  const shown = displaySafe(mask(String(displayPhysicalId(sent.resourceType, sent.physicalId))));
  const policy = sent.updateReplacePolicy;
  if (policy === 'Retain') {
    await keepRetainedAccessKeys(sent.resourceType, logicalId, sent.physicalId);
    scope.ctx.logger.info(
      mask(
        `  Rollback: ${safe(logicalId)} has UpdateReplacePolicy: Retain — the physical id it ` +
          `moved off (${shown}) is not sent a Delete and is no longer tracked by cdkd`
      )
    );
    return;
  }
  if (policy === 'Snapshot' && scope.ctx.skipFinalSnapshot !== true) {
    scope.ctx.logger.warn(
      mask(
        `  ⚠ Rollback: ${safe(logicalId)} has UpdateReplacePolicy: Snapshot, which a custom ` +
          `resource cannot take — the physical id it moved off (${shown}) is not sent a Delete ` +
          `and is no longer tracked by cdkd`
      )
    );
    scope.result.warnings++;
    return;
  }
  const record = canRecordSuperseded(sent, {});
  const superseded: SupersededResourceRecord | undefined =
    record && queue.onSuperseded !== undefined
      ? {
          logicalId,
          supersededAt: Date.now(),
          state: sent,
          ...((policy === 'Delete' || policy === 'RetainExceptOnCreate') && {
            updateReplacePolicy: policy,
          }),
        }
      : undefined;
  if (superseded !== undefined) queue.onSuperseded?.(superseded);
  queue.pending.push({
    logicalId,
    sent,
    provider: route.provider,
    provisionedBy: route.provisionedBy,
    superseded,
    secrets: route.secrets,
    mask,
  });
  scope.ctx.logger.info(
    mask(
      `  Rollback: ${safe(logicalId)} moved off ${shown}, which is sent a Delete once the ` +
        `rollback completes`
    )
  );
}

export async function runMovedIdCleanups(
  queue: MovedIdCleanupQueue,
  scope: {
    stateResources: Record<string, ResourceState>;
    stackName: string;
    ctx: RollbackExecutorContext;
    result: RollbackReplayResult;
    afterOp: ((logicalId: string) => Promise<void> | void) | undefined;
    interrupted: boolean;
  }
): Promise<void> {
  const { stateResources, stackName, ctx, result, afterOp } = scope;
  const { logger } = ctx;
  const entries = queue.pending.splice(0);
  for (const entry of entries) {
    const { logicalId, sent, mask, superseded } = entry;
    const shown = displaySafe(mask(String(displayPhysicalId(sent.resourceType, sent.physicalId))));
    const untracked = (why: string): void => {
      ctx.recordEvent?.({
        eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
        stackName,
        operation: 'UPDATE',
        logicalId,
        resourceType: sent.resourceType,
        ...(entry.provisionedBy && { provisionedBy: entry.provisionedBy }),
        physicalId: sent.physicalId,
        reason: mask(
          `The rollback moved ${logicalId} off ${shown}, which ${why}; it is no longer ` +
            `tracked by cdkd.`
        ),
      });
    };
    if (scope.interrupted) {
      logger.warn(
        mask(
          `  Rollback: the physical id ${safe(logicalId)} moved off (${shown}) was not sent its ` +
            `Delete: the rollback was interrupted. ` +
            (superseded !== undefined
              ? `${supersededKeptRemedy('not-sent')}.`
              : `It is no longer tracked by cdkd; delete what the handler made under it manually.`)
        )
      );
      result.warnings++;
      if (superseded === undefined) untracked('was not sent its Delete (interrupted)');
      continue;
    }
    const settle = async (): Promise<void> => {
      if (superseded === undefined) return;
      queue.onSupersededSettled?.(superseded);
      try {
        await afterOp?.(logicalId);
      } catch (saveError) {
        logger.warn(
          mask(
            `  Rollback: saving state after settling the physical id ${safe(logicalId)} moved ` +
              `off (${shown}) failed: ${displaySafe(describeAwsFailure(saveError).detail)}`
          )
        );
        result.warnings++;
      }
    };
    const holder = Object.entries(stateResources).find(
      ([, record]) =>
        typeof record === 'object' && record !== null && record.physicalId === sent.physicalId
    )?.[0];
    if (holder !== undefined) {
      logger.warn(
        mask(
          `  Rollback: the physical id ${safe(logicalId)} moved off (${shown}) is not sent a ` +
            `Delete: ${safe(holder)} records the same physical id, and cdkd never ` +
            `deletes an id a record names`
        )
      );
      result.warnings++;
      await settle();
      continue;
    }
    let deleted = false;
    try {
      const sentProperties = await convertDeleteBag(
        sent.resourceType,
        sent.properties,
        [entry.secrets, ctx.logOnlyNeedlesFor?.(logicalId)],
        sent
      );
      const sendOutcome = () =>
        withReplayDeletePrinting(
          {
            ctx,
            op: { logicalId, changeType: 'UPDATE', resourceType: sent.resourceType },
            secrets: entry.secrets,
          },
          () =>
            entry.provider.delete(logicalId, sent.physicalId, sent.resourceType, sentProperties, {
              expectedRegion: ctx.region,
              maskStackSecretNames: replayStackMask({
                ctx,
                op: { logicalId },
                secrets: entry.secrets,
              }),
              deletionPolicy: replacementDeletePolicy(sent.updateReplacePolicy),
              supersededCopy: true,
              recordedAttributes: sent.attributes,
              recordedCreateOnlyDrops: sent.acceptedCreateOnlyDrops,
              recordedNoEchoLeaves: sent.noEchoLeaves,
              recordedTypedPayloadLeaves: sent.typedPayloadLeaves,
              recordedCustomResourceStackId: sent.customResourceStackId,
              ...owedDeleteContext(sent),
              maskSecrets: mask,
            })
        );
      const outcome = await deleteWithRollbackRetry(entry.provider, sendOutcome, logicalId, {
        logger,
        isInterrupted: undefined,
        mask,
      });
      throwIfDeleteSkipped(
        outcome,
        logicalId,
        sent.physicalId,
        'while deleting the physical id the rollback moved off',
        {
          ctx,
          stackName,
          resourceType: sent.resourceType,
          provisionedBy: entry.provisionedBy,
          mask,
        }
      );
      deleted = true;
    } catch (deleteError) {
      const goneCause = oldCopyGoneCause(deleteError, sent.resourceType);
      if (goneCause !== undefined) {
        logger.warn(
          mask(
            `  ⚠ Rollback: the ${sent.resourceType} ${shownLogicalId(logicalId)} moved off (${shown}) ` +
              `was not deleted: ${goneCause}. ${untrackedOldCopyNote(sent.resourceType)}`
          )
        );
        result.warnings++;
        await settle();
        continue;
      }
      logger.warn(
        mask(
          `  Rollback: ${shownLogicalId(logicalId)} was restored, but deleting the physical id ` +
            `it moved off (${shown}) failed: ${displaySafe(describeAwsFailure(deleteError).detail)}${protectionRefusalNote(deleteError, sent.physicalId)}. ` +
            (superseded !== undefined
              ? `${supersededKeptRemedy({ error: deleteError, resourceType: sent.resourceType, physicalId: sent.physicalId })}.`
              : `${unrecordedOldCopyRemedy(deleteError, 'It is no longer tracked by cdkd; delete what the handler made under it manually')}.`)
        )
      );
      result.warnings++;
      if (superseded === undefined) untracked('its Delete did not complete');
    }
    if (deleted) {
      logger.info(mask(`  ✓ Rollback: ${safe(logicalId)}'s old physical id (${shown}) deleted`));
      await settle();
    }
  }
}
