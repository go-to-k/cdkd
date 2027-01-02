/**
 * A revert writing an old configuration that names a replaced resource's old copy waits for that
 * replacement's reversal: while its record stays on the new copy, the old copy is not back (#9401).
 */
import { samePhysicalId } from '../replacement-name-holder/name-keys.js';
import { CdkdError } from '../../utils/error-handler.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { safeMsg } from '../../utils/display-safe.js';
import { markNonRetryable } from '../retryable-errors.js';
import type { ResourceState } from '../../types/state.js';
import { classifyRollbackOp, isReplacementOp } from './plan/classify.js';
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
export const LEFT_DEPENDENCY_SKIP_CAUSE =
  'Its previous configuration depends on a replacement this rollback does not restore, so it is left as the deploy left it.';

type Records = Record<string, ResourceState>;

function sameCopy(a: ResourceState | undefined, b: ResourceState | undefined): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    a.physicalId === b.physicalId &&
    a.resourceType === b.resourceType
  );
}

/**
 * After a reversal that failed or was skipped: unrestored unless its own step put a copy back, which
 * moves the record. A same-id copy keeps the id but not its attributes (an IAM role's ARN with its
 * path), and a record already on a third id is another segment's, so the id alone proves nothing.
 */
export function unrestoredAfter(
  op: CompletedOperation,
  before: ResourceState | undefined,
  after: ResourceState | undefined,
  failed: boolean
): UnrestoredKind | undefined {
  if (!isReplacementOp(op)) return undefined;
  if (after !== undefined && !sameCopy(before, after)) return undefined;
  return failed ? 'failed' : 'left';
}

/**
 * `--orphan`ed replacements, never reversed, known before the first pass: unrestored unless the
 * record is already back on an old copy under its own id (a re-run after the reversal ran).
 */
export function orphanedReplacements(
  operations: readonly CompletedOperation[],
  stateResources: Records,
  orphanLogicalIds: ReadonlySet<string>
): Map<string, UnrestoredKind> {
  // The replay's own test for a reversal an earlier run finished, same-id copies included, on the
  // old id itself: a third id with equal properties is another copy, whose move is not rebuilt.
  const backOnOld = (op: CompletedOperation): boolean =>
    op.previousState !== undefined &&
    samePhysicalId(
      op.resourceType,
      stateResources[op.logicalId]?.physicalId,
      op.previousState.physicalId
    ) &&
    classifyRollbackOp(op, stateResources, new Set()) === 'skip-already-done';
  return new Map(
    operations
      .filter((op) => orphanLogicalIds.has(op.logicalId) && isReplacementOp(op) && !backOnOld(op))
      .map((op) => [op.logicalId, 'left'] as const)
  );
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

type MessageCtx = Pick<
  RollbackExecutorContext,
  'nestedChildRevert' | 'nestedChildStack' | 'region'
>;

/** A failure: the journal keeps the op, and a re-run reverts it once its dependency is restored. */
export function unrestoredDependencyRefusal(
  logicalId: string,
  held: HeldBehind,
  ctx: MessageCtx
): CdkdError {
  const rerun = rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'));
  const tail =
    ctx.nestedChildRevert === true
      ? orphanRemedy(logicalId, ctx).clause
      : safeMsg` Re-run ${rerun} once that failure is fixed, or pass --orphan for ` +
        safeMsg`${named(held.failed)} to keep ${held.failed.length === 1 ? 'it' : 'them'} as the deploy made ` +
        safeMsg`${held.failed.length === 1 ? 'it' : 'them'}, which leaves ${shownLogicalId(logicalId)} as it is too.`;
  return markNonRetryable(
    new CdkdError(
      safeMsg`Not reverting ${shownLogicalId(logicalId)}: ${cause(logicalId, held)}; the rollback ` +
        `journal keeps it.${tail}`,
      ROLLBACK_DEPENDENCY_UNRESTORED
    )
  );
}

/** Settled for good: every dependency named stays as the deploy made it. */
export function leftDependencyHold(
  logicalId: string,
  held: HeldBehind,
  stackName: string,
  ctx: Pick<RollbackExecutorContext, 'nestedChildRevert' | 'nestedChildStack'>
): CdkdError {
  const deploy =
    ctx.nestedChildRevert === true || ctx.nestedChildStack !== undefined
      ? safeMsg`Re-deploy the top-level stack with ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} to re-converge it.`
      : safeMsg`Run ${proseQuoted(cdkdRemedy('cdkd deploy', stackName))} to re-converge it.`;
  return markNonRetryable(
    new CdkdError(
      safeMsg`  Rollback: leaving ${shownLogicalId(logicalId)} as the deploy left it: ` +
        `${cause(logicalId, held)}. ${deploy}`,
      ROLLBACK_DEPENDENCY_LEFT
    )
  );
}

/** The failed-op arms writing an old configuration: an in-place revert and a re-create. */
export function refuseHeldBehindFailedOp(
  op: FailedOperation,
  action: FailedOpActionKind,
  unrestored: UnrestoredReplacements | undefined,
  stackName: string,
  ctx: MessageCtx
): void {
  if (action !== 'revert-failed-update' && action !== 'recreate-failed-replaced-deleted') return;
  const held = heldBehind(op.previousState, op.logicalId, unrestored);
  if (held === undefined) return;
  throw held.failed.length > 0
    ? unrestoredDependencyRefusal(op.logicalId, held, ctx)
    : leftDependencyHold(op.logicalId, held, stackName, ctx);
}

export function isLeftDependencyHold(error: unknown): error is CdkdError {
  return error instanceof CdkdError && error.code === ROLLBACK_DEPENDENCY_LEFT;
}

export function isUnrestoredDependencyRefusal(error: unknown): error is CdkdError {
  return error instanceof CdkdError && error.code === ROLLBACK_DEPENDENCY_UNRESTORED;
}
