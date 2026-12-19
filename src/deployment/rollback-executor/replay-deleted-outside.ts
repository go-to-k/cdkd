/**
 * The failed-op replay's catch for a revert that threw (`replayFailedOperations`).
 *
 * - go-to-k/cdkd#6106: a force-revert of a resource AWS reports gone (deleted
 *   outside cdkd) fails on every re-run, so the op is skipped with `cdkd
 *   drift`'s remedy and leaves the journal instead of failing.
 * - go-to-k/cdkd#8642: unless a cdkd update of the record reached AWS and did
 *   not settle (`removedByOwnUpdate`; the journaled `ownUpdateMarked` since
 *   #8662): then that update's own handler removed it, and the replay
 *   re-creates it from the pre-deploy record, as CloudFormation's rollback
 *   re-runs the handler with the previous model.
 */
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

/** The `ROLLBACK_RESOURCE_SKIPPED` reason of a destroy's replay over a resource its own update removed. */
export const OWN_REMOVAL_DESTROY_SKIP_CAUSE =
  'AWS reports the resource no longer exists after its failed update removed it; the destroy drops its record.';

/** The warning for the same case: the op's own update removed it, so it is not named "deleted outside cdkd". */
function ownRemovalDestroyLine(op: FailedOperation): string {
  return safeMsg`${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}): AWS reports this resource no longer exists after its failed update removed it; the destroy drops its record.`;
}

/** What the catch reads from `replayFailedOperations`' iteration. */
export type RevertErrorScope = Omit<
  ReplacedDeletedScope,
  'op' | 'newCopy' | 'keepPending' | 'result' | 'options'
> & {
  options: ReplacedDeletedScope['options'] &
    Pick<ReplayFailedOperationsOptions, 'previousFromRecord'>;
  result: FailedOpReplayResult;
  /** The route a CREATE arm resolved (issue #1366); undefined on the UPDATE arm. */
  createRollbackRoute: 'sdk' | 'cc-api' | undefined;
};

/**
 * Settle the error a failed op's arm threw: a `revert-failed-update` whose
 * resource is gone is re-created (#8642) or skipped as deleted outside cdkd
 * (#6106); anything else, or a re-create that fails, is recorded as a revert
 * failure and keeps `op` in `pending` for a re-run.
 */
export async function settleFailedOpRevertError(
  action: FailedOpActionKind,
  op: FailedOperation,
  revertError: unknown,
  s: RevertErrorScope,
  pending: Set<FailedOperation>
): Promise<void> {
  let failure: unknown = revertError;
  const gone = await goneUnderRecord(action, op, s);
  if (gone === 'own-update') {
    // AWS read it gone: its own record no longer holds its key, for this re-create only.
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
    // A destroy drops the stack's records: nothing to re-create, and not "outside cdkd".
    s.ctx.logger.warn(s.mask(`  Rollback: ${ownRemovalDestroyLine(op)}`));
    recordRollbackSkip(s, op, OWN_REMOVAL_DESTROY_SKIP_CAUSE);
    (s.result.deletedOutsideOps ??= []).push(op);
    return;
  }
  recordFailedOpRevertFailure(s, op, action, failure, s.createRollbackRoute);
  pending.add(op);
}

/**
 * After the `revert-failed-update` arm threw: whether AWS reports the op's
 * resource gone, and who removed it. Only when the record still names the
 * resource the read addressed: the revert targets the current record, which a
 * later segment's replacement may have moved to another id, and a failure
 * there says nothing about the old one. A destroy's replay never re-creates
 * (it drops the stack's records), but does not call its own removal "outside".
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
  // The automatic rollback knows this run's own marks; a later process reads the op's (#8662).
  const own = s.options.previousFromRecord?.get(op.logicalId);
  const ownRemoval = own !== undefined ? own.names.size > 0 : removedByOwnUpdate(op, current);
  if (!ownRemoval) return 'outside';
  return s.options.forDestroy === true ? 'own-update-destroy' : 'own-update';
}
