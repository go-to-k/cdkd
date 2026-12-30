import { recordAfterMovedFailure } from '../../provisioning/cloud-control/moved-identifier.js';
import { heldByAnother, rewrittenFrom, type ReplayMoves } from './plan/classify.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { linkFroms } from './recreated-copy-vouch.js';
import { ownRecord } from './replay-failed-checks.js';
import { safeMsg } from '../../utils/display-safe.js';
import { withCrossRunGate, type CrossRunGate } from './cross-run-gate.js';
import { readCopyIdentity } from './recreated-copy-read.js';
import { type RolledBackCreate } from '../../state/name-generation.js';
import { type NewCopyReaders, type ReplayDeferral } from './replay-scope.js';
import { type MovedIdCleanupQueue } from './replay-moved-id-cleanup.js';
import type { ResourceState, StackOrphanRecord } from '../../types/state.js';
import { carryLogOnlyValues, type RecordedSecretValues } from '../secret-redaction.js';
import { RollbackInlinePolicyWriters } from '../inline-policy-claims.js';
import {
  type CompletedOperation,
  type RollbackExecutorContext,
  type RollbackReplayResult,
} from './types.js';
import { ReplayResolvers } from './replay-secrets.js';
import {
  classifyRollbackOp,
  resolveReplacementOldType,
  withPreviousPolicies,
  unroutableReplacementError,
  staleUpdateError,
} from './plan.js';
import { createOpMasker, addRecordNames } from './names.js';
import { safe, maskedRollbackEventError, recordRollbackSkip } from './messages.js';
import { rollbackFailedLine } from './failed-line.js';
import type { ReplayOpScope } from './replay-scope.js';
import { replayDelete, replayOrphanFlag, replayOrphanRetain } from './replay-orphan-delete.js';
import { replayReadopt, replayRevert } from './replay-revert.js';
import { replayReverseReplacement } from './replay-reverse-replacement.js';
import { refusedAsInvalidRequest } from './replay-completed-settle.js';
import { noteRevertFailure, noteUnrestorableCredential } from './invalid-refusals.js';
import { warnReaderOfDeletedCopy } from './delete-first-readers.js';
import {
  isUnrestorableCredentialRefusal,
  unrestorableCredentialProducers,
  unrestorableCredentialRefusal,
} from './unrestorable-credential.js';

/** Their sends report themselves (`beforeRevert`, `noteSending`), or they send nothing. */
const REPORTS_ITS_SENDS: ReadonlySet<string> = new Set([
  'revert',
  'reverse-replacement',
  'reverse-replacement-readopt',
  'restore-policies',
  'orphan-flag',
  'skip-already-done',
  'skip-mismatch',
  'skip-absent',
  'refuse-stale-update',
  'refuse-replacement-routing',
]);

const LINK_SKIPS = new WeakMap<object, Set<string>>();

function noteLinkSkip(ctx: RollbackExecutorContext, logicalId: string): void {
  const ids = LINK_SKIPS.get(ctx) ?? new Set<string>();
  ids.add(logicalId);
  LINK_SKIPS.set(ctx, ids);
}

/**
 * Ops left because a re-create link did not vouch for their record's copy: no later attempt owns
 * it, so nothing re-points it and the journal keeps the op for the user to settle.
 */
export function linkSkipped(ctx: RollbackExecutorContext, logicalId: string): boolean {
  return LINK_SKIPS.get(ctx)?.has(logicalId) === true;
}

/** Whether the segment just replayed left such an op; clears the note for the next segment. */
export function takeLinkSkips(ctx: object): boolean {
  const any = (LINK_SKIPS.get(ctx)?.size ?? 0) > 0;
  LINK_SKIPS.delete(ctx);
  return any;
}

/** One op, inside the gate its act needs when only an earlier run's re-create link allows it. */
export async function replaySingle(...args: Parameters<typeof replaySingleOp>): Promise<void> {
  const [op, stateResources, , ctx, , , , , , , , , , , , , movedView] = args;
  return await withCrossRunGate(crossRunGateOf(op, stateResources, ctx, movedView), () =>
    replaySingleOp(...args)
  );
}

function crossRunGateOf(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  ctx: RollbackExecutorContext,
  moves: ReplayMoves | undefined
): CrossRunGate | undefined {
  const record = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  if (record === undefined || moves?.crossRunIdentities === undefined) return undefined;
  const froms = [...linkFroms(op), rewrittenFrom(op)].filter(
    (from): from is string => from !== undefined && from !== record.physicalId
  );
  // This run's own create, or a minted id, allows it with no check.
  if (
    froms.some(
      (from) =>
        moves.recreatedFrom?.(op.logicalId, from, record) === true &&
        moves.crossRunIdentities!(op.logicalId, from, record) === undefined
    )
  ) {
    return undefined;
  }
  const expected = [
    ...froms.flatMap((from) => moves.crossRunIdentities!(op.logicalId, from, record) ?? []),
    // The op acts on its own id, which an earlier run of this rollback re-created.
    ...(linkFroms(op).includes(record.physicalId)
      ? (moves.selfLinkIdentities?.(op.logicalId, record) ?? [])
      : []),
  ];
  if (expected.length === 0) return undefined;
  const physicalId = record.physicalId;
  const read = { resourceType: record.resourceType, physicalId };
  return {
    logicalId: op.logicalId,
    physicalId,
    expected,
    read: () => readCopyIdentity(ctx, read, op.logicalId),
  };
}

async function replaySingleOp(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  stackName: string,
  ctx: RollbackExecutorContext,
  /** Shared across the replay: the resolved-value cache lives on the instance. */
  resolver: ReplayResolvers,
  orphanLogicalIds: Set<string>,
  result: RollbackReplayResult,
  onOrphan: ((record: StackOrphanRecord) => void) | undefined,
  inlinePolicyWriters: RollbackInlinePolicyWriters,
  afterOp: ((logicalId: string) => Promise<void> | void) | undefined,
  isInterrupted: (() => boolean) | undefined,
  createdInSegment: ReadonlySet<string>,
  onRolledBackCreate: ((create: RolledBackCreate) => void) | undefined,
  deferral: ReplayDeferral | undefined,
  movedIdCleanups: MovedIdCleanupQueue,
  readersOnNewCopy?: (peek?: boolean) => NewCopyReaders,
  movedView?: ReplayMoves,
  onFailure?: (error: unknown) => boolean,
  discardedProducers?: ReadonlySet<string>,
  /** A refusal to throw before an arm writes the op's old configuration or takes its old copy. */
  heldBehind?: () => Error | undefined
): Promise<void> {
  const action = classifyRollbackOp(op, stateResources, orphanLogicalIds, movedView);
  const { logger } = ctx;
  const secrets: RecordedSecretValues = new Map();
  const deployBag = ctx.logOnlyNeedlesFor?.(op.logicalId);
  if (deployBag) carryLogOnlyValues(deployBag, secrets);
  const opMasker = createOpMasker(logger, secrets, deployBag);
  const mask = opMasker.mask;
  const scope: ReplayOpScope = {
    op,
    stateResources,
    stackName,
    ctx,
    resolver,
    orphanLogicalIds,
    result,
    onOrphan,
    onRolledBackCreate,
    inlinePolicyWriters,
    afterOp,
    isInterrupted,
    action,
    logger,
    secrets,
    opMasker,
    mask,
    createdInSegment,
    createRollbackRoute: undefined,
    deferral,
    movedIdCleanups,
    readersOnNewCopy,
    moves: movedView,
  };

  const recordBefore = ownRecord(stateResources, op.logicalId);
  let refusedAsInvalid = false;
  let heldUnsent = false;
  try {
    // Inside the try: these records are journal/state data, and the shared catch counts a bad one.
    addRecordNames(opMasker, op, stateResources[op.logicalId]);
    // Runs ahead of the already-reverted skip too: `***` matching `***` proves nothing.
    if (
      discardedProducers !== undefined &&
      (action === 'revert' || action === 'skip-already-done' || action === 'restore-policies')
    ) {
      const producers = unrestorableCredentialProducers(op, stateResources, discardedProducers);
      if (producers.length > 0) throw unrestorableCredentialRefusal(op.logicalId, producers, ctx);
    }
    if (
      action === 'revert' ||
      action === 'reverse-replacement' ||
      action === 'reverse-replacement-readopt'
    ) {
      const held = heldBehind?.();
      heldUnsent = held !== undefined;
      if (held !== undefined) throw held;
    }
    if (!REPORTS_ITS_SENDS.has(action)) ctx.noteSending?.(op.logicalId);
    switch (action) {
      case 'unrecoverable-delete': {
        logger.warn(
          `  Rollback: Cannot restore deleted resource ${safe(op.logicalId)} (${safe(op.resourceType)}) — resource has already been deleted`
        );
        recordRollbackSkip(
          scope,
          op,
          'The failed deploy deleted this resource, and a rollback cannot re-create a deleted resource.'
        );
        return;
      }

      case 'skip-already-done': {
        logger.debug(`  Rollback: ${safe(op.logicalId)} already reverted, skipping`);
        return;
      }

      case 'skip-mismatch': {
        const current = Object.hasOwn(stateResources, op.logicalId)
          ? stateResources[op.logicalId]
          : undefined;
        if (
          current !== undefined &&
          movedView?.heldCopy?.(op.logicalId, current.physicalId) === true
        ) {
          logger.warn(
            safeMsg`  Rollback: Skipping ${safe(op.logicalId)} — its record holds the copy a newer deploy ` +
              `made, which this rollback left as that deploy made it; manual attention may be required`
          );
          recordRollbackSkip(
            scope,
            op,
            'Its record holds the copy a newer deploy made, which this rollback left as that deploy made it, so the rollback left it as it is; manual attention may be required.'
          );
          return;
        }
        const why =
          current === undefined
            ? undefined
            : recreatedSkipCause(movedView, op, current, stateResources);
        if (current !== undefined && why !== undefined) {
          noteLinkSkip(ctx, op.logicalId);
          const next = safeMsg`Check it with ${proseQuoted(cdkdRemedy('cdkd state show'))}, then delete it by hand if it is that copy, or run ${proseQuoted(cdkdRemedy('cdkd deploy'))} to converge.`;
          logger.warn(
            safeMsg`  Rollback: Skipping ${safe(op.logicalId)} — its record holds ${mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}, which a run of this rollback re-created from this resource, but ${why}, so the rollback left it as it is. ${next}`
          );
          recordRollbackSkip(
            scope,
            op,
            safeMsg`Its record holds a copy a run of this rollback re-created from this resource, but ${why}, so the rollback left it as it is. ${next}`
          );
          return;
        }
        logger.warn(
          `  Rollback: Skipping ${safe(op.logicalId)} — its physical id changed since the failed deploy ` +
            `(replaced by a later attempt); manual attention may be required`
        );
        recordRollbackSkip(
          scope,
          op,
          'Its physical id changed since the failed deploy (replaced by a later attempt), so the rollback left it as it is; manual attention may be required.'
        );
        return;
      }

      case 'skip-absent': {
        logger.warn(
          `  Rollback: Cannot restore ${safe(op.logicalId)} — resource no longer in state, skipping`
        );
        recordRollbackSkip(
          scope,
          op,
          'The resource is no longer in state, so the rollback had nothing to restore.'
        );
        return;
      }

      case 'refuse-stale-update':
        // Throw, not skip: the segment and every older one stay journaled (#9435).
        throw staleUpdateError(op, stateResources[op.logicalId]?.physicalId, mask, ctx);

      case 'refuse-replacement-routing': {
        // Throw, not warn-and-skip: a skip pops the segment and discards the only record of this
        // op.
        const routing = resolveReplacementOldType(op);
        throw unroutableReplacementError(
          op,
          routing.ok ? 'its old type could not be routed' : routing.reason,
          ctx
        );
      }

      case 'orphan-flag':
        return await replayOrphanFlag(scope);

      case 'orphan-retain': {
        const retainedId = stateResources[op.logicalId]?.physicalId;
        await replayOrphanRetain(scope);
        if (typeof retainedId === 'string') movedView?.noteKnown?.(retainedId);
        return;
      }

      case 'delete':
      case 'delete-with-final-snapshot':
        return await replayDelete(scope);

      case 'reverse-replacement-readopt':
        return await replayReadopt(scope);

      case 'reverse-replacement':
        return await replayReverseReplacement(scope);

      case 'revert':
        return await replayRevert(scope);

      case 'restore-policies': {
        stateResources[op.logicalId] = withPreviousPolicies(
          stateResources[op.logicalId]!,
          op.previousState!
        );
        logger.info(
          safeMsg`  Rollback: ${safe(op.logicalId)} (${safe(op.resourceType)}) DeletionPolicy / UpdateReplacePolicy restored in state (no AWS call)`
        );
        await afterOp?.(op.logicalId);
        ctx.recordEvent?.({
          eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
          stackName,
          operation: 'UPDATE',
          logicalId: op.logicalId,
          resourceType: op.resourceType,
          ...(op.provisionedBy && { provisionedBy: op.provisionedBy }),
        });
        return;
      }
    }
  } catch (rollbackError) {
    if (op.changeType === 'UPDATE' && stateResources[op.logicalId] !== undefined) {
      stateResources[op.logicalId] = recordAfterMovedFailure(
        stateResources[op.logicalId]!,
        rollbackError,
        op.logicalId,
        op.previousState?.properties
      );
    }
    if (onFailure?.(rollbackError) === true) return;
    refusedAsInvalid = refusedAsInvalidRequest(rollbackError);
    if (isUnrestorableCredentialRefusal(rollbackError)) {
      noteUnrestorableCredential(stackName, ctx.region, op.logicalId);
    }
    logger.warn(rollbackFailedLine('', op, rollbackError, mask, ctx));
    warnReaderOfDeletedCopy(op.logicalId, stateResources, logger, ctx, stackName);
    logger.warn('  Continuing with remaining rollback operations...');
    result.failures++;
    const failedRoute = scope.createRollbackRoute ?? op.provisionedBy;
    ctx.recordEvent?.({
      eventType: 'ROLLBACK_RESOURCE_FAILED',
      stackName,
      operation: op.changeType,
      logicalId: op.logicalId,
      resourceType: op.resourceType,
      ...(failedRoute && { provisionedBy: failedRoute }),
      error: maskedRollbackEventError(rollbackError, mask),
    });
  } finally {
    // A held revert sent nothing: the ledger keeps whatever it last recorded.
    if (action === 'revert' && !heldUnsent)
      noteRevertFailure(stackName, ctx.region, op.logicalId, refusedAsInvalid);
    inlinePolicyWriters.noteOutcome(
      op,
      action === 'skip-already-done' || ownRecord(stateResources, op.logicalId) !== recordBefore
    );
  }
}

/** Why a skip leaves a copy a re-create link names; undefined: the generic line. */
function recreatedSkipCause(
  moves: ReplayMoves | undefined,
  op: CompletedOperation,
  current: ResourceState,
  stateResources: Record<string, ResourceState>
): string | undefined {
  const froms = linkFroms(op).filter((from) => from !== current.physicalId);
  if (!froms.some((from) => moves?.linkNames?.(op.logicalId, from, current.physicalId) === true)) {
    return undefined;
  }
  if (froms.some((from) => moves?.recreatedFrom?.(op.logicalId, from, current) === true)) {
    return heldByAnother(stateResources, op.logicalId, current)
      ? 'another resource of the stack records the same id'
      : undefined;
  }
  return moves?.liveReadMade?.(op.logicalId, current.physicalId) === true
    ? 'AWS did not confirm the id still names that copy (ids are reused)'
    : 'cdkd cannot confirm across runs that the id still names that copy (ids are reused)';
}
