import {
  DELETED_OUTSIDE_SKIP_CAUSE,
  deletedOutsideCdkdMessage,
  failedUpdateResourceIsGone,
  removedByOwnUpdate,
} from '../deleted-outside-cdkd.js';
import { getStackRecords } from '../stack-records-scope.js';
import { recordRollbackSkip, refusalResourceType, shownLogicalId } from './messages.js';
import { safeMsg } from '../../utils/display-safe.js';
import { recordFailedOpRevertFailure } from './replay-failed-failure.js';
import {
  isLeftDependencyHold,
  isUnrestoredDependencyRefusal,
  LEFT_DEPENDENCY_SKIP_CAUSE,
} from './unrestored-replacements.js';
import {
  recreateFailedReplacedDeleted,
  type ReplacedDeletedScope,
} from './replay-failed-replaced-deleted.js';
import type { ResourceState } from '../../types/state.js';
import type { ReplayFailedOperationsOptions } from './replay-failed-checks.js';
import type {
  FailedOpActionKind,
  FailedOpReplayResult,
  FailedOperation,
  RollbackExecutorContext,
} from './types.js';

export const OWN_REMOVAL_DESTROY_SKIP_CAUSE =
  'AWS reports the resource no longer exists after its failed update removed it; the destroy drops its record.';

function ownRemovalDestroyLine(op: FailedOperation): string {
  return safeMsg`${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}): AWS reports this resource no longer exists after its failed update removed it; the destroy drops its record.`;
}

export type RevertErrorScope = Omit<
  ReplacedDeletedScope,
  'op' | 'newCopy' | 'keepPending' | 'result' | 'options'
> & {
  options: ReplacedDeletedScope['options'] &
    Pick<ReplayFailedOperationsOptions, 'previousFromRecord'>;
  result: FailedOpReplayResult;
  createRollbackRoute: 'sdk' | 'cc-api' | undefined;
};

export async function settleFailedOpRevertError(
  action: FailedOpActionKind,
  op: FailedOperation,
  revertError: unknown,
  s: RevertErrorScope,
  pending: Set<FailedOperation>
): Promise<void> {
  let failure: unknown = revertError;
  if (isLeftDependencyHold(revertError)) {
    s.ctx.logger.warn(revertError.message);
    recordRollbackSkip(s, op, LEFT_DEPENDENCY_SKIP_CAUSE);
    // Unsent: a kept segment replays it again, when the replacement may be restored.
    pending.add(op);
    (s.result.heldOps ??= []).push(op);
    return;
  }
  if (isUnrestoredDependencyRefusal(revertError)) (s.result.heldOps ??= []).push(op);
  // Refused before any call: reading AWS for a gone resource would add one.
  const gone = isUnrestoredDependencyRefusal(revertError)
    ? undefined
    : await goneUnderRecord(action, op, s);
  if (gone === 'own-update') {
    const keys = getStackRecords()?.ccCreateKeys;
    keys?.confirmOwnRemoval(op.logicalId);
    try {
      await recreateFailedReplacedDeleted(
        { ...s, op, newCopy: 'none', keepPending: () => pending.add(op) },
        'own-update'
      );
      return;
    } catch (recreateError) {
      failure = recreateError;
    } finally {
      keys?.endOwnRemoval(op.logicalId);
    }
  } else if (gone === 'outside') {
    s.ctx.logger.warn(s.mask(`  Rollback: ${deletedOutsideCdkdMessage(op, true)}`));
    recordRollbackSkip(s, op, DELETED_OUTSIDE_SKIP_CAUSE);
    (s.result.deletedOutsideOps ??= []).push(op);
    return;
  } else if (gone === 'own-update-destroy') {
    s.ctx.logger.warn(s.mask(`  Rollback: ${ownRemovalDestroyLine(op)}`));
    recordRollbackSkip(s, op, OWN_REMOVAL_DESTROY_SKIP_CAUSE);
    (s.result.deletedOutsideOps ??= []).push(op);
    return;
  }
  recordFailedOpRevertFailure(s, op, action, failure, s.createRollbackRoute);
  pending.add(op);
}

/**
 * Revert targets the current record; if a later segment moved its id, a failure says nothing about
 * the old resource.
 */
async function goneUnderRecord(
  action: FailedOpActionKind,
  op: FailedOperation,
  s: {
    ctx: Pick<RollbackExecutorContext, 'providerRegistry'>;
    stateResources: Record<string, ResourceState | undefined>;
    options: {
      forDestroy?: boolean | undefined;
      previousFromRecord?: ReplayFailedOperationsOptions['previousFromRecord'];
    };
  }
): Promise<'own-update' | 'own-update-destroy' | 'outside' | undefined> {
  if (action !== 'revert-failed-update') return undefined;
  const current = s.stateResources[op.logicalId];
  if (current === undefined || current.physicalId !== op.previousState?.physicalId) {
    return undefined;
  }
  if (!(await failedUpdateResourceIsGone({ providerRegistry: s.ctx.providerRegistry }, op))) {
    return undefined;
  }
  const own = s.options.previousFromRecord?.get(op.logicalId);
  const ownRemoval =
    own !== undefined
      ? own.names.size > 0 && op.updatedViaSdk !== true
      : removedByOwnUpdate(op, current);
  if (!ownRemoval) return 'outside';
  return s.options.forDestroy === true ? 'own-update-destroy' : 'own-update';
}
