import type { Logger } from '../../types/config.js';
import type { ResourceState } from '../../types/state.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { safeMsg } from '../../utils/display-safe.js';
import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../retryable-errors.js';
import { canRecordSuperseded } from '../superseded-resources.js';
import { refusedHolders, refusedReadersWayOut } from './invalid-refusals.js';
import { rerunRollbackPhrase, shownLogicalId } from './messages.js';
import type { ReplayOpScope } from './replay-scope.js';
import type { CompletedOperation, RollbackExecutorContext } from './types.js';

/** Per state bag: the logical ids whose new copy a delete-first reversal deleted in this process. */
const deletedFirst = new WeakMap<Record<string, ResourceState>, Set<string>>();

export function noteDeletedFirstCopy(
  stateResources: Record<string, ResourceState>,
  logicalId: string
): void {
  const ids = deletedFirst.get(stateResources) ?? new Set<string>();
  ids.add(logicalId);
  deletedFirst.set(stateResources, ids);
}

/**
 * A reader whose revert runs after a delete-first reversal it depends on cannot run first (its old
 * configuration names the re-created copy), so when it fails it is left naming the deleted copy.
 */
export function warnReaderOfDeletedFirstCopy(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  logger: Pick<Logger, 'warn'>,
  ctx: Pick<RollbackExecutorContext, 'nestedChildRevert' | 'nestedChildStack'>,
  stackName: string
): void {
  const ids = deletedFirst.get(stateResources);
  const record = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  if (ids === undefined || !Array.isArray(record?.dependencies)) return;
  const named = record.dependencies
    .filter((id): id is string => typeof id === 'string' && id !== op.logicalId && ids.has(id))
    .sort();
  if (named.length === 0) return;
  const one = named.length === 1;
  const deploy =
    ctx.nestedChildRevert === true || ctx.nestedChildStack !== undefined
      ? 'a deploy of the top-level stack'
      : proseQuoted(cdkdRemedy('cdkd deploy', stackName), '`');
  logger.warn(
    safeMsg`  Rollback: ${shownLogicalId(op.logicalId)} may still name ${one ? 'a copy' : 'copies'} of ${named.map(shownLogicalId).join(', ')} that no longer ${one ? 'exists' : 'exist'}: this rollback deleted the new ${one ? 'one' : 'ones'} to re-create the old ${one ? 'one' : 'ones'}. ` +
      safeMsg`Re-running ${rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))} retries its revert, or ${deploy} re-converges it.`
  );
}

/** Of `ids`, those whose current record still depends on the op's new copy. */
export function stillNamingNewCopy(
  s: Pick<ReplayOpScope, 'stateResources' | 'op'>,
  ids: readonly string[]
): string[] {
  return ids.filter((id) => {
    const record = Object.hasOwn(s.stateResources, id) ? s.stateResources[id] : undefined;
    return Array.isArray(record?.dependencies) && record.dependencies.includes(s.op.logicalId);
  });
}

/**
 * A reversal that cannot keep the new copy (deleted first, or no entry can list it) refuses while a
 * reader whose revert failed still names it: the delete would leave the reader dangling.
 */
export function refuseRemovingFailedReadersCopy(
  s: ReplayOpScope,
  current: ResourceState,
  deletedFirst: boolean
): void {
  const readers = s.readersOnNewCopy?.(true);
  if (readers === undefined) return;
  if (!deletedFirst && readers.recordSuperseded !== undefined && canRecordSuperseded(current, {})) {
    return;
  }
  // A reader with a copy of its own is `refuseRemovingOrphanReadersCopy`'s.
  const ownCopy = new Set(readers.failedCopies ?? []);
  const holders = [
    ...new Set(stillNamingNewCopy(s, readers.blocking).filter((id) => !ownCopy.has(id))),
  ].sort();
  if (holders.length === 0) return;
  // Not a peek: marks the copy kept for its readers, as a refused re-adopt does, so the sweep can
  // still re-point what this op's own record names.
  s.readersOnNewCopy?.();
  const one = holders.length === 1;
  const { refused, nestedRows, onlyRefused, unrestorable } = refusedHolders(
    s.stackName,
    s.ctx.region,
    holders,
    s.op.logicalId
  );
  const orphanToo =
    (refused.length > 0 || unrestorable.length > 0) && s.ctx.nestedChildRevert !== true
      ? safeMsg` With --orphan, name ${shownLogicalId(s.op.logicalId)} too: this reversal cannot keep its new resource beside the old one.`
      : '';
  throw markNonRetryable(
    new CdkdError(
      safeMsg`Not reversing the replacement of ${shownLogicalId(s.op.logicalId)} yet: ` +
        safeMsg`${holders.map(shownLogicalId).join(', ')} did not revert and still ${one ? 'uses' : 'use'} its new resource ` +
        safeMsg`(${s.mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}), ` +
        (deletedFirst
          ? 'which this reversal deletes before re-creating the old one. '
          : 'which this reversal cannot keep. ') +
        (onlyRefused
          ? `State and the rollback journal keep the new resource.`
          : `State and the rollback journal keep the new resource; re-running ` +
            `${rerunRollbackPhrase(s.ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))} reverts ${one ? 'it' : 'them'} first, then reverses it.`) +
        refusedReadersWayOut(s.ctx, refused, onlyRefused, nestedRows, unrestorable) +
        orphanToo,
      'ROLLBACK_NEW_COPY_IN_USE'
    )
  );
}
