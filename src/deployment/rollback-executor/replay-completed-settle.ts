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
import { recordedSecrecyOf } from '../secret-redaction/recorded-secrecy.js';
import { namesMovableToken } from './revision-readers.js';
import { recordRollbackSkip, safe, shownLogicalId } from './messages.js';
import { classifyRollbackOp, deepEqual, isReplacementOp } from './plan.js';
import {
  isAmbiguousOutcomeError,
  isThrottlingError,
  isTransientServerError,
} from '../retryable-errors.js';
import { isAmbiguousSocketError } from '../retryable-errors/transient.js';
import { RETRYABLE_ERROR_MESSAGE_PATTERNS } from '../retryable-errors/patterns.js';
import { DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS } from '../retryable-errors/dependent-release.js';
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
  if (action !== 'revert') return false;
  const current = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  const lost = lostCopyProducers(replayed.previousState, current, stateResources);
  if (!refusedForGood(error, [...lost.values()].flat())) return false;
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
 * A refusal no wait or re-run changes: AWS names a missing referent (a
 * not-found error NAME), or rejects the request as invalid (InvalidParameter*,
 * ValidationException, Cloud Control InvalidRequest) in text that names one of
 * `lostIds`. A bare "invalid" is also how AWS reports an IAM role or principal
 * not propagated yet, or a throttle. Never an auth or credential error (an
 * expired token reads "invalid" too), and never one cdkd retries.
 */
export function refusedForGood(error: unknown, lostIds: readonly string[] = []): boolean {
  const links = unretryableChain(error);
  if (links === undefined) return false;
  if (links.some((l) => ccCodeOf(l) === 'NotFound' || NOT_FOUND_NAME.test(nameOf(l)))) return true;
  const text = links.map(messageOf).join('\n');
  return refusedAsInvalid(links) && lostIds.some((id) => namesMovableToken(text, id));
}

/**
 * go-to-k/cdkd#8470: AWS rejected the request itself as invalid (Cloud Control
 * `InvalidRequest`, InvalidParameter*, ValidationException), and nothing in
 * the error is one cdkd retries or an auth failure. Weaker than
 * {@link refusedForGood}: a bare "invalid" can still clear (an IAM principal
 * propagating late), so this only changes what a message advises, never what
 * the rollback does.
 */
export function refusedAsInvalidRequest(error: unknown): boolean {
  const links = unretryableChain(error);
  return links !== undefined && refusedAsInvalid(links);
}

function refusedAsInvalid(links: readonly object[]): boolean {
  return links.some((l) => ccCodeOf(l) === 'InvalidRequest' || INVALID_NAME.test(nameOf(l)));
}

/**
 * The error's `cause` chain, or `undefined` when a link is an auth error or
 * one the retry classifier still treats as a reason AWS might accept it.
 */
function unretryableChain(error: unknown): readonly object[] | undefined {
  // The whole `cause` chain: an SDK provider wraps AWS's error in a
  // ProvisioningError, and Cloud Control reports its code as `ccErrorCode`.
  const links: object[] = [];
  for (let link: unknown = error; link !== null && typeof link === 'object' && links.length < 8;) {
    if (links.includes(link)) break;
    links.push(link);
    link = (link as { cause?: unknown }).cause;
  }
  if (links.length === 0) return undefined;
  for (const link of links) {
    // Auth by the error's NAME / code only: a message names properties
    // (`AccessTokenValidity`) as freely as it names tokens.
    if (AUTH_ERROR.test(nameOf(link)) || AUTH_ERROR.test(ccCodeOf(link))) return undefined;
    // The replay's retries are spent: a throttle, a 5xx, a network or an
    // ambiguous outcome, or a message the retry classifier keeps for IAM
    // propagation and the like, is still a reason AWS might accept it. Not
    // 'does not exist': that is AWS's usual not-found text.
    const message = messageOf(link);
    if (
      isThrottlingError(link) ||
      isTransientServerError(link) ||
      isAmbiguousOutcomeError(link) ||
      isAmbiguousSocketError(link) ||
      STILL_RETRYABLE_TEXT.some((p) => message.includes(p)) ||
      // go-to-k/cdkd#7874: the retry classifier's regex half, so the two never disagree.
      DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS.some((p) => p.test(message))
    ) {
      return undefined;
    }
  }
  return links;
}

function textOf(link: object, ...keys: string[]): string {
  for (const key of keys) {
    const value = (link as Record<string, unknown>)[key];
    if (typeof value === 'string') return value;
  }
  return '';
}
const nameOf = (link: object): string => textOf(link, 'name', 'Code');
const messageOf = (link: object): string => textOf(link, 'message', 'Message');
function ccCodeOf(link: object): string {
  const code = (link as { ccErrorCode?: unknown }).ccErrorCode;
  return typeof code === 'string' ? code : '';
}
/** The retry classifier's texts, less AWS's usual not-found wording. */
const STILL_RETRYABLE_TEXT: readonly string[] = RETRYABLE_ERROR_MESSAGE_PATTERNS.filter(
  (p) => p !== 'does not exist'
);
/** A missing referent, by name (SQS's legacy `AWS.SimpleQueueService.NonExistentQueue` too). */
const NOT_FOUND_NAME =
  /^(ResourceNotFound|NoSuch|NotFound)|NotFound(Exception)?$|DoesNotExist(Exception)?$|NonExistent/;
/** An invalid request: for good only when its text names the lost copy. */
const INVALID_NAME = /^(InvalidParameter|InvalidRequest|ValidationException)/;
const AUTH_ERROR =
  /Token|UnrecognizedClient|AccessDenied|SignatureDoesNotMatch|AuthFailure|Credentials|NotAuthorized|Unauthorized/i;

/**
 * The dependencies whose live id the current record holds where the old
 * properties hold another id that no record holds: walked in parallel, by
 * key and by index. Never under a key either record holds redacted (a mask
 * or a `{{resolve:}}` reference, or one its provenance marks): a marker no
 * record holds as an id is not a lost copy.
 */
function lostCopyProducers(
  old: ResourceState | undefined,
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
  const oldProps = old?.properties;
  if (oldProps === null || typeof oldProps !== 'object' || Array.isArray(oldProps)) return out;
  for (const [key, value] of Object.entries(current.properties ?? {})) {
    const at = { field: 'properties', key } as const;
    if (recordedSecrecyOf(old, at) !== 'clear' || recordedSecrecyOf(current, at) !== 'clear') {
      continue;
    }
    walk((oldProps as Record<string, unknown>)[key], value);
  }
  return out;
}
