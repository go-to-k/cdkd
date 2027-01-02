import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import { listedReadersOfDeletedCopies } from './listed-copy-readers.js';
import { recordedSecrecyOf } from '../secret-redaction/recorded-secrecy.js';
import { namesMovableToken } from './revision-readers.js';
import { linkSkipped } from './recreated-copy-vouch.js';
import { recordRollbackSkip, safe, shownLogicalId } from './messages.js';
import { classifyRollbackOp, deepEqual, isReplacementOp } from './plan.js';
import {
  isAmbiguousOutcomeError,
  isMarkedRefusedForGood,
  isThrottlingError,
  isTransientServerError,
} from '../retryable-errors.js';
import { isAmbiguousSocketError } from '../retryable-errors/transient.js';
import { RETRYABLE_ERROR_MESSAGE_PATTERNS } from '../retryable-errors/patterns.js';
import { DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS } from '../retryable-errors/dependent-release.js';
import type {
  CompletedOperation,
  FailedOperation,
  FailedOpReplayResult,
  RollbackExecutorContext,
  RollbackReplayResult,
} from './types.js';

/** In-place arms whose landed step a re-run's stamp may need (#9807, #9445). */
export const IN_PLACE_ACTIONS: ReadonlySet<string> = new Set(['revert', 'restore-policies']);

export const REVERSAL_ACTIONS: ReadonlySet<string> = new Set([
  'reverse-replacement',
  'reverse-replacement-readopt',
]);

/**
 * A mismatch skip with no failure settles the op's readers (a later attempt owns its record),
 * unless a re-create link left it for the user (#9741).
 */
export function settlesMismatchSkip(
  action: string,
  failed: boolean,
  ctx: RollbackExecutorContext,
  op: CompletedOperation
): boolean {
  if (action !== 'skip-mismatch' || failed || linkSkipped(ctx, op.logicalId)) return false;
  ctx.logger.debug(
    safeMsg`  Rollback: ${safe(op.logicalId)}'s readers are swept: a later attempt owns its record`
  );
  return true;
}

export interface LateFailedOpsRun {
  interrupted: boolean;
  movedUpstreams: readonly string[];
  /** The logical ids whose revert landed. */
  reverted: readonly string[];
}

export function revertedIds(
  ops: readonly FailedOperation[],
  { remainingFailedOps, skippedOps = [] }: FailedOpReplayResult
): string[] {
  return ops
    .filter((op) => !remainingFailedOps.includes(op) && !skippedOps.includes(op))
    .map((op) => op.logicalId);
}

export function stringDependencies(deps: unknown): string[] {
  return Array.isArray(deps) ? deps.filter((d): d is string => typeof d === 'string') : [];
}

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
 * Only after the revert was sent and refused non-retryably; a skip, not a failure, since every
 * re-run would repeat it.
 */
export function settleLostCopyRevert(
  op: CompletedOperation,
  action: string,
  error: unknown,
  replayed: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  scope: { ctx: RollbackExecutorContext; stackName: string; result: RollbackReplayResult },
  operations: readonly CompletedOperation[] = []
): boolean {
  if (action !== 'revert') return false;
  const current = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  const lost = lostCopyProducers(replayed.previousState, current, stateResources);
  if (!refusedForGood(error, [...lost.values()].flat())) return false;
  // An id this segment's replacement deleted, with its new copy put back, is restorable: leave the
  // refusal a failure.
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
 * A bare "invalid" can be IAM propagation or a throttle, so it counts only when the text names a
 * lost id.
 */
export function refusedForGood(error: unknown, lostIds: readonly string[] = []): boolean {
  const links = unretryableChain(error);
  if (links === undefined) return false;
  if (links.some((l) => ccCodeOf(l) === 'NotFound' || NOT_FOUND_NAME.test(nameOf(l)))) return true;
  const text = links.map(messageOf).join('\n');
  return refusedAsInvalid(links) && lostIds.some((id) => namesMovableToken(text, id));
}

export function refusedAsInvalidRequest(error: unknown): boolean {
  if (isMarkedRefusedForGood(error)) return true;
  const links = unretryableChain(error);
  return links !== undefined && refusedAsInvalid(links);
}

function refusedAsInvalid(links: readonly object[]): boolean {
  return links.some((l) => ccCodeOf(l) === 'InvalidRequest' || INVALID_NAME.test(nameOf(l)));
}

function unretryableChain(error: unknown): readonly object[] | undefined {
  const links: object[] = [];
  for (let link: unknown = error; link !== null && typeof link === 'object' && links.length < 8;) {
    if (links.includes(link)) break;
    links.push(link);
    link = (link as { cause?: unknown }).cause;
  }
  if (links.length === 0) return undefined;
  for (const link of links) {
    // Auth errors match by name/code only: messages name properties like AccessTokenValidity.
    if (AUTH_ERROR.test(nameOf(link)) || AUTH_ERROR.test(ccCodeOf(link))) return undefined;
    const message = messageOf(link);
    if (
      isThrottlingError(link) ||
      isTransientServerError(link) ||
      isAmbiguousOutcomeError(link) ||
      isAmbiguousSocketError(link) ||
      STILL_RETRYABLE_TEXT.some((p) => message.includes(p)) ||
      // These are the retry classifier's own regex patterns: share them so the two never disagree
      // on what is retryable.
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
const STILL_RETRYABLE_TEXT: readonly string[] = RETRYABLE_ERROR_MESSAGE_PATTERNS.filter(
  (p) => p !== 'does not exist'
);
const NOT_FOUND_NAME =
  /^(ResourceNotFound|NoSuch|NotFound)|NotFound(Exception)?$|DoesNotExist(Exception)?$|NonExistent/;
const INVALID_NAME = /^(InvalidParameter|InvalidRequest|ValidationException)/;
const AUTH_ERROR =
  /Token|UnrecognizedClient|AccessDenied|SignatureDoesNotMatch|AuthFailure|Credentials|NotAuthorized|Unauthorized/i;

/** Skip keys either record holds masked or as {{resolve:}}: a marker is not a lost id. */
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

export function warnListedReaders(
  operations: readonly CompletedOperation[],
  newCopies: ReadonlyMap<string, ResourceState>,
  listed: readonly SupersededResourceRecord[],
  scope: {
    stateResources: Record<string, ResourceState>;
    ctx: Pick<RollbackExecutorContext, 'logger'>;
    stackName: string;
    result: RollbackReplayResult;
  }
): void {
  const pairs = listedReadersOfDeletedCopies(operations, newCopies, listed, scope.stateResources);
  for (const [reader, target] of pairs) {
    scope.ctx.logger.warn(
      safeMsg`Rollback: a copy of ${shownLogicalId(reader)} stays recorded as superseded, and it uses the new ${shownLogicalId(target)}, which state no longer tracks: this rollback deleted it or left it to you. ` +
        safeMsg`The next ${proseQuoted(cdkdRemedy('cdkd deploy', scope.stackName), '`')} deletes that copy, and the delete may fail without the new ${shownLogicalId(target)}.`
    );
    scope.result.warnings++;
  }
}
