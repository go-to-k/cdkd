import { recordAfterMovedFailure } from '../../provisioning/cloud-control/moved-identifier.js';
import type { ReplayMoves } from './plan/classify.js';
import { ownRecord } from './replay-failed-checks.js';
import { safeMsg } from '../../utils/display-safe.js';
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
  retainedOldCopyOf,
  resolveReplacementOldType,
  withPreviousPolicies,
  unroutableReplacementError,
} from './plan.js';
import { createOpMasker, addRecordNames } from './names.js';
import {
  safe,
  maskedRollbackEventError,
  recordRollbackSkip,
  orphanRemedy,
  ownRemedyError,
  refusalLogicalId,
  refusalPhysicalId,
  refusalResourceType,
} from './messages.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../retryable-errors.js';
import { cdkdRemedy } from '../../utils/pasteable-command.js';
import { rollbackFailedLine } from './failed-line.js';
import type { ReplayOpScope } from './replay-scope.js';
import { replayDelete, replayOrphanFlag, replayOrphanRetain } from './replay-orphan-delete.js';
import { replayReadopt, replayRevert } from './replay-revert.js';
import { replayReverseReplacement } from './replay-reverse-replacement.js';
import { refusedAsInvalidRequest } from './replay-completed-settle.js';
import { noteRevertFailure, noteUnrestorableCredential } from './invalid-refusals.js';
import {
  isUnrestorableCredentialRefusal,
  unrestorableCredentialProducers,
  unrestorableCredentialRefusal,
} from './unrestorable-credential.js';

export async function replaySingle(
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
  afterOp?: (logicalId: string) => Promise<void> | void,
  isInterrupted?: () => boolean,
  createdInSegment: ReadonlySet<string> = new Set(),
  onRolledBackCreate?: (create: RolledBackCreate) => void,
  deferral?: ReplayDeferral,
  movedIdCleanups?: MovedIdCleanupQueue,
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
        // The journal is the only record of a retained old copy: a failure keeps the segment.
        if (retainedOldCopyOf(op) !== undefined)
          throw retainedCopyUnreachable(op, ctx, mask, false);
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
        if (retainedOldCopyOf(op) !== undefined) throw retainedCopyUnreachable(op, ctx, mask, true);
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

      case 'orphan-retain':
        return await replayOrphanRetain(scope);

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

function retainedCopyUnreachable(
  op: CompletedOperation,
  ctx: Pick<RollbackExecutorContext, 'nestedChildRevert' | 'nestedChildStack' | 'region'>,
  mask: (text: string) => string,
  absent: boolean
): Error {
  const remedy = orphanRemedy(op.logicalId, ctx);
  const prev = op.previousState!;
  const retainedShown = refusalPhysicalId(
    mask(String(displayPhysicalId(prev.resourceType ?? op.resourceType, prev.physicalId)))
  );
  return ownRemedyError(
    markNonRetryable(
      new CdkdError(
        safeMsg`Cannot reverse the replacement of ${refusalLogicalId(op.logicalId)} ` +
          safeMsg`(${refusalResourceType(op.resourceType)}): ${absent ? 'it is no longer in state' : 'its state record now names a copy no step of this rollback re-created from the journaled one'}, so cdkd will not re-adopt the retained old resource ${retainedShown}. ` +
          `The journal is kept, because it is the only record of that retained resource: fix forward with ${cdkdRemedy('cdkd deploy')} and delete or re-import it yourself` +
          (remedy.offered
            ? `, or leave this resource as it is by re-running with the command below.`
            : '.') +
          `${remedy.clause}${remedy.line}`,
        'ROLLBACK_RETAINED_COPY_UNOWNED'
      )
    )
  );
}
