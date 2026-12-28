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
import type { RollbackExecutorContext } from './types.js';

/** How a reversal deleted its new copy: before or after re-creating the old one, or re-adopting it. */
export type DeletedCopyWhen = 'first' | 'after' | 'readopt';

/** Per state bag: the logical ids whose new copy a reversal deleted in this process. */
const deletedCopies = new WeakMap<Record<string, ResourceState>, Map<string, DeletedCopyWhen>>();

export function noteDeletedCopy(
  stateResources: Record<string, ResourceState>,
  logicalId: string,
  when: DeletedCopyWhen
): void {
  const ids = deletedCopies.get(stateResources) ?? new Map<string, DeletedCopyWhen>();
  ids.set(logicalId, when);
  deletedCopies.set(stateResources, ids);
}

/**
 * A reader whose revert runs after a reversal it depends on (its old configuration names the
 * re-created copy, or another segment holds it) is left naming the deleted copy when it fails.
 */
export function warnReaderOfDeletedCopy(
  readerId: string,
  stateResources: Record<string, ResourceState>,
  logger: Pick<Logger, 'warn'>,
  ctx: Pick<RollbackExecutorContext, 'nestedChildRevert' | 'nestedChildStack'>,
  stackName: string
): void {
  const ids = deletedCopies.get(stateResources);
  const record = Object.hasOwn(stateResources, readerId) ? stateResources[readerId] : undefined;
  if (ids === undefined || !Array.isArray(record?.dependencies)) return;
  const named = record.dependencies
    .filter((id): id is string => typeof id === 'string' && id !== readerId && ids.has(id))
    .sort();
  if (named.length === 0) return;
  const one = named.length === 1;
  const old = `the old ${one ? 'one' : 'ones'}`;
  const kinds = new Set(named.map((id) => ids.get(id)));
  const how =
    kinds.size > 1
      ? 'when it reversed their replacements'
      : kinds.has('first')
        ? `to re-create ${old}`
        : kinds.has('readopt')
          ? `when it re-adopted ${old}`
          : `when it re-created ${old}`;
  const deploy =
    ctx.nestedChildRevert === true || ctx.nestedChildStack !== undefined
      ? 'a deploy of the top-level stack'
      : proseQuoted(cdkdRemedy('cdkd deploy', stackName), '`');
  logger.warn(
    safeMsg`  Rollback: ${shownLogicalId(readerId)} may still name ${one ? 'a copy' : 'copies'} of ${named.map(shownLogicalId).join(', ')} that no longer ${one ? 'exists' : 'exist'}: this rollback deleted the new ${one ? 'one' : 'ones'} ${how}. ` +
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
