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
import { classifyRollbackOp, isReplacementOp, type ReplayMoves } from './plan/classify.js';
import { noteNewCopyDeleted, type NewCopyDeleted } from './reversal-stamp.js';

/**
 * How a reversal let its new copy go: deleted before re-creating the old one, sent its delete after
 * re-creating or re-adopting it, or found it already gone.
 */
export type DeletedCopyWhen = NewCopyDeleted;

/**
 * Per state bag: the logical ids whose new copy a reversal deleted, in this process or, by its
 * journaled stamp, in an earlier run.
 */
const deletedCopies = new WeakMap<Record<string, ResourceState>, Map<string, DeletedCopyWhen>>();
/** Per state bag: the reader-and-copy pairs already warned of, so a later step repeats none. */
const warnedPairs = new WeakMap<Record<string, ResourceState>, Set<string>>();

/** Also notes it on the op, for the reversal's stamp. */
export function noteDeletedCopy(
  stateResources: Record<string, ResourceState>,
  op: CompletedOperation,
  when: DeletedCopyWhen
): void {
  noteNewCopyDeleted(op, when);
  const ids = deletedCopies.get(stateResources) ?? new Map<string, DeletedCopyWhen>();
  ids.set(op.logicalId, when);
  deletedCopies.set(stateResources, ids);
}

/** Notes the new copies a removed newer segment's reversals let go, carried onto this segment. */
export function noteCarriedDeletedCopies(
  stateResources: Record<string, ResourceState>,
  carried: Readonly<Record<string, DeletedCopyWhen>> | undefined
): void {
  if (carried === undefined) return;
  const ids = deletedCopies.get(stateResources) ?? new Map<string, DeletedCopyWhen>();
  for (const [logicalId, when] of Object.entries(carried)) ids.set(logicalId, when);
  deletedCopies.set(stateResources, ids);
}

/**
 * Notes each new copy an earlier run's reversal deleted, from its stamp: the in-process note died
 * with that run. Only a delete the stamp records as landed or gone counts.
 */
export function noteJournaledDeletedCopies(
  operations: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: Set<string>,
  moves?: ReplayMoves
): void {
  for (const op of operations) {
    const when = op.reversal?.newCopy === 'deleted' ? op.reversal.newCopyDeleted : undefined;
    if (when === undefined || !isReplacementOp(op) || orphanLogicalIds.has(op.logicalId)) continue;
    if (!Object.hasOwn(stateResources, op.logicalId)) continue;
    if (classifyRollbackOp(op, stateResources, orphanLogicalIds, moves) !== 'skip-already-done') {
      continue;
    }
    const ids = deletedCopies.get(stateResources) ?? new Map<string, DeletedCopyWhen>();
    ids.set(op.logicalId, when);
    deletedCopies.set(stateResources, ids);
  }
}

/**
 * A reader whose revert runs after a reversal it depends on (its old configuration names the
 * re-created copy, another segment holds it, or the rollback stopped first) is left naming the
 * deleted copy. `lasting`: AWS refuses its revert for good, so only a deploy moves it on.
 */
export function warnReaderOfDeletedCopy(
  readerId: string,
  stateResources: Record<string, ResourceState>,
  logger: Pick<Logger, 'warn'>,
  ctx: Pick<RollbackExecutorContext, 'nestedChildRevert' | 'nestedChildStack'>,
  stackName: string,
  lasting = false
): boolean {
  const ids = deletedCopies.get(stateResources);
  const record = Object.hasOwn(stateResources, readerId) ? stateResources[readerId] : undefined;
  if (ids === undefined || !Array.isArray(record?.dependencies)) return false;
  const warned = warnedPairs.get(stateResources) ?? new Set<string>();
  const pair = (id: string): string => JSON.stringify([readerId, id]);
  const named = [
    ...new Set(
      record.dependencies.filter(
        (id): id is string =>
          typeof id === 'string' && id !== readerId && ids.has(id) && !warned.has(pair(id))
      )
    ),
  ].sort();
  if (named.length === 0) return false;
  for (const id of named) warned.add(pair(id));
  warnedPairs.set(stateResources, warned);
  const one = named.length === 1;
  const old = `the old ${one ? 'one' : 'ones'}`;
  const kinds = new Set(named.map((id) => ids.get(id)));
  // Only a delete-first reversal is sure it deleted the copy: a later delete may find it gone or
  // handed to another owner.
  const them = one ? 'the new one' : 'the new ones';
  const what =
    kinds.size === 1 && kinds.has('first')
      ? `that no longer ${one ? 'exists' : 'exist'}: this rollback deleted ${them} to re-create ${old}`
      : `that this rollback no longer keeps: ${
          kinds.size > 1
            ? `it let ${them} go when it reversed their replacements`
            : kinds.has('gone')
              ? `it found ${them} already gone when it re-created ${old}`
              : kinds.has('readopt')
                ? `it let ${them} go when it re-adopted ${old}`
                : `it let ${them} go when it re-created ${old}`
        }`;
  const deploy =
    ctx.nestedChildRevert === true || ctx.nestedChildStack !== undefined
      ? 'a deploy of the top-level stack'
      : proseQuoted(cdkdRemedy('cdkd deploy', stackName), '`');
  logger.warn(
    safeMsg`  Rollback: ${shownLogicalId(readerId)} may still name ${one ? 'a copy' : 'copies'} of ${named.map(shownLogicalId).join(', ')} ${what}. ` +
      (lasting
        ? safeMsg`AWS refuses its revert for good, so a re-run cannot move it on: ${deploy} re-converges it.`
        : safeMsg`Re-running ${rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))} retries its revert, or ${deploy} re-converges it.`)
  );
  return true;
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
            rerunAfter(s, holders, readers.settledAttempting ?? [])) +
        refusedReadersWayOut(s.ctx, refused, onlyRefused, nestedRows, unrestorable) +
        orphanToo,
      'ROLLBACK_NEW_COPY_IN_USE'
    )
  );
}

/** An unreverted failed update that may read the copy holds it too: only --revert-failed reverts it. */
function rerunAfter(
  s: ReplayOpScope,
  holders: readonly string[],
  attempting: readonly string[]
): string {
  const them = holders.length === 1 ? 'it' : 'them';
  const failed = [...new Set(attempting)].filter((id) => !holders.includes(id)).sort();
  if (failed.length === 0) {
    return `${rerunRollbackPhrase(s.ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))} reverts ${them} first, then reverses it.`;
  }
  const rerun = rerunRollbackPhrase(
    s.ctx,
    proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')
  );
  return safeMsg`${rerun} reverts ${them} and the failed update of ${failed.map(shownLogicalId).join(', ')} first, then reverses it.`;
}
