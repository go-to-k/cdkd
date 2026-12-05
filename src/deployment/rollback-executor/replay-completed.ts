/**
 * The completed-op replay (`replayRollback`), split out of
 * `rollback-executor.ts` (go-to-k/cdkd#5835).
 */

import { ownRecord } from './replay-failed-checks.js';
import { safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { type RolledBackCreate } from '../../state/name-generation.js';
import { type NewCopyReaders, type ReplayDeferral } from './replay-scope.js';
import {
  newMovedIdCleanupQueue,
  runMovedIdCleanups,
  type MovedIdCleanupQueue,
} from './replay-moved-id-cleanup.js';
import type {
  ResourceState,
  StackOrphanRecord,
  SupersededResourceRecord,
} from '../../types/state.js';
import { carryLogOnlyValues, type RecordedSecretValues } from '../secret-redaction.js';
import { RollbackInlinePolicyWriters } from '../inline-policy-claims.js';
import { restoreHeldInlinePolicies } from './replay-inline-policy-restore.js';
import {
  type CompletedOperation,
  type RollbackExecutorContext,
  type RollbackReplayResult,
  type FailedOperation,
} from './types.js';
import { ReplayResolvers } from './replay-secrets.js';
import {
  leafReadsSecret,
  regeneratedSecretAddresses,
  revertRegeneratesSecret,
} from './regenerated-secrets.js';
import {
  partitionOps,
  classifyRollbackOp,
  resolveReplacementOldType,
  withPreviousPolicies,
  unroutableReplacementError,
  markDeleteFirstBlocked,
  renamedReverseReplacement,
  replaySteps,
  revertReferences,
} from './plan.js';
import { isReplacementOp } from './plan/classify.js';
import { createOpMasker, addRecordNames } from './names.js';
import {
  safe,
  shownLogicalId,
  rollbackFailedLine,
  maskedRollbackEventError,
  recordRollbackSkip,
} from './messages.js';
import type { ReplayOpScope } from './replay-scope.js';
import { replayDelete, replayOrphanFlag, replayOrphanRetain } from './replay-orphan-delete.js';
import { replayReadopt, replayRevert } from './replay-revert.js';
import { replayReverseReplacement } from './replay-reverse-replacement.js';
import {
  forwardRevisionValues,
  noteReversalMove,
  noteRevisionMove,
  readersToRepoint,
  readersLeftOnOldRevision,
  revertMayMoveRevision,
  withRevisionReaderProperties,
  type RevisionMoves,
} from './revision-readers.js';

/**
 * Replay a list of completed operations against `stateResources` (mutated in
 * place), reverting each. Best-effort: a provider failure is caught, warned,
 * and counted; replay continues.
 *
 * - One order over every op (`replaySteps`, go-to-k/cdkd#7556): reverse
 *   completion order, then the CREATE deletions dependents-first, except where
 *   a write needs what its old record names restored first, or a delete needs
 *   what names the deleted copy moved off it first.
 * - `afterOp` is invoked after each op that MUTATED state (so the command can
 *   persist state incrementally, mirroring `saveStateAfterResource`).
 *   Standalone `cdkd rollback` and a nested child's journal replay
 *   (`nested-child-journal.ts`) pass one; `performRollback` (`deploy-engine/rollback/perform.ts`)
 *   passes none, and its caller saves state once at the end.
 * - `isInterrupted` is polled between ops; when it flips true, replay stops
 *   (the pending op is left for a re-run).
 */
export async function replayRollbackUnbound(
  operations: CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  stackName: string,
  ctx: RollbackExecutorContext,
  options: {
    orphanLogicalIds?: Set<string>;
    afterOp?: (logicalId: string) => Promise<void> | void;
    isInterrupted?: () => boolean;
    /**
     * Called the moment a record is minted, BEFORE `afterOp` saves state
     * (issue #2934).
     *
     * `result.orphaned` alone is not enough: a caller reads it only after this
     * function RETURNS, while `afterOp` runs per op INSIDE the replay — so
     * every intermediate save would persist a state with the resource gone
     * from `resources` and no record of it. A crash in that window loses the
     * only trace of a live, billing AWS resource permanently: the
     * unrecoverable loop this feature closes, reached through its own
     * implementation.
     */
    onOrphan?: (record: StackOrphanRecord) => void;
    /**
     * go-to-k/cdkd#5064: called the moment a CREATE's record leaves (deleted,
     * or left in AWS), BEFORE `afterOp` saves, for the reason `onOrphan` is:
     * every save from then on retires its generation (`retiredAfterRollback`).
     */
    onRolledBackCreate?: (create: RolledBackCreate) => void;
    /**
     * go-to-k/cdkd#4225: the completed writes an `AWS::IAM::Policy` revert or
     * delete, or a role / group / user revert, asks about before removing an
     * inline policy name. A caller that
     * replays more than once over one state bag (a segment's failed ops, then
     * its completed ops, then older segments) passes ONE instance to every
     * call; absent, this replay keeps its own.
     */
    inlinePolicyWriters?: RollbackInlinePolicyWriters;
    /**
     * go-to-k/cdkd#4690: the segment's failed ops, read only by the
     * delete-first guard (`markDeleteFirstBlocked`). Absent counts none.
     */
    failedOperations?: readonly FailedOperation[] | undefined;
    /**
     * go-to-k/cdkd#5064: a new resource no record holds until its deferred
     * delete runs ({@link ReplayDeferral}): the caller keeps it in
     * `supersededResources` across every save in between, and records what is
     * left in its final save. With these, a new copy a dependent still uses
     * (its revert failed) or an interrupt left pending is kept there rather
     * than deleted under that dependent.
     */
    onSuperseded?: (entry: SupersededResourceRecord) => void;
    onSupersededSettled?: (entry: SupersededResourceRecord) => void;
    /**
     * go-to-k/cdkd#6120: a queue the segment's `--revert-failed` replay
     * already filled, run with this replay's own after its last op.
     */
    movedIdCleanups?: MovedIdCleanupQueue;
    /**
     * go-to-k/cdkd#7292: where the replay notes each revision a revert moved,
     * the moment it moves, so a caller saving per op (`afterOp`) records the
     * outputs that follow it. Absent, this replay keeps its own.
     */
    revisionMoves?: RevisionMoves;
    /**
     * go-to-k/cdkd#7725: the logical ids a failed-op re-create of a deleted
     * old copy moved (noted in `revisionMoves`): their readers are re-pointed
     * by this replay's sweep, as a reversal's (#7723). With no op to replay,
     * the sweep alone runs.
     */
    reversalUpstreams?: readonly string[];
    /**
     * go-to-k/cdkd#7725: records the sweep never updates in place: a failed
     * delete-first replacement's record, still naming the old copy it
     * deleted, whose own re-create is pending or runs after this replay.
     */
    heldReaders?: ReadonlySet<string>;
    /**
     * go-to-k/cdkd#7725 review: failed-op re-creates of a deleted old copy
     * whose old record depends on an op this replay reverses
     * (`failedOpsAfterCompleted`). Each runs (`run`, the caller's failed-op
     * replay with the shared moves) as soon as every such producer's step has
     * run, before the next step: a completed op whose old record names that
     * copy is ordered after its producers (through its unchanged record), so
     * it meets the re-created id; and the sweep after it moves its readers.
     */
    lateFailedOps?: {
      ops: readonly FailedOperation[];
      run: (ops: FailedOperation[]) => Promise<LateFailedOpsRun>;
    };
  } = {}
): Promise<RollbackReplayResult> {
  const orphanLogicalIds = options.orphanLogicalIds ?? new Set<string>();
  const inlinePolicyWriters = options.inlinePolicyWriters ?? new RollbackInlinePolicyWriters();
  const result: RollbackReplayResult = {
    failures: 0,
    warnings: 0,
    skipped: 0,
    interrupted: false,
    orphaned: [],
    rolledBackCreates: [],
  };

  // go-to-k/cdkd#6120: the ids a rollback `update()` moved off, deleted once
  // every op has run (CloudFormation's rollback cleanup phase).
  const movedIdCleanups =
    options.movedIdCleanups ??
    newMovedIdCleanupQueue({
      onSuperseded: options.onSuperseded,
      onSupersededSettled: options.onSupersededSettled,
    });
  const runCleanups = (): Promise<void> =>
    runMovedIdCleanups(movedIdCleanups, {
      stateResources,
      stackName,
      ctx,
      result,
      afterOp: options.afterOp,
      interrupted: result.interrupted || options.isInterrupted?.() === true,
    });

  // go-to-k/cdkd#7725: a sweep alone, for a failed-op re-create's readers.
  const sweepOnly = operations.length === 0 && (options.reversalUpstreams?.length ?? 0) > 0;
  if (operations.length === 0 && !sweepOnly) {
    ctx.logger.info('No completed operations to roll back.');
    await runCleanups();
    // go-to-k/cdkd#4408: a failed-only segment's removals (see below).
    await restoreHeldInlinePolicies(inlinePolicyWriters, stateResources, stackName, ctx, result);
    return result;
  }

  if (!sweepOnly) {
    ctx.logger.info(`Rolling back ${operations.length} completed operation(s)...`);
    ctx.recordEvent?.({ eventType: 'ROLLBACK_STARTED', stackName });
  }

  // ONE resolver for the whole replay, mirroring `replayFailedOperations`.
  // It re-resolves the redacted `{{resolve:secretsmanager:...}}` expressions the
  // journal / state store back to the concrete secret for the provider replay
  // (GHSA fix) — see `resolveReplayProps`.
  //
  // Hoisted out of `replaySingle` by issue #1933: that fix moved the resolved-
  // value cache from module scope onto the resolver INSTANCE, so a resolver per
  // OP would re-fetch every referenced secret once per op — a 100-op replay
  // paying 100 GetSecretValue calls for one expression, where the module-global
  // cache used to dedupe them. The whole replay is one stack in one region
  // (`ctx.region`), which is exactly the scope the instance cache is meant to
  // have, and the loop below is strictly sequential, so sharing adds no
  // concurrency exposure the failed-op sibling does not already carry.
  const resolver = new ReplayResolvers(ctx.region);

  // go-to-k/cdkd#4408: until an op completes, its resource's record is the
  // failed deploy's, which the put-back at the end never reads from.
  inlinePolicyWriters.notePending(operations);
  // go-to-k/cdkd#4690: a delete-first reversal whose old properties name a
  // resource this segment took away keeps the create-first order.
  markDeleteFirstBlocked(operations, options.failedOperations);

  const { createOps } = partitionOps(operations);
  // go-to-k/cdkd#5096: what this segment created, which its CREATE deletes
  // remove -- never a child a same-id parent reversal leaves behind.
  const createdInSegment = new Set(createOps.map((o) => o.logicalId));

  // go-to-k/cdkd#7556: ONE order over every op kind, from one dependency
  // relation (`orderReplaySteps`): a write of an old configuration (an
  // in-place revert, a re-create of an old copy, a delete-first reversal)
  // after whatever its old record reaches is restored -- #6423, #7377, #7535,
  // a regenerated secret (#6591), a moved revision (#7292) -- and a delete of
  // a copy (a replacement's new copy, a created resource) after whatever still
  // names it has moved off it. A renamed reversal (#5064) may run as two
  // steps: its re-create ahead of the first op naming its old copy, the
  // delete of its new copy after the last op naming that copy.
  const steps = replaySteps(operations, stateResources, orphanLogicalIds, ctx.logger);
  // go-to-k/cdkd#7292: what each completed revert of a revision type moved.
  const revisionMoves: RevisionMoves = options.revisionMoves ?? new Map();
  // go-to-k/cdkd#6591: logical id -> addresses of each secret whose revert
  // regenerated its value in this replay.
  const regenerated = new Map<string, Set<string>>();
  // The regenerating secret reverts not yet run.
  const pendingRegenerating = new Map(
    steps
      .filter((step) => step.op.changeType !== 'CREATE' && step.part !== 'delete-new')
      .map((step) => step.op)
      .filter((op) => revertRegeneratesSecret(op, stateResources))
      .map((op) => [op.logicalId, regeneratedSecretAddresses(op)] as const)
  );
  const pendingNewDeletes = new Map<
    CompletedOperation,
    { finish: () => Promise<void>; keep: ((reason: string) => void) | undefined }
  >();
  // The split reversals whose re-create ran ahead, its new copy's delete
  // deferred to their `delete-new` step.
  const recreatedAhead = new Set<CompletedOperation>();
  // The ops whose revert failed or was skipped: a pending new copy one of
  // them names is still in use by it.
  const failedOps = new Set<CompletedOperation>();
  // Those the sweep does not hold for a re-run: skipped because a later
  // attempt owns their record (`skip-mismatch`), or a re-adopt left to the
  // re-run with its new copy still live and recorded (go-to-k/cdkd#7724).
  const supersededSkips = new Set<CompletedOperation>();
  // The re-adopts whose new copy a reader that did not revert still uses.
  const keptForReaders = new Set<CompletedOperation>();
  // Skipped because a later attempt owns their record (`skip-mismatch`): the
  // skip settles them, so no re-run reverts them (go-to-k/cdkd#7724 review).
  const settledSkips = new Set<CompletedOperation>();
  const usedByFailedRevert = (target: CompletedOperation): boolean =>
    failedReadersOf(target).length > 0 || settledReadersOf(target).length > 0;
  /**
   * The logical ids of those that still use `target`'s new copy and that a
   * re-run reverts (a settled skip is left out: it would keep the segment on
   * every run).
   */
  function failedReadersOf(target: CompletedOperation): string[] {
    return readersAmong(target, (failed) => !settledSkips.has(failed));
  }
  /** The settled skips that still use `target`'s new copy. */
  function settledReadersOf(target: CompletedOperation): string[] {
    return readersAmong(target, (failed) => settledSkips.has(failed));
  }
  /** What a delete or re-adopt arm reads before removing `target`'s copy. */
  function newCopyReaders(target: CompletedOperation): NewCopyReaders {
    const blocking = failedReadersOf(target);
    if (blocking.length > 0) keptForReaders.add(target);
    return {
      blocking,
      settled: settledReadersOf(target),
      recordSuperseded: options.onSuperseded,
    };
  }
  function readersAmong(
    target: CompletedOperation,
    include: (failed: CompletedOperation) => boolean
  ): string[] {
    return [
      ...new Set(
        [...failedOps]
          .filter(
            (failed) =>
              failed !== target &&
              include(failed) &&
              revertReferences(failed, stateResources).has(target.logicalId)
          )
          .map((failed) => failed.logicalId)
      ),
    ].sort();
  }
  // The physical ids those pending deletes are to remove: still live, so a
  // reversal whose old id is one of them waits for its delete step.
  const pendingNewIds = new Set<string>();
  const runOp = async (op: CompletedOperation, deferral?: ReplayDeferral): Promise<void> => {
    const failuresBefore = result.failures;
    const skippedBefore = result.skipped;
    // go-to-k/cdkd#6591: a reader of a secret this replay regenerated gets a
    // fresh resolver (no cache entry from before the regeneration) that
    // resolves those tokens at the current value.
    // Decided before the revert, which writes the old record back over the
    // one this compares against.
    const regenerates = revertRegeneratesSecret(op, stateResources);
    pendingRegenerating.delete(op.logicalId);
    // Only an op whose old record reads the secret's value through a token.
    const oldText = JSON.stringify(op.previousState?.properties ?? {});
    const blockedBehind = (
      Array.isArray(op.previousState?.dependencies) ? op.previousState.dependencies : []
    ).find((id) => {
      const addresses = typeof id === 'string' ? pendingRegenerating.get(id) : undefined;
      return addresses !== undefined && leafReadsSecret(oldText, addresses);
    });
    if (op.changeType !== 'CREATE' && typeof blockedBehind === 'string') {
      // The order could not put this op after the secret (their dependencies
      // form a cycle): it is restored at its record's version, which the
      // secret's restore is about to replace.
      ctx.logger.warn(
        safeMsg`Rollback restores ${shownLogicalId(op.logicalId)} before secret ${shownLogicalId(blockedBehind)}, whose restore generates a new value, so it may keep the value from before the deploy. Run ${proseQuoted(cdkdRemedy('cdkd drift', stackName, '--revert'))} after the rollback to restore it from the secret's current value.`
      );
    }
    const readsRegenerated = new Set<string>();
    for (const id of revertReferences(op, stateResources)) {
      for (const address of regenerated.get(id) ?? []) readsRegenerated.add(address);
    }
    // go-to-k/cdkd#7292: the failed deploy's values, read before the revert
    // replaces the record.
    const forward = revertMayMoveRevision(op)
      ? forwardRevisionValues(op, stateResources)
      : undefined;
    // go-to-k/cdkd#7723: the failed deploy's record, which a reversal
    // replaces; only an op the reversal arms run moves its readers (an
    // in-place revert at a moved id, #6120, keeps its own record's id).
    const forwardRecord = Object.hasOwn(stateResources, op.logicalId)
      ? stateResources[op.logicalId]
      : undefined;
    // go-to-k/cdkd#7739: classified as replayed, with the moved ids an earlier
    // reversal recorded: a re-run finds a re-create that was sent them as done
    // (and rebuilds its move), never as a later attempt's record.
    const replayed = withRevisionReaderProperties(op, revisionMoves);
    const action =
      op.changeType === 'UPDATE'
        ? classifyRollbackOp(replayed, stateResources, orphanLogicalIds)
        : '';
    const reverses = REVERSAL_ACTIONS.has(action);
    // An earlier rollback already reversed it under a new id (neither the old
    // copy's nor the failed deploy's): the moves live only in memory, so a
    // re-run rebuilds them, or a reader whose revert failed then would be
    // sent the deleted id again.
    const reversedEarlier =
      action === 'skip-already-done' &&
      isReplacementOp(op) &&
      typeof forwardRecord?.physicalId === 'string' &&
      forwardRecord.physicalId !== op.previousState?.physicalId &&
      forwardRecord.physicalId !== op.physicalId;
    await replaySingle(
      // go-to-k/cdkd#7292: a copy, in memory only (the journal keeps the deploy's
      // op); the inline-policy writers settle an op by its logical id.
      replayed,
      stateResources,
      stackName,
      ctx,
      readsRegenerated.size === 0 ? resolver : new ReplayResolvers(ctx.region, readsRegenerated),
      orphanLogicalIds,
      result,
      options.onOrphan,
      inlinePolicyWriters,
      // go-to-k/cdkd#7292: a move is noted before the save that follows the
      // revert, so a caller saving per op records the outputs moved with it.
      revertMayMoveRevision(op) && options.afterOp !== undefined
        ? async (logicalId: string): Promise<void> => {
            if (logicalId === op.logicalId) {
              noteRevisionMove(revisionMoves, op, stateResources, forward);
            }
            await options.afterOp!(logicalId);
          }
        : options.afterOp,
      options.isInterrupted,
      createdInSegment,
      options.onRolledBackCreate,
      deferral,
      movedIdCleanups,
      () => newCopyReaders(op)
    );
    if (result.failures > failuresBefore || result.skipped > skippedBefore) {
      failedOps.add(op);
      // A record a later attempt replaced (a newer segment's replay, a later
      // deploy) is not this op's: no re-run reverts it from here, so its
      // readers' sweep does not wait for one (go-to-k/cdkd#7726's two
      // segments).
      if (action === 'skip-mismatch' && result.failures === failuresBefore) {
        supersededSkips.add(op);
        settledSkips.add(op);
        ctx.logger.debug(
          safeMsg`  Rollback: ${safe(op.logicalId)}'s readers are swept: a later attempt owns its record`
        );
      }
      // go-to-k/cdkd#7724: a re-adopt left to the re-run because a reader
      // still uses its new copy keeps that live copy recorded: the sweep may
      // move its own references, as any recorded reader's.
      if (keptForReaders.has(op)) supersededSkips.add(op);
      // go-to-k/cdkd#7723: a delete-first reversal that failed before its
      // re-create leaves the failed deploy's copy recorded and live, and the
      // old one is gone (the forward deleted it): its readers stay on that
      // copy, never reverted onto the deleted one.
      if (reverses && op.oldDeletedBeforeCreate === true) await repointReaders(op, undefined);
    } else {
      if (regenerates) regenerated.set(op.logicalId, regeneratedSecretAddresses(op));
      noteRevisionMove(revisionMoves, op, stateResources, forward);
      if (reverses) await repointReaders(op, forwardRecord);
      else if (reversedEarlier && typeof op.physicalId === 'string') {
        // The failed deploy's copy is the op's own id. Its attributes (an ARN a
        // reader took by `Fn::GetAtt`) are not in the op, so only id moves
        // are rebuilt; a reader left on that ARN shows as its own failed row.
        await repointReaders(op, { ...forwardRecord, physicalId: op.physicalId });
      }
    }
    await sweepReaders();
  };
  // go-to-k/cdkd#7723: the logical ids whose op is still to run; a reader
  // among them is moved by its own revert (`withRevisionReaderProperties`),
  // or re-checked once its op ran.
  const pendingOps = new Set(operations.map((o) => o.logicalId));
  // The reversals that moved their readers off a copy AWS no longer holds.
  const reversalUpstreams = new Set<string>(options.reversalUpstreams ?? []);
  /**
   * go-to-k/cdkd#7723: a reversal that brought the old copy back under a NEW
   * physical id (an AWS-generated one) moves every reader off the ids AWS no
   * longer holds, right after its re-create and before a split reversal's
   * deferred delete of the new copy: a reader with an op of its own is sent
   * the moved values by its revert, which the order puts after this
   * re-create; one with no op (the failed deploy never reached it), or whose
   * op wrote nothing (a re-adopted old copy), is updated in place by
   * `sweepReaders` after each step, through the replay's revert arm, so its
   * failure is reported as any other.
   */
  const repointReaders = async (
    op: CompletedOperation,
    forwardRecord: ResourceState | undefined
  ): Promise<void> => {
    const moved = noteReversalMove(revisionMoves, op, stateResources, forwardRecord);
    if (moved === 'unmatchable') {
      const readers = Object.entries(stateResources)
        .filter(
          ([id, record]) =>
            id !== op.logicalId &&
            Array.isArray(record?.dependencies) &&
            record.dependencies.includes(op.logicalId)
        )
        .map(([id]) => id)
        .sort();
      if (readers.length > 0) {
        ctx.logger.warn(
          safeMsg`Rollback re-created ${shownLogicalId(op.logicalId)} under a new physical id that cannot be matched safely in its readers' records, so ${readers.map(shownLogicalId).join(', ')} may still reference the copy it replaced. Run ${proseQuoted(cdkdRemedy('cdkd deploy', stackName))} to move them to the current one.`
        );
      }
    }
    if (moved === 'none' || !revisionMoves.has(op.logicalId)) return;
    reversalUpstreams.add(op.logicalId);
  };
  // The readers already named as ambiguous or nested (once each).
  const namedReaders = new Set<string>();
  // Each re-point sent (reader and target record), never sent twice: a
  // refused one is reported once and named as left after the replay.
  const repointsSent = new Map<string, Set<string>>();
  /**
   * After every op: re-point each reader of a moved copy that can move now
   * ({@link readersToRepoint}). Nothing to do, at no cost, until a reversal
   * moved a copy.
   */
  const sweepReaders = async (): Promise<void> => {
    if (reversalUpstreams.size === 0) return;
    // A reader whose own revert failed or was skipped is left for the re-run
    // that reverts it (reported with the failure, named after the replay):
    // moving its failed deploy's configuration would record neither version.
    const leftForRerun = new Set([
      ...[...failedOps].filter((f) => !supersededSkips.has(f)).map((failed) => failed.logicalId),
      ...(options.heldReaders ?? []),
    ]);
    const { repoint, ambiguous, nested } = readersToRepoint(
      stateResources,
      reversalUpstreams,
      revisionMoves,
      pendingOps,
      orphanLogicalIds,
      leftForRerun
    );
    const fresh = (ids: string[]): string[] => ids.filter((id) => !namedReaders.has(id));
    const newAmbiguous = fresh(ambiguous);
    const newNested = fresh(nested);
    for (const id of [...newAmbiguous, ...newNested]) namedReaders.add(id);
    if (newAmbiguous.length > 0) {
      ctx.logger.warn(
        safeMsg`Rollback re-created ${[...reversalUpstreams].map(shownLogicalId).join(', ')} under a new physical id; ${newAmbiguous.map(shownLogicalId).join(', ')} hold an id it replaced but do not record a dependency on it, so they were not changed. Check them, then run ${proseQuoted(cdkdRemedy('cdkd deploy', stackName))}.`
      );
    }
    if (newNested.length > 0) {
      ctx.logger.warn(
        safeMsg`Rollback re-created ${[...reversalUpstreams].map(shownLogicalId).join(', ')} under a new physical id; nested stack ${newNested.map(shownLogicalId).join(', ')} still passes its child an id it replaced. Run ${proseQuoted(cdkdRemedy('cdkd deploy', stackName))} to move it to the current one.`
      );
    }
    for (const { logicalId, record } of repoint) {
      // Stopped with a reader not yet moved: the caller keeps the journal.
      if (options.isInterrupted?.()) {
        result.interrupted = true;
        return;
      }
      const sentFor = repointsSent.get(logicalId) ?? new Set<string>();
      const target = JSON.stringify(record.properties);
      if (sentFor.has(target)) continue;
      sentFor.add(target);
      repointsSent.set(logicalId, sentFor);
      const failuresBefore = result.failures;
      const skippedBefore = result.skipped;
      const readerOp: CompletedOperation = {
        logicalId,
        changeType: 'UPDATE',
        resourceType: record.resourceType,
        provisionedBy: record.provisionedBy,
        physicalId: record.physicalId,
        previousState: record,
      };
      await replaySingle(
        readerOp,
        stateResources,
        stackName,
        ctx,
        resolver,
        orphanLogicalIds,
        result,
        options.onOrphan,
        inlinePolicyWriters,
        options.afterOp,
        options.isInterrupted,
        createdInSegment,
        options.onRolledBackCreate,
        undefined,
        movedIdCleanups
      );
      if (result.failures > failuresBefore || result.skipped > skippedBefore) {
        failedOps.add(readerOp);
      }
    }
  };
  // go-to-k/cdkd#7725 review: the failed-op re-creates still to run.
  const lateQueue = [...(options.lateFailedOps?.ops ?? [])];
  const opIds = new Set(operations.map((o) => o.logicalId));
  // The logical ids whose own reversal (or revert) has run: a split
  // reversal's `recreate` part may hand the whole reversal to its later
  // `delete-new` step, so having started it is not enough.
  const reversalRan = new Set<string>();
  const runReadyLate = async (all: boolean): Promise<void> => {
    if (lateQueue.length === 0 || options.lateFailedOps === undefined) return;
    const ready = lateQueue.filter(
      (f) =>
        all ||
        stringDependencies(f.previousState?.dependencies).every(
          (id) => !opIds.has(id) || reversalRan.has(id)
        )
    );
    if (ready.length === 0) return;
    for (const f of ready) lateQueue.splice(lateQueue.indexOf(f), 1);
    ctx.logger.debug(
      safeMsg`  Rollback: re-creating ${ready.map((f) => safe(f.logicalId)).join(', ')} after the reversal of what ${ready.length === 1 ? 'it names' : 'they name'}`
    );
    const ran = await options.lateFailedOps.run(ready);
    for (const id of ran.movedUpstreams) reversalUpstreams.add(id);
    if (ran.interrupted) result.interrupted = true;
  };
  for (const { op, part } of steps) {
    if (options.isInterrupted?.()) {
      result.interrupted = true;
      break;
    }
    await runReadyLate(false);
    if (result.interrupted) break;
    // go-to-k/cdkd#7723: what the ops so far let move, before the next one
    // (a CREATE's delete, a split reversal's deferred delete of a new copy).
    await sweepReaders();
    if (result.interrupted) break;
    pendingOps.delete(op.logicalId);
    if (op.changeType === 'CREATE') {
      const failuresBefore = result.failures;
      const skippedBefore = result.skipped;
      await replaySingle(
        op,
        stateResources,
        stackName,
        ctx,
        resolver,
        orphanLogicalIds,
        result,
        options.onOrphan,
        inlinePolicyWriters,
        options.afterOp,
        options.isInterrupted,
        createdInSegment,
        options.onRolledBackCreate,
        undefined,
        movedIdCleanups,
        // go-to-k/cdkd#7736: kept while a reader whose revert failed uses it.
        () => newCopyReaders(op)
      );
      // A created resource left in place still names the new copy it reads,
      // which a later delete-new step then keeps (`usedByFailedRevert`).
      if (result.failures > failuresBefore || result.skipped > skippedBefore) failedOps.add(op);
      continue;
    }
    if (part === 'recreate') {
      // Re-checked against the state as it stands: an old id a pending new
      // copy (or, since the plan, a record) holds waits, and the whole
      // reversal runs at its delete step instead.
      if (!renamedReverseReplacement(op, stateResources, orphanLogicalIds, pendingNewIds)) continue;
      recreatedAhead.add(op);
      const newId = stateResources[op.logicalId]?.physicalId;
      await runOp(op, {
        defer: (finish, keep) => {
          pendingNewDeletes.set(op, {
            finish: async () => {
              await finish();
              if (typeof newId === 'string') pendingNewIds.delete(newId);
            },
            // Kept, it stays live: its id stays pending for later reversals.
            keep,
          });
          if (typeof newId === 'string') pendingNewIds.add(newId);
        },
        onSuperseded: options.onSuperseded,
        onSupersededSettled: options.onSupersededSettled,
      });
      reversalRan.add(op.logicalId);
      continue;
    }
    if (part === 'delete-new' && recreatedAhead.has(op)) {
      const pending = pendingNewDeletes.get(op);
      pendingNewDeletes.delete(op);
      if (pending?.keep !== undefined && usedByFailedRevert(op)) {
        pending.keep('a resource that references it did not revert');
      } else {
        await pending?.finish();
      }
      continue;
    }
    await runOp(op);
    reversalRan.add(op.logicalId);
  }
  if (!result.interrupted && !options.isInterrupted?.()) await runReadyLate(true);
  if (!result.interrupted) await sweepReaders();
  // Interrupted with a new copy still pending: its old resource is back and
  // its record says so, so a re-run reads the op as done and would never
  // delete it. Recorded as superseded, it is kept for the next deploy, which
  // deletes it after the ops left unreverted move off it; otherwise deleted
  // now, and an op left unreverted that still names it reverts to the old one
  // on that re-run.
  for (const pending of pendingNewDeletes.values()) {
    if (pending.keep !== undefined) pending.keep('the rollback was interrupted');
    else await pending.finish();
  }
  pendingNewDeletes.clear();

  // go-to-k/cdkd#6120: after the last op, as CloudFormation's
  // UPDATE_ROLLBACK_COMPLETE_CLEANUP sends them.
  await runCleanups();

  // go-to-k/cdkd#4408: an inline policy a removal above (or the segment's
  // failed-op replay before it, which shares `inlinePolicyWriters`) took off a
  // principal while a record still holds it there goes back, with that
  // record's document. Interrupted too: what ran is final for this replay,
  // and an op it never reached is still pending, so its record holds nothing.
  await restoreHeldInlinePolicies(inlinePolicyWriters, stateResources, stackName, ctx, result);

  // go-to-k/cdkd#7292: a reader still on a value a revert moved off (one the
  // order could not put after it, or one this rollback did not revert) names
  // a revision or address AWS took away until a deploy re-resolves it.
  if (revisionMoves.size > 0) {
    // A reader the sweep already named (ambiguous, nested) is not named twice.
    const left = readersLeftOnOldRevision(stateResources, revisionMoves).filter(
      (id) => !namedReaders.has(id)
    );
    if (left.length > 0) {
      ctx.logger.warn(
        safeMsg`Rollback gave ${[...revisionMoves.keys()].map(shownLogicalId).join(', ')} a new physical id, revision ARN or address, but ${left.map(shownLogicalId).join(', ')} still reference the one it replaced, which AWS no longer holds. Run ${proseQuoted(cdkdRemedy('cdkd deploy', stackName))} to move them to the current value.`
      );
    }
    result.revisionMoves = revisionMoves;
  }

  if (!sweepOnly) {
    ctx.logger.info('Rollback completed. Some resources may remain if deletion failed.');
    ctx.recordEvent?.({ eventType: 'ROLLBACK_FINISHED', stackName });
  }
  if (regenerated.size > 0) result.regeneratedSecrets = regenerated;
  return result;
}

/** The arms that reverse a replacement: the copy they leave may carry another id. */
const REVERSAL_ACTIONS: ReadonlySet<string> = new Set([
  'reverse-replacement',
  'reverse-replacement-readopt',
]);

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
  readersOnNewCopy?: () => NewCopyReaders
): Promise<void> {
  const action = classifyRollbackOp(op, stateResources, orphanLogicalIds);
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
  try {
    // The three records this op can render an id of, as they stand: the op's
    // own, its previous state, and the live one. Inside the `try`, since they
    // are journal- or state-sourced and the shared catch counts a bad one.
    addRecordNames(opMasker, op, stateResources[op.logicalId]);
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
    // Best-effort: warn and continue with remaining rollbacks.
    //
    // Issue #2031: masked with THIS op's re-resolved bag. `resolveReplayProps`
    // hands the provider PLAINTEXT, and an AWS validation error routinely quotes
    // the offending property value back, so this line — at DEFAULT verbosity —
    // was the GHSA-p5qg-v9gv-hc7w fence missing on the rollback path.
    // The id is named only when plain, described otherwise: the text after it
    // can name a `cdkd` command on the same line — every refusal this module
    // builds does (go-to-k/cdkd#4214).
    logger.warn(rollbackFailedLine('', op, rollbackError, mask));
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
    inlinePolicyWriters.noteOutcome(
      op,
      action === 'skip-already-done' || ownRecord(stateResources, op.logicalId) !== recordBefore
    );
  }
}

/** What a {@link replayRollbackUnbound} `lateFailedOps.run` reports back. */
export interface LateFailedOpsRun {
  /** Stopped by Ctrl-C: the replay stops too. */
  interrupted: boolean;
  /** The re-creates that moved an id (noted in the shared moves map). */
  movedUpstreams: readonly string[];
}

function stringDependencies(deps: unknown): string[] {
  return Array.isArray(deps) ? deps.filter((d): d is string => typeof d === 'string') : [];
}
