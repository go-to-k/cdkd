import { restoredRecordsOf } from './plan/new-copy-readers.js';
import { readerRepointOp } from './reader-repoint-op.js';
import {
  noteRegeneratedNow,
  noteRegeneratedSecrets,
  unrestoredSecretsSoFar,
} from './regenerated-scope.js';
import type { ReplayMoves } from './plan/classify.js';
import { safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { type RolledBackCreate } from '../../state/name-generation.js';
import {
  type NewCopyReaders,
  type ReplayDeferral,
  settleHeldNewCopy,
  settledReadersWhy,
} from './replay-scope.js';
import {
  newMovedIdCleanupQueue,
  runMovedIdCleanups,
  type LeftLiveReaders,
  type MovedIdCleanupQueue,
} from './replay-moved-id-cleanup.js';
import { readyMovedIdCleanups } from './ready-moved-id-cleanups.js';
import type {
  ResourceState,
  StackOrphanRecord,
  SupersededResourceRecord,
} from '../../types/state.js';
import { RollbackInlinePolicyWriters } from '../inline-policy-claims.js';
import {
  inPlaceResolverRecords,
  isSchemaUpdate,
  recreateLostResolvers,
} from './replay-lost-resolvers.js';
import { restoreHeldInlinePolicies } from './replay-inline-policy-restore.js';
import {
  type CompletedOperation,
  type RollbackExecutorContext,
  type RollbackReplayResult,
  type FailedOperation,
} from './types.js';
import { ReplayResolvers } from './replay-secrets.js';
import { maskedUpdatesOf, warnOfMaskedValuesLeft } from './masked-values-left.js';
import { warnIfReaderBehind } from './readers-behind.js';
import {
  heldBehind,
  isLeftDependencyHold,
  LEFT_DEPENDENCY_SKIP_CAUSE,
  leftDependencyHold,
  orphanedReplacements,
  unrestoredAfter,
  unrestoredDependencyRefusal,
  type UnrestoredKind,
  type UnrestoredReplacements,
} from './unrestored-replacements.js';
import {
  leafReadsSecret,
  regeneratedSecretAddresses,
  revertRegeneratesSecret,
} from './regenerated-secrets.js';
import {
  partitionOps,
  classifyRollbackOp,
  markDeleteFirstBlocked,
  orphanedReaderRefs,
  renamedReverseReplacement,
  replaySteps,
  revertReferences,
} from './plan.js';
import { heldFailedSeeds, heldOrder, rollbackStarted, type SegmentHolds } from './segment-holds.js';
import { isReplacementOp } from './plan/classify.js';
import { warnOfUnmatchableMove } from './unmatchable-move-warning.js';
import { noteJournaledDeletedCopies, warnReaderOfDeletedCopy } from './delete-first-readers.js';
import { recordRollbackSkip, retainedSurvivorId, safe, shownLogicalId } from './messages.js';
import {
  forwardRevisionValues,
  leftNewCopies,
  noteLeftCopies,
  noteReversalMove,
  noteRevisionMove,
  readersToRepoint,
  readersLeftOnOldRevision,
  revertMayMoveRevision,
  noteHeldRecord,
  withRevisionReaderProperties,
  type RevisionMoves,
} from './revision-readers.js';
import {
  IN_PLACE_ACTIONS,
  noteEarlierReplayCopy,
  REVERSAL_ACTIONS,
  settleLostCopyRevert,
  settlesMismatchSkip,
  stringDependencies,
  warnListedReaders,
  type LateFailedOpsRun,
} from './replay-completed-settle.js';

export type { LateFailedOpsRun } from './replay-completed-settle.js';
import { replaySingle } from './replay-single.js';
import {
  newCopyKept,
  PendingReversalStamps,
  reversalFact,
  type RecordCopyDeleted,
  type RecordReversal,
} from './reversal-stamp.js';
import { noteRestoredMarkedCopy } from './replay-failed-skips.js';
import { ownRecord } from './replay-failed-checks.js';
import { replayRunOperations, replayRunView } from './replay-view.js';
import {
  copyDeletingSteps,
  listedCopyReaders,
  replacementNewCopies,
  reversalNewCopyFate,
} from './listed-copy-readers.js';
import { namesSameResource } from '../superseded-resources.js';
import { discardedNoEchoProducers } from './unrestorable-credential.js';
import { startedCredentialReaders } from './started-credential-readers.js';
import { credentialHoldFor, heldKeysOfUser, readHeldKeyOwnerIds } from './credential-hold.js';
import { noteHeldAccessKey } from '../stack-access-keys.js';
import { leftLiveNewCopies, type PendingNewCopy } from './left-live-new-copies.js';
import { copyDeletedStamps, seedMayBeLive } from './left-live-seed.js';
import { keptUntilCleanup } from './kept-until-cleanup.js';
export { replaySingle } from './replay-single.js';

/** `closing`: run by the caller once the replay settles, thrown or not. */
export async function replayRollbackUnbound(
  journaled: CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  stackName: string,
  ctx: RollbackExecutorContext,
  options: {
    orphanLogicalIds?: Set<string>;
    afterOp?: (logicalId: string) => Promise<void> | void;
    /** Whether the last `afterOp` save landed: an early moved-id cleanup waits for one that did. */
    stepSaved?: () => boolean;
    isInterrupted?: () => boolean;
    /** Call before `afterOp` saves, or a crash loses the only record of a live, billing resource. */
    onOrphan?: (record: StackOrphanRecord) => void;
    onRolledBackCreate?: (create: RolledBackCreate) => void;
    /**
     * A caller replaying more than once over one state bag must pass the same instance to every
     * call.
     */
    inlinePolicyWriters?: RollbackInlinePolicyWriters;
    failedOperations?: readonly FailedOperation[] | undefined;
    onSuperseded?: (entry: SupersededResourceRecord) => void;
    onSupersededSettled?: (entry: SupersededResourceRecord) => void;
    movedIdCleanups?: MovedIdCleanupQueue;
    /** As `segmentCleanupOptions` returns them: shared with the run's other queues. */
    leftLiveReaders?: LeftLiveReaders;
    supersededNaming?: (state: ResourceState) => SupersededResourceRecord[];
    revisionMoves?: RevisionMoves;
    reversalUpstreams?: readonly string[];
    heldReaders?: ReadonlySet<string>;
    /** Ops a newer record still reads (`segmentHolds`): never stepped, so still pending. */
    heldForNewer?: ReadonlySet<string>;
    /** The preflight's acting ops and later failed ops, which the run's closure holds as it does. */
    heldRun?: Pick<SegmentHolds, 'acting' | 'laterFailed' | 'inert' | 'sharesName'> | undefined;
    /** Every entry the run's saves list, loaded ones included, read live. */
    listedCopies?: () => readonly SupersededResourceRecord[];
    recordReversal?: RecordReversal | undefined;
    recordCopyDeleted?: RecordCopyDeleted | undefined;
    orphanedReaders?: ReadonlyMap<string, ReadonlySet<string>>;
    lateFailedOps?: {
      ops: readonly FailedOperation[];
      /** `unrestored`: a late op naming one's old copy is refused, not sent. */
      run: (
        ops: FailedOperation[],
        unrestored: UnrestoredReplacements
      ) => Promise<LateFailedOpsRun>;
      /** The completed operations an op waits for, where its dependencies do not say it. */
      awaits?: ReadonlyMap<FailedOperation, ReadonlySet<string>>;
    };
  } = {},
  closing: Array<() => Promise<void>> = []
): Promise<RollbackReplayResult> {
  const revisionMoves: RevisionMoves = options.revisionMoves ?? new Map();
  // Includes the automatic rollback's own listed copies, which it holds outside state.
  const movedView: ReplayMoves = replayRunView(
    revisionMoves,
    () => options.listedCopies?.() ?? [...(ctx.supersededResources ?? []), ...recordedSuperseded]
  );
  const operations = replayRunOperations(journaled, stateResources, movedView);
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

  // Entries this replay records: a kept rotated key's IAM user must outlive it.
  const recordedSuperseded: SupersededResourceRecord[] = [];
  const onSuperseded =
    options.onSuperseded === undefined
      ? undefined
      : (entry: SupersededResourceRecord): void => {
          recordedSuperseded.push(entry);
          options.onSuperseded!(entry);
        };
  // A nested child's segment without failed ops builds its queue here, from the run's lists.
  const movedIdCleanups =
    options.movedIdCleanups ?? newMovedIdCleanupQueue({ ...options, onSuperseded });
  movedIdCleanups.records = stateResources;
  seedMayBeLive(movedIdCleanups, stateResources, {
    completed: journaled,
    ...heldFailedSeeds(options.failedOperations, options.heldForNewer),
  });
  const copyStamps = copyDeletedStamps(movedIdCleanups, journaled, options.recordCopyDeleted);
  closing.push(copyStamps.close);
  const stamps = new PendingReversalStamps(options.recordReversal);
  // Every afterOp save of the replay may be the first landed one holding a reversal's restored record.
  const afterOp =
    options.afterOp === undefined || (!stamps.active && options.recordCopyDeleted === undefined)
      ? options.afterOp
      : async (logicalId: string): Promise<void> => {
          await options.afterOp!(logicalId);
          await stamps.flush();
          await copyStamps.write();
        };
  const cleanupScope = { stateResources, stackName, ctx, result, afterOp };
  const runCleanups = (deferWaiting = false): Promise<void> =>
    runMovedIdCleanups(movedIdCleanups, {
      ...cleanupScope,
      interrupted: result.interrupted || options.isInterrupted?.() === true,
      deferWaiting,
    });

  const sweepOnly = operations.length === 0 && (options.reversalUpstreams?.length ?? 0) > 0;
  if (operations.length === 0 && !sweepOnly) {
    ctx.logger.info('No completed operations to roll back.');
    await runCleanups();
    await restoreHeldInlinePolicies(inlinePolicyWriters, stateResources, stackName, ctx, result);
    return result;
  }

  // ONE resolver per replay: its secret cache is per instance, so one per op would refetch every
  // secret.
  const resolver = new ReplayResolvers(ctx.region);

  inlinePolicyWriters.notePending(operations);
  markDeleteFirstBlocked(operations, options.failedOperations);

  const { createOps } = partitionOps(operations);
  const createdInSegment = new Set(createOps.map((o) => o.logicalId));

  const stepArgs = [operations, stateResources, orphanLogicalIds, ctx.logger, movedView] as const;
  const order = heldOrder(options.heldForNewer, options.heldRun, stepArgs);
  // Nothing held: the count comes before any warning the order gives, as with no holds.
  if (!sweepOnly && !order.holding) rollbackStarted(ctx, stackName, operations, undefined);
  const steps = replaySteps(...stepArgs, order.onEdge);
  const heldForNewer = order.held();
  if (heldForNewer !== undefined) {
    result.heldForNewer = heldForNewer;
    result.heldForNewerWhy = order.why();
  }
  // A failed op only the run holds: its copy stays live, seeded as the failed pass seeds one.
  const newlyHeld = heldFailedSeeds(options.failedOperations, heldForNewer, options.heldForNewer);
  if (newlyHeld.failed.length > 0) seedMayBeLive(movedIdCleanups, stateResources, newlyHeld);
  if (!sweepOnly && order.holding) rollbackStarted(ctx, stackName, operations, heldForNewer);
  // Read before any op rewrites a record.
  const discardedProducers = discardedNoEchoProducers(operations, stateResources);
  const masked = maskedUpdatesOf(operations, ctx.forwardRecords ?? stateResources);
  const startedReaders = new Map<CompletedOperation, string[]>();
  const startedOf = (target: CompletedOperation): string[] => {
    let readers = startedReaders.get(target);
    if (readers === undefined) {
      readers = startedCredentialReaders(target, ctx.nestedChildRevert === true);
      startedReaders.set(target, readers);
    }
    return readers;
  };
  // Before any arm runs: whichever op later reaches the key's user, it is guarded.
  for (const op of operations) if (startedOf(op).length > 0) noteHeldAccessKey(op.physicalId!);
  const keyOwnerIds = await readHeldKeyOwnerIds(
    ctx,
    operations.filter((op) => startedOf(op).length > 0),
    stateResources
  );
  const pendingRegenerating = new Map(
    steps
      .filter((step) => step.op.changeType !== 'CREATE' && step.part !== 'delete-new')
      .map((step) => step.op)
      .filter((op) => revertRegeneratesSecret(op, stateResources))
      .map((op) => [op.logicalId, regeneratedSecretAddresses(op)] as const)
  );
  const pendingNewDeletes = new Map<CompletedOperation, PendingNewCopy>();
  const recreatedAhead = new Set<CompletedOperation>();
  const failedOps = new Set<CompletedOperation>();
  // A skipped restore generates nothing, now or on a re-run: only a failed one is worth waiting for.
  const failedReverts = new Set<CompletedOperation>();
  const unrestoredHere = (): string[] =>
    [...failedReverts]
      .filter((op) => revertRegeneratesSecret(op, stateResources))
      .flatMap((op) => [...regeneratedSecretAddresses(op)]);
  const supersededSkips = new Set<CompletedOperation>();
  const keptForReaders = new Set<CompletedOperation>();
  const settledSkips = new Set<CompletedOperation>();
  const settledLostIds = new Set<string>();
  const settledHeldIds = new Set<string>();
  // `--orphan`ed ops are never reverted, so they count as readers of every copy they name, from
  // the first step.
  const orphanedReaders = new Map(options.orphanedReaders ?? []);
  for (const [id, refs] of orphanedReaderRefs(operations, stateResources, orphanLogicalIds)) {
    orphanedReaders.set(id, new Set([...(orphanedReaders.get(id) ?? []), ...refs]));
  }
  // The old copies a replacement this replay reverses takes back: they predate this deploy's copies.
  const restoredRecords = restoredRecordsOf(operations);
  const keptCreates = new Set<string>();
  // A revert naming one's old copy is held (#9401). `--orphan` leaves the new copy from the start.
  const unrestoredCopies: Map<string, UnrestoredKind> = orphanedReplacements(
    operations,
    stateResources,
    orphanLogicalIds
  );
  const heldIds = new Set<string>();
  const heldRevert = (op: CompletedOperation): Error | undefined => {
    const held = heldBehind(op.previousState, op.logicalId, unrestoredCopies);
    if (held === undefined) return undefined;
    heldIds.add(op.logicalId);
    return held.failed.length > 0
      ? unrestoredDependencyRefusal(op.logicalId, held, ctx)
      : leftDependencyHold(op.logicalId, held, stackName, ctx);
  };
  // The copies' own dependencies as the replay starts: a failed op's record may be its old one.
  const copyDeps = new Map(
    [...copyDeletingSteps(steps, stateResources, orphanLogicalIds, movedView)].map(
      ([step, deps]) => [step.op.logicalId, deps]
    )
  );
  const newCopies = replacementNewCopies(operations, stateResources, orphanLogicalIds, movedView);
  noteJournaledDeletedCopies(operations, stateResources, orphanLogicalIds, movedView);
  /** The op each reversal of this run ran as, which its arms note the new copy's fate on. */
  const reversedAs = new Map<string, CompletedOperation>();
  const usedByFailedRevert = (target: CompletedOperation): boolean =>
    failedReadersOf(target).length > 0 || settledReadersOf(target).length > 0;
  /** The kept rotated keys an IAM user `target` creates or replaces owns, with the user noted. */
  function heldKeysOf(target: CompletedOperation): string[] {
    if (target.resourceType !== 'AWS::IAM::User') return [];
    const rows = [...recordedSuperseded, ...(ctx.supersededResources ?? [])];
    const held = heldKeysOfUser(rows, target.physicalId);
    for (const row of held) {
      row.heldForCredentialReaders!.user = {
        logicalId: target.logicalId,
        userName: target.physicalId!,
      };
    }
    return [...new Set(held.map((row) => row.logicalId))].sort();
  }
  /**
   * Excludes settled skips and `--orphan`ed ops, which would otherwise keep the segment on every
   * run.
   */
  function failedReadersOf(target: CompletedOperation): string[] {
    return readersAmong(
      target,
      (failed) => !settledSkips.has(failed) && !orphanedReaders.has(failed.logicalId)
    );
  }
  function settledReadersOf(target: CompletedOperation): string[] {
    return [
      ...new Set([
        ...readersAmong(target, (failed) => settledSkips.has(failed)),
        ...orphanedReadersOf(target),
        ...startedOf(target),
        ...heldKeysOf(target),
        ...listedReadersOf(target),
        ...keptCreatesOf(target),
        ...leftLive.of(target).leftLive,
        ...leftLive.of(target).attempting,
        // Unlisted moved-off ids the cleanup still deletes: only the deferred delete waits on them.
        ...leftLive.of(target).queued,
      ]),
    ].sort();
  }
  function listedReadersOf(target: CompletedOperation, onlyQueued = false): string[] {
    const listed = options.listedCopies?.() ?? [
      ...(ctx.supersededResources ?? []),
      ...recordedSuperseded,
    ];
    // A moved-off id this replay's cleanup still deletes is listed only until then.
    const queued = movedIdCleanups.pending.filter((p) => p.superseded !== undefined);
    const rows = onlyQueued
      ? listed.filter((row) => queued.some((p) => namesSameResource(p.sent, row.state)))
      : listed;
    return listedCopyReaders(target.logicalId, rows, stateResources, restoredRecords);
  }
  /** Resources this replay kept in state on the failed deploy's copy: what they read stays too. */
  function keptCreatesOf(target: CompletedOperation): string[] {
    return [...keptCreates]
      .filter(
        (id) =>
          id !== target.logicalId &&
          stateResources[id]?.dependencies?.includes(target.logicalId) === true
      )
      .sort();
  }
  function orphanedReadersOf(target: CompletedOperation): string[] {
    return [...orphanedReaders]
      .filter(([id, refs]) => id !== target.logicalId && refs.has(target.logicalId))
      .map(([id]) => id);
  }
  function newCopyReaders(target: CompletedOperation, peek = false): NewCopyReaders {
    const started = startedOf(target);
    // A started reader keeps the new key on every arm, recorded or refused: guard it at once.
    if (started.length > 0) noteHeldAccessKey(target.physicalId!);
    const heldKeys = heldKeysOf(target);
    const blocking = failedReadersOf(target);
    if (blocking.length > 0 && !peek) keptForReaders.add(target);
    const settled = settledReadersOf(target);
    const orphaned = new Set(orphanedReadersOf(target));
    return {
      blocking,
      settled,
      settledLost: settled.filter((id) => settledLostIds.has(id)),
      settledOrphaned: settled.filter((id) => orphaned.has(id)),
      settledStarted: started,
      settledHeldKeys: heldKeys,
      settledListed: listedReadersOf(target),
      settledListedQueued: [...listedReadersOf(target, true), ...leftLive.of(target).queued],
      settledKept: keptCreatesOf(target),
      settledLeftLive: leftLive.of(target).leftLive,
      settledAttempting: leftLive.of(target).attempting,
      failedCopies: blocking.filter((id) => copyDeps.get(id)?.includes(target.logicalId) === true),
      recordSuperseded: onSuperseded,
      keptUntilCleanup: (kept) => keptForCleanup.take(target, kept),
      credentialHold: () =>
        credentialHoldFor(
          started,
          [...operations, ...(options.failedOperations ?? [])],
          stateResources,
          keyOwnerIds.get(target.logicalId)
        ),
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
  const leftLive = leftLiveNewCopies({
    queue: movedIdCleanups,
    newCopies,
    settledReadersOf,
    failedReadersOf,
    listedReadersOf: (op) => listedReadersOf(op),
  });
  const keptForCleanup = keptUntilCleanup(movedIdCleanups, newCopyReaders, options.stepSaved);
  const pendingNewIds = new Set<string>();
  const runOp = async (op: CompletedOperation, deferral?: ReplayDeferral): Promise<void> => {
    const { failures: failuresBefore, skipped: skippedBefore } = stamps.begin(op, result);
    // Decide before the revert, which overwrites the record compared against.
    const regenerates = revertRegeneratesSecret(op, stateResources);
    const pendingRegeneration = pendingRegenerating.get(op.logicalId);
    pendingRegenerating.delete(op.logicalId);
    const oldText = JSON.stringify(op.previousState?.properties ?? {});
    const blockedBehind = (
      Array.isArray(op.previousState?.dependencies) ? op.previousState.dependencies : []
    ).find((id) => {
      const addresses = typeof id === 'string' ? pendingRegenerating.get(id) : undefined;
      return addresses !== undefined && leafReadsSecret(oldText, addresses);
    });
    if (op.changeType !== 'CREATE' && typeof blockedBehind === 'string') {
      ctx.logger.warn(
        safeMsg`Rollback restores ${shownLogicalId(op.logicalId)} before secret ${shownLogicalId(blockedBehind)}, whose restore generates a new value, so it may keep the value from before the deploy. Run ${proseQuoted(cdkdRemedy('cdkd drift', stackName, '--revert'))} after the rollback to restore it from the secret's current value.`
      );
    }
    // Read before the revert replaces the record.
    const forward = revertMayMoveRevision(op)
      ? forwardRevisionValues(op, stateResources)
      : undefined;
    const forwardRecord = Object.hasOwn(stateResources, op.logicalId)
      ? stateResources[op.logicalId]
      : undefined;
    const replayed = withRevisionReaderProperties(op, revisionMoves);
    // A postponed step wrote nothing: run none of the moves, re-points or secret notes for it.
    let postponed = false;
    const postpone = deferral?.postpone;
    const postponable: ReplayDeferral | undefined =
      deferral === undefined || postpone === undefined
        ? deferral
        : {
            ...deferral,
            postpone: () => {
              postponed = true;
              postpone();
            },
          };
    const action =
      op.changeType === 'UPDATE'
        ? classifyRollbackOp(replayed, stateResources, orphanLogicalIds, movedView)
        : '';
    const reverses = REVERSAL_ACTIONS.has(action);
    const newCopyFate =
      forwardRecord === undefined ? undefined : reversalNewCopyFate(op, forwardRecord, action);
    if (newCopyFate !== undefined) reversedAs.set(op.logicalId, replayed);
    noteEarlierReplayCopy(op, action, forwardRecord, stateResources, orphanLogicalIds, ctx);
    // Moves live only in memory, so a re-run must rebuild them.
    const reversedEarlier =
      action === 'skip-already-done' &&
      isReplacementOp(op) &&
      typeof forwardRecord?.physicalId === 'string' &&
      forwardRecord.physicalId !== op.previousState?.physicalId &&
      forwardRecord.physicalId !== op.physicalId;
    await replaySingle(
      replayed,
      stateResources,
      stackName,
      ctx,
      resolver,
      orphanLogicalIds,
      result,
      options.onOrphan,
      inlinePolicyWriters,
      // Note a move, and the restored record a reversal's stamp waits on, before the save.
      (revertMayMoveRevision(op) || newCopyFate !== undefined || IN_PLACE_ACTIONS.has(action)) &&
        afterOp !== undefined
        ? async (logicalId: string): Promise<void> => {
            if (logicalId === op.logicalId) {
              if (revertMayMoveRevision(op)) {
                noteRevisionMove(revisionMoves, op, stateResources, forward, forwardRecord);
              }
              const now = ownRecord(stateResources, op.logicalId);
              if (newCopyFate !== undefined && now !== undefined && now !== forwardRecord) {
                stamps.add(op, () =>
                  reversalFact(replayed, newCopyFate, retainedSurvivorId(forwardRecord!, op))
                );
              }
              stamps.addMaskedValuesLeft(op, replayed);
            }
            await afterOp(logicalId);
          }
        : afterOp,
      options.isInterrupted,
      createdInSegment,
      options.onRolledBackCreate,
      postponable,
      movedIdCleanups,
      (peek) => newCopyReaders(op, peek),
      movedView,
      (error) => {
        const settled = settleLostCopyRevert(
          op,
          action,
          error,
          replayed,
          stateResources,
          { ctx, stackName, result },
          operations
        );
        if (settled) settledLostIds.add(op.logicalId);
        else if (isLeftDependencyHold(error)) {
          ctx.logger.warn(error.message);
          recordRollbackSkip(
            { ctx, stackName, result, mask: (t) => t },
            op,
            LEFT_DEPENDENCY_SKIP_CAUSE
          );
          settledHeldIds.add(op.logicalId);
          keptCreates.add(op.logicalId);
          return true;
        } else if (settleHeldNewCopy(error, op, { ctx, stackName, result })) {
          settledHeldIds.add(op.logicalId);
          // Its new copy stays in state, as a kept created resource does: what it reads stays too.
          keptCreates.add(op.logicalId);
          return true;
        }
        return settled;
      },
      discardedProducers,
      () => heldRevert(op)
    );
    stamps.end(op);
    if (postponed) {
      if (pendingRegeneration !== undefined) {
        pendingRegenerating.set(op.logicalId, pendingRegeneration);
      }
      return;
    }
    if (result.failures > failuresBefore || result.skipped > skippedBefore) {
      failedOps.add(op);
      if (result.failures > failuresBefore) failedReverts.add(op);
      const after = Object.hasOwn(stateResources, op.logicalId)
        ? stateResources[op.logicalId]
        : undefined;
      const kind = unrestoredAfter(op, forwardRecord, after, result.failures > failuresBefore);
      if (kind !== undefined) unrestoredCopies.set(op.logicalId, kind);
      if (
        settledLostIds.has(op.logicalId) ||
        settledHeldIds.has(op.logicalId) ||
        settlesMismatchSkip(action, result.failures > failuresBefore, ctx, op)
      ) {
        supersededSkips.add(op);
        settledSkips.add(op);
      }
      if (keptForReaders.has(op)) supersededSkips.add(op);
      if (reverses && op.oldDeletedBeforeCreate === true) await repointReaders(op, undefined);
    } else {
      if (action === 'skip-already-done') {
        if (regenerates) noteRegeneratedSecrets(regeneratedSecretAddresses(op));
        else warnIfReaderBehind(op.logicalId, op.previousState, stackName, ctx);
        // The settle save of an earlier run's reversal may not have landed.
        if (op.reversal?.oldCopy === 'recreated') {
          await noteRestoredMarkedCopy(ctx, stackName, op.logicalId, forwardRecord);
        }
      } else if (regenerates) noteRegeneratedNow(regeneratedSecretAddresses(op));
      noteRevisionMove(revisionMoves, op, stateResources, forward, forwardRecord);
      if (reverses) await repointReaders(op, forwardRecord);
      else if (reversedEarlier && typeof op.physicalId === 'string') {
        await repointReaders(op, { ...forwardRecord, physicalId: op.physicalId });
      }
    }
    await sweepReaders();
  };
  const pendingOps = new Set(operations.map((o) => o.logicalId));
  const reversalUpstreams = new Set<string>(options.reversalUpstreams ?? []);
  const repointReaders = async (
    op: CompletedOperation,
    forwardRecord: ResourceState | undefined
  ): Promise<void> => {
    const moved = noteReversalMove(revisionMoves, op, stateResources, forwardRecord);
    // A held reversal, or one whose record stays on the new copy, re-created nothing.
    if (
      moved === 'unmatchable' &&
      !settledHeldIds.has(op.logicalId) &&
      !unrestoredCopies.has(op.logicalId)
    ) {
      const restored = (id: string): boolean =>
        operations.some((o) => o.logicalId === id && o.changeType === 'UPDATE') &&
        !orphanLogicalIds.has(id) &&
        ![...failedOps].some((failed) => failed.logicalId === id);
      warnOfUnmatchableMove(op, stateResources, restored, stackName, ctx.logger);
    }
    if (moved === 'none' || !revisionMoves.has(op.logicalId)) return;
    reversalUpstreams.add(op.logicalId);
  };
  const namedReaders = new Set<string>();
  const repointsSent = new Map<string, Set<string>>();
  const sweepReaders = async (): Promise<void> => {
    if (reversalUpstreams.size === 0) return;
    // Readers whose revert failed or was skipped are left for the re-run; moving them now would
    // record neither version.
    const leftForRerun = new Set([
      ...[...failedOps].filter((f) => !supersededSkips.has(f)).map((failed) => failed.logicalId),
      ...(options.heldReaders ?? []),
      ...(heldForNewer ?? []),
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
      const readerOp = readerRepointOp(logicalId, record);
      noteHeldRecord(readerOp, stateResources[logicalId]);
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
        afterOp,
        options.isInterrupted,
        createdInSegment,
        options.onRolledBackCreate,
        undefined,
        movedIdCleanups,
        undefined,
        // A reader on a copy only an earlier run re-created skips like any op (#9741).
        movedView
      );
      if (result.failures > failuresBefore || result.skipped > skippedBefore) {
        failedOps.add(readerOp);
      }
    }
  };
  const lateQueue = (options.lateFailedOps?.ops ?? []).filter(
    (f) => !heldForNewer?.has(f.logicalId)
  );
  const opIds = new Set(operations.map((o) => o.logicalId));
  // A split reversal's `recreate` part may defer to `delete-new`, so having started is not having
  // run.
  const reversalRan = new Set<string>();
  const runReadyLate = async (all: boolean): Promise<void> => {
    if (lateQueue.length === 0 || options.lateFailedOps === undefined) return;
    const reads = (f: FailedOperation, addresses: Iterable<string>): boolean =>
      leafReadsSecret(JSON.stringify(f.previousState?.properties ?? {}), new Set(addresses));
    const waiting = [...pendingRegenerating.values()].flatMap((a) => [...a]);
    const unrestored = [...unrestoredSecretsSoFar(), ...unrestoredHere()];
    const ready = lateQueue.filter(
      (f) =>
        !reads(f, unrestored) &&
        (all ||
          (!reads(f, waiting) &&
            // Its own dependencies too: their outcome decides whether it is held (#9401).
            [
              ...(options.lateFailedOps?.awaits?.get(f) ?? []),
              ...stringDependencies(f.previousState?.dependencies),
            ].every((id) => !opIds.has(id) || reversalRan.has(id))))
    );
    if (all) {
      for (const f of lateQueue.filter((op) => !ready.includes(op))) {
        ctx.logger.warn(
          safeMsg`Rollback: ${shownLogicalId(f.logicalId)}${options.lateFailedOps?.awaits?.has(f) ? ' is not reverted' : ', which the failed deploy had deleted, is not re-created'} until the secret it reads is restored, which generates a new value. Run the rollback again once the secret's failure above is fixed, or pass --orphan with the logical id of the secret to leave the secret as it is.`
        );
        // Counted, so the caller keeps the journal entry that re-creates it.
        result.failures++;
      }
    }
    if (ready.length === 0) return;
    for (const f of ready) lateQueue.splice(lateQueue.indexOf(f), 1);
    ctx.logger.debug(
      safeMsg`  Rollback: replaying ${ready.map((f) => safe(f.logicalId)).join(', ')} after the reversal of what ${ready.length === 1 ? 'it names' : 'they name'}`
    );
    const ran = await options.lateFailedOps.run(ready, new Map(unrestoredCopies));
    for (const id of ran.movedUpstreams) reversalUpstreams.add(id);
    if (ran.interrupted) result.interrupted = true;
  };
  const early = readyMovedIdCleanups(movedIdCleanups, {
    ...cleanupScope,
    stepSaved: options.stepSaved,
    isInterrupted: () => result.interrupted || options.isInterrupted?.() === true,
    steps: steps.map(({ op }) => op),
    alsoUnreplayed: () => [...lateQueue, ...(options.failedOperations ?? [])],
  });
  for (const { op, part } of steps) {
    if (options.isInterrupted?.()) {
      result.interrupted = true;
      break;
    }
    if (heldForNewer?.has(op.logicalId) === true) continue;
    await runReadyLate(false);
    if (result.interrupted) break;
    await sweepReaders();
    if (result.interrupted) break;
    await early.beforeStep();
    if (options.isInterrupted?.()) {
      result.interrupted = true;
      break;
    }
    early.stepDone(op);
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
        afterOp,
        options.isInterrupted,
        createdInSegment,
        options.onRolledBackCreate,
        undefined,
        movedIdCleanups,
        (peek) => newCopyReaders(op, peek),
        // Its orphan-retain notes the id it lets go as known (#9435).
        movedView
      );
      if (result.failures > failuresBefore || result.skipped > skippedBefore) failedOps.add(op);
      else if (
        typeof op.physicalId === 'string' &&
        Object.hasOwn(stateResources, op.logicalId) &&
        stateResources[op.logicalId]?.physicalId === op.physicalId
      ) {
        keptCreates.add(op.logicalId);
      }
      continue;
    }
    if (part === 'recreate') {
      if (
        !renamedReverseReplacement(
          op,
          stateResources,
          orphanLogicalIds,
          pendingNewIds,
          undefined,
          movedView
        )
      ) {
        continue;
      }
      recreatedAhead.add(op);
      const newId = stateResources[op.logicalId]?.physicalId;
      let postponed = false;
      await runOp(op, {
        postpone: () => {
          postponed = true;
        },
        defer: (finish, keep, keepUnlisted) => {
          pendingNewDeletes.set(op, {
            finish: async () => {
              const gone = await finish();
              if (typeof newId === 'string') pendingNewIds.delete(newId);
              return gone;
            },
            keep,
            keepUnlisted,
          });
          if (keep === undefined) leftLive.track(op);
          if (typeof newId === 'string') pendingNewIds.add(newId);
        },
        onSuperseded,
        onSupersededSettled: options.onSupersededSettled,
      });
      if (postponed) {
        recreatedAhead.delete(op);
        continue;
      }
      reversalRan.add(op.logicalId);
      continue;
    }
    if (part === 'delete-new' && recreatedAhead.has(op)) {
      const pending = pendingNewDeletes.get(op);
      pendingNewDeletes.delete(op);
      if (pending !== undefined && leftLive.queuedOnly(op)) {
        leftLive.wait(op, pending);
      } else if (pending?.keep !== undefined && usedByFailedRevert(op)) {
        const readers = newCopyReaders(op, true);
        const orphaned = readers.settledOrphaned ?? [];
        const kept = [
          ...(readers.settledStarted ?? []),
          ...(readers.settledHeldKeys ?? []),
          ...(readers.settledListed ?? []),
          ...(readers.settledKept ?? []),
          ...(readers.settledLeftLive ?? []),
          ...(readers.settledAttempting ?? []),
        ];
        await pending.keep(
          orphaned.length > 0
            ? safeMsg`${orphaned.map(shownLogicalId).join(', ')}, left at the failed deploy's configuration by --orphan, still ${orphaned.length === 1 ? 'uses' : 'use'} it`
            : kept.length > 0
              ? safeMsg`${readers.settled.map(shownLogicalId).join(', ')}, ${settledReadersWhy(readers)}, still ${readers.settled.length === 1 ? 'uses' : 'use'} it`
              : 'a resource that references it did not revert',
          readers.credentialHold?.()
        );
      } else if (pending !== undefined) {
        if (pending.keep !== undefined || !(await leftLive.holdOrWait(op, pending))) {
          await leftLive.finish(op, pending);
        }
      }
      continue;
    }
    await runOp(op);
    reversalRan.add(op.logicalId);
  }
  // Set it here too: with every step done, nothing else tells the caller to keep the journal.
  if (lateQueue.length > 0 && options.isInterrupted?.()) result.interrupted = true;
  if (!result.interrupted) await runReadyLate(true);
  if (!result.interrupted) await sweepReaders();
  // A re-run reads this op as done and would never delete the pending new copy: record it as
  // superseded or delete it now.
  for (const [op, pending] of pendingNewDeletes) {
    if (pending.keep !== undefined) {
      await pending.keep(
        'the rollback was interrupted',
        newCopyReaders(op, true).credentialHold?.()
      );
    } else if (!(await leftLive.holdOrWait(op, pending))) {
      await leftLive.finish(op, pending);
      // A reader the interrupt left unrun still names the copy no entry could keep.
      for (const id of [...pendingOps].sort()) {
        if (stateResources[id]?.dependencies?.includes(op.logicalId) !== true) continue;
        if (warnReaderOfDeletedCopy(id, stateResources, ctx.logger, ctx, stackName)) {
          result.warnings++;
        }
      }
    }
  }
  pendingNewDeletes.clear();

  // An id only waiting copies read is decided once they are.
  await runCleanups(true);
  const interruptedNow = (): boolean => (result.interrupted ||= options.isInterrupted?.() === true);
  // A Ctrl-C during the last waiting delete holds the cleanup below.
  if (await leftLive.settle(interruptedNow)) interruptedNow();
  await keptForCleanup.settle(interruptedNow, runCleanups);
  // A new copy's delete or keep after the last step save.
  await stamps.flush();
  await copyStamps.write();

  // `recordedSuperseded` keeps entries a cleanup settled: only the saves' live list answers here.
  const keptHere = [...reversedAs].filter(([, ran]) => newCopyKept(ran)).map(([id]) => id);
  for (const id of keptHere) newCopies.delete(id);
  warnListedReaders(operations, newCopies, options.listedCopies?.() ?? [], cleanupScope);

  warnOfMaskedValuesLeft(operations, masked, stateResources, ctx);

  // Must run even when interrupted.
  await restoreHeldInlinePolicies(inlinePolicyWriters, stateResources, stackName, ctx, result);

  // A held resolver is never re-created from the old record it was held off.
  const failedResolvers = inPlaceResolverRecords(
    [...failedOps].filter((op) => !heldIds.has(op.logicalId))
  );
  const unrestoredSecrets = new Set(unrestoredHere());
  await recreateLostResolvers({
    revertedSchemas: operations.filter(
      (op) =>
        isSchemaUpdate(op) &&
        reversalRan.has(op.logicalId) &&
        !failedOps.has(op) &&
        !orphanLogicalIds.has(op.logicalId)
    ),
    leftAlone: new Set([
      ...orphanLogicalIds,
      ...(heldForNewer ?? []),
      ...[...failedOps].map((op) => op.logicalId).filter((id) => !failedResolvers.has(id)),
    ]),
    leaveNestedStacks: new Set([...orphanLogicalIds, ...(heldForNewer ?? [])]),
    previousRecords: failedResolvers,
    unrestoredSecrets,
    stateResources,
    stackName,
    ctx,
    result,
    options: { ...options, revisionMoves, movedIdCleanups },
  });

  if (revisionMoves.size > 0) {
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
    ctx.logger.info(
      result.interrupted
        ? 'Rollback interrupted before it tried every operation.'
        : 'Rollback completed. Some resources may remain if deletion failed.'
    );
    ctx.recordEvent?.({ eventType: 'ROLLBACK_FINISHED', stackName });
  }
  if (unrestoredSecrets.size > 0) result.unrestoredSecrets = unrestoredSecrets;
  if (unrestoredCopies.size > 0) result.unrestoredReplacements = new Map(unrestoredCopies);
  noteLeftCopies(
    revisionMoves,
    leftNewCopies(operations, stateResources, (op) => failedOps.has(op as CompletedOperation))
  );
  return result;
}
