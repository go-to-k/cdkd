import { recordAfterMovedFailure } from '../../provisioning/cloud-control/moved-identifier.js';
import {
  noteRevertOnRecreatedCopy,
  skipUnlessCrossRunIdentity,
} from './cross-run-identity-skip.js';
import {
  carriedCopyVouched,
  heldByAnother,
  isReplacementOp,
  type ReplayMoves,
} from './plan/classify.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { linkFroms, noteLinkSkip } from './recreated-copy-vouch.js';
import { physicalIdIsIdentity } from '../recorded-identity-attributes.js';
import { ownRecord } from './replay-failed-checks.js';
import { isAttemptHold } from './attempt-guard.js';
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
  afterOp: ((logicalId: string) => Promise<void> | void) | undefined,
  isInterrupted: (() => boolean) | undefined,
  createdInSegment: ReadonlySet<string>,
  onRolledBackCreate: ((create: RolledBackCreate) => void) | undefined,
  deferral: ReplayDeferral | undefined,
  movedIdCleanups: MovedIdCleanupQueue,
  readersOnNewCopy?: (peek?: boolean) => NewCopyReaders,
  movedView?: ReplayMoves,
  /** True: it took the failure. `tell` reports and counts it, for one it took but could not settle. */
  onFailure?: (error: unknown, tell: () => void) => boolean,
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
        if (current !== undefined && skipKeepsLinkedCopy(action, op, stateResources, movedView)) {
          const why = recreatedSkipCause(movedView, op, current, stateResources)!;
          noteLinkSkip(ctx, op.logicalId);
          // Only a CREATE's rollback would have deleted the copy; never suggest deleting a live one.
          const next =
            op.changeType === 'CREATE'
              ? safeMsg`Check it with ${proseQuoted(cdkdRemedy('cdkd state show'))}, then delete it by hand if it is that copy, or run ${proseQuoted(cdkdRemedy('cdkd deploy'))} to converge.`
              : safeMsg`Run ${proseQuoted(cdkdRemedy('cdkd deploy'))} to converge it.`;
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
        if (await skipUnlessCrossRunIdentity(scope, stateResources[op.logicalId]!.physicalId)) {
          return;
        }
        stateResources[op.logicalId] = withPreviousPolicies(
          stateResources[op.logicalId]!,
          op.previousState!
        );
        noteRevertOnRecreatedCopy(op, stateResources[op.logicalId]!, scope.moves);
        logger.info(
          safeMsg`  Rollback: ${safe(op.logicalId)} (${safe(op.resourceType)}) DeletionPolicy / UpdateReplacePolicy restored in state (no AWS write)`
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
    if (isAttemptHold(rollbackError)) heldUnsent = true;
    if (op.changeType === 'UPDATE' && stateResources[op.logicalId] !== undefined) {
      stateResources[op.logicalId] = recordAfterMovedFailure(
        stateResources[op.logicalId]!,
        rollbackError,
        op.logicalId,
        op.previousState?.properties
      );
    }
    const tell = (): void => {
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
    };
    if (onFailure?.(rollbackError, tell) !== true) tell();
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

/**
 * Whether the replay skips `op` on a copy a re-create link names and keeps the step journaled:
 * the run goes no further (`takeLinkSkips`).
 */
export function skipKeepsLinkedCopy(
  action: string,
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  moves: ReplayMoves | undefined
): boolean {
  if (action !== 'skip-mismatch' || !Object.hasOwn(stateResources, op.logicalId)) return false;
  const current = stateResources[op.logicalId]!;
  if (moves?.heldCopy?.(op.logicalId, current.physicalId) === true) return false;
  return recreatedSkipCause(moves, op, current, stateResources) !== undefined;
}

/** Why a skip leaves a copy a re-create link names; undefined: the generic line. */
function recreatedSkipCause(
  moves: ReplayMoves | undefined,
  op: CompletedOperation,
  current: ResourceState,
  stateResources: Record<string, ResourceState>
): string | undefined {
  if (
    moves?.carriedCopy?.(op.logicalId, current.physicalId) === true &&
    !physicalIdIsIdentity(current.resourceType, current.physicalId, current.provisionedBy ?? 'sdk')
  ) {
    if (heldByAnother(stateResources, op.logicalId, current)) {
      return 'another resource of the stack records the same id';
    }
    const vouched = carriedCopyVouched(op, current, moves);
    if (op.changeType === 'UPDATE' && !isReplacementOp(op) && vouched) {
      return 'the record already holds what this update reverts to, and nothing journals that a run of this rollback restored that copy (ids are reused)';
    }
    if (op.changeType === 'UPDATE' && !isReplacementOp(op)) {
      return 'an update compares its identity with AWS only for a type whose create returned it, and the record does not carry that identity (ids are reused)';
    }
    return vouched
      ? 'only a delete would compare its identity with AWS across runs, and this step sends none (ids are reused)'
      : 'the record does not carry the identity that copy was created with (ids are reused)';
  }
  const froms = linkFroms(op).filter((from) => from !== current.physicalId);
  if (!froms.some((from) => moves?.linkNames?.(op.logicalId, from, current.physicalId) === true)) {
    return undefined;
  }
  if (froms.some((from) => moves?.recreatedFrom?.(op.logicalId, from, current) === true)) {
    return heldByAnother(stateResources, op.logicalId, current)
      ? 'another resource of the stack records the same id'
      : undefined;
  }
  return 'the record does not carry the identity that copy was created with (ids are reused)';
}
