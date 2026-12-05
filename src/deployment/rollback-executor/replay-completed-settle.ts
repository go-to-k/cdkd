/**
 * Pieces of the completed-op replay split out of `replay-completed.ts` to keep
 * it under the file-size cap: what a late failed-op re-create reports back
 * (go-to-k/cdkd#7725), the debug marker for a record an earlier replay put back
 * (go-to-k/cdkd#7746), and the settle of a revert AWS refused for good
 * (go-to-k/cdkd#7747).
 */
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { ResourceState } from '../../types/state.js';
import { recordRollbackSkip, safe, shownLogicalId } from './messages.js';
import { classifyRollbackOp, deepEqual, isReplacementOp } from './plan.js';
import {
  isAmbiguousOutcomeError,
  isThrottlingError,
  isTransientServerError,
} from '../retryable-errors.js';
import { isAmbiguousSocketError } from '../retryable-errors/transient.js';
import type { CompletedOperation, RollbackExecutorContext, RollbackReplayResult } from './types.js';

/** What a {@link replayRollbackUnbound} `lateFailedOps.run` reports back. */
export interface LateFailedOpsRun {
  /** Stopped by Ctrl-C: the replay stops too. */
  interrupted: boolean;
  /** The re-creates that moved an id (noted in the shared moves map). */
  movedUpstreams: readonly string[];
}

export function stringDependencies(deps: unknown): string[] {
  return Array.isArray(deps) ? deps.filter((d): d is string => typeof d === 'string') : [];
}

/**
 * go-to-k/cdkd#7746: a debug line when the replay reads a record an earlier
 * replay put back (a newer segment's, or a re-run's) as this op's copy, its
 * new one re-created or its old one with moved ids, where the op as journaled
 * reads a later attempt's.
 */
export function noteEarlierReplayCopy(
  op: CompletedOperation,
  action: string,
  forwardRecord: ResourceState | undefined,
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: Set<string>,
  ctx: RollbackExecutorContext
): void {
  if (
    action !== 'skip-mismatch' &&
    action !== '' &&
    typeof op.physicalId === 'string' &&
    forwardRecord?.physicalId !== op.physicalId &&
    forwardRecord?.physicalId !== op.previousState?.physicalId &&
    classifyRollbackOp(op, stateResources, orphanLogicalIds) === 'skip-mismatch'
  ) {
    ctx.logger.debug(
      safeMsg`  Rollback: ${safe(op.logicalId)} reads the copy an earlier replay put back`
    );
  }
}

/**
 * go-to-k/cdkd#7747: settle an in-place revert AWS refused for good because
 * its old configuration names a copy lost before the deploy. Only after the
 * revert was SENT and refused non-retryably (not found / invalid), and only
 * when the old properties (as the replay sent them, moved ids applied) hold,
 * where the current record holds a dependency's live id, another id that no
 * record holds any more. Every re-run would repeat that refusal, so it is
 * reported once as unrecoverable (a recorded skip, never a failure): the resource stays as the deploy left it, and what it uses
 * is kept for it. `cdkd deploy` re-converges both.
 */
export function settleLostCopyRevert(
  op: CompletedOperation,
  action: string,
  error: unknown,
  replayed: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  scope: { ctx: RollbackExecutorContext; stackName: string; result: RollbackReplayResult },
  /** The segment's ops: a copy one of them restores is never "lost". */
  operations: readonly CompletedOperation[] = []
): boolean {
  if (action !== 'revert' || !refusedForGood(error)) return false;
  const current = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  const lost = lostCopyProducers(replayed.previousState?.properties, current, stateResources);
  // go-to-k/cdkd#7746: an id a replacement op of this segment deleted (its old
  // copy), while the producer's record holds exactly that op's new-copy
  // properties (its new copy, put back by a newer segment), is one this
  // rollback must restore, never one lost before the deploy (that was
  // deleted by this deploy's own forward run): a refusal over it is left a
  // failure for the re-run. A producer the record shows another deploy made
  // (#7747's CREATE) does not match.
  const restoredHere = (dep: string, id: string): boolean => {
    const record = Object.hasOwn(stateResources, dep) ? stateResources[dep] : undefined;
    return operations.some(
      (o) =>
        o.logicalId === dep &&
        isReplacementOp(o) &&
        o.previousState?.physicalId === id &&
        o.properties !== undefined &&
        deepEqual(record?.properties, o.properties)
    );
  };
  if ([...lost].some(([dep, ids]) => ids.some((id) => restoredHere(dep, id)))) return false;
  const producers = [...lost.keys()].sort();
  if (producers.length === 0) return false;
  scope.ctx.logger.warn(
    safeMsg`  Rollback: not reverting ${shownLogicalId(op.logicalId)}: its previous configuration names a copy of ${producers.map(shownLogicalId).join(', ')} lost before this deploy, which AWS refuses, so it is left as the deploy made it. Run ${proseQuoted(cdkdRemedy('cdkd deploy', scope.stackName))} to re-converge it.`
  );
  recordRollbackSkip(
    { ...scope, mask: (t) => t },
    op,
    'Its previous configuration names a resource copy lost before this deploy, which AWS refuses, so it cannot be reverted; it is left as the deploy made it.'
  );
  return true;
}

/**
 * A refusal no wait or re-run changes, read from the AWS error NAME: a missing
 * referent or an invalid value. Never an auth or credential error (an expired
 * token reads "invalid" too), and never one cdkd retries.
 */
export function refusedForGood(error: unknown): boolean {
  // The whole `cause` chain: an SDK provider wraps AWS's error in a
  // ProvisioningError, and Cloud Control reports its code as `ccErrorCode`.
  const links: object[] = [];
  for (let link: unknown = error; link !== null && typeof link === 'object' && links.length < 8;) {
    if (links.includes(link)) break;
    links.push(link);
    link = (link as { cause?: unknown }).cause;
  }
  if (links.length === 0) return false;
  const nameOf = (link: object): string =>
    String((link as { name?: unknown }).name ?? (link as { Code?: unknown }).Code ?? '');
  for (const link of links) {
    // Auth by the error's NAME / code only: a message names properties
    // (`AccessTokenValidity`) as freely as it names tokens.
    const ccCode = (link as { ccErrorCode?: unknown }).ccErrorCode;
    if (AUTH_ERROR.test(nameOf(link)) || (typeof ccCode === 'string' && AUTH_ERROR.test(ccCode))) {
      return false;
    }
    // The replay's retries are spent: only a throttle, a 5xx, a network or an
    // ambiguous outcome is still a reason to think AWS might accept it. Not
    // the message patterns the retry classifier keeps for eventual
    // consistency ('does not exist'): that is AWS's usual not-found text.
    if (
      isThrottlingError(link) ||
      isTransientServerError(link) ||
      isAmbiguousOutcomeError(link) ||
      isAmbiguousSocketError(link)
    ) {
      return false;
    }
  }
  return links.some((link) => {
    const ccCode = (link as { ccErrorCode?: unknown }).ccErrorCode;
    return (
      (typeof ccCode === 'string' && CC_REFUSED_FOR_GOOD.has(ccCode)) ||
      REFUSED_FOR_GOOD.test(nameOf(link))
    );
  });
}
/** Cloud Control's codes for a missing referent or an invalid request. */
const CC_REFUSED_FOR_GOOD: ReadonlySet<string> = new Set(['NotFound', 'InvalidRequest']);
const REFUSED_FOR_GOOD =
  /^(ResourceNotFound|NoSuch|InvalidParameter|InvalidRequest|ValidationException|NotFound)|NotFound(Exception)?$|DoesNotExist(Exception)?$/;
const AUTH_ERROR =
  /Token|UnrecognizedClient|AccessDenied|SignatureDoesNotMatch|AuthFailure|Credentials|NotAuthorized|Unauthorized/i;

/**
 * The dependencies whose live id the current record holds where the old
 * properties hold another id that no record holds: walked in parallel, by
 * key and by index.
 */
function lostCopyProducers(
  oldProps: unknown,
  current: ResourceState | undefined,
  stateResources: Record<string, ResourceState>
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (current === undefined) return out;
  const live = new Map<string, string>();
  for (const dep of stringDependencies(current.dependencies)) {
    const id = Object.hasOwn(stateResources, dep) ? stateResources[dep]?.physicalId : undefined;
    if (typeof id === 'string') live.set(id, dep);
  }
  const held = new Set(Object.values(stateResources).map((r) => r?.physicalId));
  const walk = (oldValue: unknown, curValue: unknown): void => {
    if (typeof curValue === 'string') {
      const dep = live.get(curValue);
      if (
        dep !== undefined &&
        typeof oldValue === 'string' &&
        oldValue !== curValue &&
        !held.has(oldValue)
      ) {
        out.set(dep, [...(out.get(dep) ?? []), oldValue]);
      }
      return;
    }
    if (Array.isArray(curValue) && Array.isArray(oldValue)) {
      curValue.forEach((v, k) => walk(oldValue[k], v));
      return;
    }
    if (
      curValue !== null &&
      typeof curValue === 'object' &&
      oldValue !== null &&
      typeof oldValue === 'object'
    ) {
      for (const [k, v] of Object.entries(curValue))
        walk((oldValue as Record<string, unknown>)[k], v);
    }
  };
  walk(oldProps, current.properties);
  return out;
}
