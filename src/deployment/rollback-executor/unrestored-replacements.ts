/**
 * A revert writing an old configuration that names a replaced resource's old copy waits for that
 * replacement's reversal: while its record stays on the new copy, the old copy is not back (#9401).
 */
import { CdkdError } from '../../utils/error-handler.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { safeMsg } from '../../utils/display-safe.js';
import { markNonRetryable } from '../retryable-errors.js';
import type { ResourceState } from '../../types/state.js';
import { isReplacementOp } from './plan/classify.js';
import { orphanRemedy, rerunRollbackPhrase, shownLogicalId } from './messages.js';
import type {
  CompletedOperation,
  FailedOperation,
  FailedOpActionKind,
  RollbackExecutorContext,
} from './types.js';

/** `failed`: a re-run retries the reversal. `left`: this rollback keeps the new copy. */
export type UnrestoredKind = 'failed' | 'left';
export type UnrestoredReplacements = ReadonlyMap<string, UnrestoredKind>;

export const ROLLBACK_DEPENDENCY_UNRESTORED = 'ROLLBACK_DEPENDENCY_UNRESTORED';
export const ROLLBACK_DEPENDENCY_LEFT = 'ROLLBACK_DEPENDENCY_LEFT';

/** The old copy is another resource than the new one, so an old configuration names a third id. */
export function replacedUnderAnotherCopy(op: CompletedOperation): boolean {
  const previous = op.previousState;
  return (
    isReplacementOp(op) &&
    previous !== undefined &&
    (previous.physicalId !== op.physicalId ||
      (previous.resourceType ?? op.resourceType) !== op.resourceType)
  );
}

/** No copy the reversal restored: the record is gone or still on the deploy's copy. */
export function recordStillOnNewCopy(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>
): boolean {
  const record = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  return (
    record === undefined ||
    (record.physicalId === op.physicalId &&
      (record.resourceType ?? op.resourceType) === op.resourceType)
  );
}

/**
 * After a reversal that failed or was skipped. A same-id copy is under the old id whatever ran, so
 * only a failure, which may have deleted it, counts.
 */
export function unrestoredAfter(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  failed: boolean
): UnrestoredKind | undefined {
  if (!isReplacementOp(op)) return undefined;
  if (!replacedUnderAnotherCopy(op)) return failed ? 'failed' : undefined;
  if (!recordStillOnNewCopy(op, stateResources)) return undefined;
  return failed ? 'failed' : 'left';
}

export interface HeldBehind {
  readonly failed: readonly string[];
  readonly left: readonly string[];
}

/** The unrestored replacements `previous`, the record a revert writes, depends on. */
export function heldBehind(
  previous: ResourceState | undefined,
  logicalId: string,
  unrestored: UnrestoredReplacements | undefined
): HeldBehind | undefined {
  if (unrestored === undefined || unrestored.size === 0) return undefined;
  const deps = Array.isArray(previous?.dependencies) ? previous.dependencies : [];
  const failed = new Set<string>();
  const left = new Set<string>();
  for (const id of deps) {
    if (typeof id !== 'string' || id === logicalId) continue;
    const kind = unrestored.get(id);
    if (kind === 'failed') failed.add(id);
    else if (kind === 'left') left.add(id);
  }
  if (failed.size === 0 && left.size === 0) return undefined;
  return { failed: [...failed].sort(), left: [...left].sort() };
}

function named(ids: readonly string[]): string {
  return ids.map(shownLogicalId).join(', ');
}

function cause(logicalId: string, held: HeldBehind): string {
  const all = [...held.failed, ...held.left].sort();
  const why = [
    ...(held.failed.length > 0
      ? [safeMsg`the reversal of ${named(held.failed)} failed above`]
      : []),
    ...(held.left.length > 0 ? [safeMsg`this rollback does not restore ${named(held.left)}`] : []),
  ].join(' and ');
  const back = all.length === 1 ? 'that copy is' : 'those copies are';
  return (
    safeMsg`its configuration before the deploy names the copy of ${named(all)} from before it, ` +
    safeMsg`and ${why}, so ${back} not back. cdkd sent nothing for ${shownLogicalId(logicalId)}`
  );
}

/** A failure: the journal keeps the op, and a re-run reverts it once its dependency is restored. */
export function unrestoredDependencyRefusal(
  logicalId: string,
  held: HeldBehind,
  ctx: Pick<RollbackExecutorContext, 'nestedChildRevert' | 'nestedChildStack' | 'region'>
): CdkdError {
  const rerun = rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'));
  const tail =
    ctx.nestedChildRevert === true
      ? orphanRemedy(logicalId, ctx).clause
      : held.failed.length > 0
        ? safeMsg` Re-run ${rerun} once that failure is fixed, or pass --orphan for ` +
          safeMsg`${named([...new Set([...held.failed, logicalId])].sort())} too to keep ` +
          `them as the deploy made them.`
        : safeMsg` Pass --orphan for ${shownLogicalId(logicalId)} on ${rerun} to keep it as the ` +
          `deploy made it.`;
  return markNonRetryable(
    new CdkdError(
      safeMsg`Not reverting ${shownLogicalId(logicalId)}: ${cause(logicalId, held)}; state and ` +
        `the rollback journal keep it as the deploy made it.${tail}`,
      ROLLBACK_DEPENDENCY_UNRESTORED
    )
  );
}

/** Settled for good: every dependency named stays as the deploy made it. */
export function leftDependencyHold(
  logicalId: string,
  held: HeldBehind,
  stackName: string
): CdkdError {
  return markNonRetryable(
    new CdkdError(
      safeMsg`  Rollback: leaving ${shownLogicalId(logicalId)} as the deploy made it: ` +
        `${cause(logicalId, held)}. ` +
        safeMsg`Run ${proseQuoted(cdkdRemedy('cdkd deploy', stackName))} to re-converge it.`,
      ROLLBACK_DEPENDENCY_LEFT
    )
  );
}

/** The failed-op arms writing an old configuration: an in-place revert and a re-create. */
export function refuseHeldBehindFailedOp(
  op: FailedOperation,
  action: FailedOpActionKind,
  unrestored: UnrestoredReplacements | undefined,
  ctx: Pick<RollbackExecutorContext, 'nestedChildRevert' | 'nestedChildStack' | 'region'>
): void {
  if (action !== 'revert-failed-update' && action !== 'recreate-failed-replaced-deleted') return;
  const held = heldBehind(op.previousState, op.logicalId, unrestored);
  if (held !== undefined) throw unrestoredDependencyRefusal(op.logicalId, held, ctx);
}

export function isLeftDependencyHold(error: unknown): error is CdkdError {
  return error instanceof CdkdError && error.code === ROLLBACK_DEPENDENCY_LEFT;
}

export function isUnrestoredDependencyRefusal(error: unknown): error is CdkdError {
  return error instanceof CdkdError && error.code === ROLLBACK_DEPENDENCY_UNRESTORED;
}
