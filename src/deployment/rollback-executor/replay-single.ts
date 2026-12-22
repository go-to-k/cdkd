/**
 * `replaySingle`, one completed op's replay arm dispatch, split out of
 * `replay-completed.ts` to keep it under the file-size cap.
 */
/**
 * The completed-op replay (`replayRollback`), split out of
 * `rollback-executor.ts` (go-to-k/cdkd#5835).
 */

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
  resolveReplacementOldType,
  withPreviousPolicies,
  unroutableReplacementError,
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
  /**
   * The caller's resolver, SHARED across every op of the replay (issue #1933).
   * Constructing one here would cost a fresh secret lookup per op now that the
   * resolved-value cache lives on the instance — see the construction site in
   * `replayRollback`.
   */
  resolver: ReplayResolvers,
  orphanLogicalIds: Set<string>,
  result: RollbackReplayResult,
  onOrphan: ((record: StackOrphanRecord) => void) | undefined,
  /** go-to-k/cdkd#4225: the replay's completed writes (`replayRollback`). */
  inlinePolicyWriters: RollbackInlinePolicyWriters,
  afterOp?: (logicalId: string) => Promise<void> | void,
  isInterrupted?: () => boolean,
  createdInSegment: ReadonlySet<string> = new Set(),
  onRolledBackCreate?: (create: RolledBackCreate) => void,
  /** go-to-k/cdkd#5064: see {@link ReplayDeferral}. */
  deferral?: ReplayDeferral,
  /** go-to-k/cdkd#6120: the replay's queue of ids a rollback `update()` moved off. */
  movedIdCleanups?: MovedIdCleanupQueue,
  /** go-to-k/cdkd#7724: see {@link ReplayOpScope.readersOnNewCopy}. */
  readersOnNewCopy?: (peek?: boolean) => NewCopyReaders,
  /** go-to-k/cdkd#7746: see `classifyRollbackOp`'s `moved`. */
  movedView?: ReplayMoves,
  /**
   * go-to-k/cdkd#7747: told the error an arm threw, before it is counted;
   * `true` when the caller settled it (then nothing is recorded as a failure).
   */
  onFailure?: (error: unknown) => boolean,
  /**
   * go-to-k/cdkd#8832: the producers whose minted `NoEcho` value this replay
   * discards (`discardedNoEchoProducers`). An in-place revert of a reader of
   * one, over a masked baseline, is refused before anything is sent.
   */
  discardedProducers?: ReadonlySet<string>
): Promise<void> {
  const action = classifyRollbackOp(op, stateResources, orphanLogicalIds, movedView);
  const { logger } = ctx;
  /**
   * This op's `plaintext -> {{resolve:...}}expression` bag, filled by
   * `resolveReplayProps` on whichever arm runs (issues
   * [#2038](https://github.com/go-to-k/cdkd/issues/2038) /
   * [#2031](https://github.com/go-to-k/cdkd/issues/2031)).
   *
   * HOISTED above the `try` rather than declared per arm, which is what the
   * two arms used to do: the shared catch below logs the thrown AWS message and
   * persists it to the events store, and it cannot see a binding scoped to the
   * arm that threw. Exactly one arm runs per call, so a single per-op bag is
   * equivalent to the per-arm ones for every existing reader (`secrets.size`
   * stays 0 on the arms that resolve nothing, so `redactRollbackRecord` and the
   * maskers keep their identity behavior).
   */
  const secrets: RecordedSecretValues = new Map();
  // go-to-k/cdkd#1998: see `RollbackExecutorContext.logOnlyNeedlesFor`.
  const deployBag = ctx.logOnlyNeedlesFor?.(op.logicalId);
  if (deployBag) carryLogOnlyValues(deployBag, secrets);
  /**
   * This op's masker (issue #4037): `secrets` plus the physical ids and derived
   * names a secret-derived name implies. Every rendered line, error and event
   * reason below goes through `mask`, the shared catch's included.
   */
  const opMasker = createOpMasker(logger, secrets, deployBag);
  const mask = opMasker.mask;
  /**
   * The route a CREATE-rollback arm resolved for this op (issue #1366) —
   * hoisted so the shared catch's ROLLBACK_RESOURCE_FAILED reports the route
   * the delete was going to take, which is the one a refusal is about. Stays
   * `undefined` on the UPDATE / replacement arms, where the catch keeps the
   * journaled value (those arms resolve their own routing separately). It is
   * the one field an arm writes, since the arms live in `replay-*.ts`.
   */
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
  };

  // go-to-k/cdkd#4408: the op completed when it replaced or dropped the
  // record, or found it already reverted. Anything else (a throw before the
  // record moved, a skip that left the deploy's record) leaves it unsettled.
  const recordBefore = ownRecord(stateResources, op.logicalId);
  let refusedAsInvalid = false;
  try {
    // The three records this op can render an id of, as they stand: the op's
    // own, its previous state, and the live one. Inside the `try`, since they
    // are journal- or state-sourced and the shared catch counts a bad one.
    addRecordNames(opMasker, op, stateResources[op.logicalId]);
    // go-to-k/cdkd#8832: ahead of every in-place arm, the already-reverted
    // skip included: `***` against `***` proves nothing there.
    if (
      discardedProducers !== undefined &&
      (action === 'revert' || action === 'skip-already-done' || action === 'restore-policies')
    ) {
      const producers = unrestorableCredentialProducers(op, stateResources, discardedProducers);
      if (producers.length > 0) throw unrestorableCredentialRefusal(op.logicalId, producers, ctx);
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

      case 'refuse-replacement-routing': {
        // Issue #2668. THROWN, not warned-and-skipped: `replaySingle`'s per-op
        // catch counts a failure, which keeps the segment (a warning would pop
        // it and discard the only record of this op). Nothing was called in
        // AWS and state is untouched. `markNonRetryable`: the verdict is read
        // off the journal alone, so no retry can change it.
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
        // go-to-k/cdkd#6101: the forward changed only the record's template
        // policies and called no provider, so the reversal calls none either.
        // The rest of the record stays as the deploy left it (a read-version
        // refresh among it), as the forward's own arm left it.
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
    // go-to-k/cdkd#8701: a revert whose send moved the identifier, then failed.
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
    // Best-effort: warn and continue with remaining rollbacks.
    //
    // Issue #2031: masked with THIS op's re-resolved bag. `resolveReplayProps`
    // hands the provider PLAINTEXT, and an AWS validation error routinely quotes
    // the offending property value back, so this line — at DEFAULT verbosity —
    // was the GHSA-p5qg-v9gv-hc7w fence missing on the rollback path.
    // The id is named only when plain, described otherwise: the text after it
    // can name a `cdkd` command on the same line — every refusal this module
    // builds does (go-to-k/cdkd#4214).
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
    // go-to-k/cdkd#8470: a revert that failed otherwise, or succeeded, clears it.
    if (action === 'revert')
      noteRevertFailure(stackName, ctx.region, op.logicalId, refusedAsInvalid);
    inlinePolicyWriters.noteOutcome(
      op,
      action === 'skip-already-done' || ownRecord(stateResources, op.logicalId) !== recordBefore
    );
  }
}
