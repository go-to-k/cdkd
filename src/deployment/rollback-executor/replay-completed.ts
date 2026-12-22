import type { ReplayMoves } from './plan/classify.js';
import { safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { type RolledBackCreate } from '../../state/name-generation.js';
import { type NewCopyReaders, type ReplayDeferral, settledReadersWhy } from './replay-scope.js';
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
  markDeleteFirstBlocked,
  orphanedReaderRefs,
  renamedReverseReplacement,
  replaySteps,
  readerReferences,
  revertReferences,
} from './plan.js';
import { isReplacementOp, withRecreatedId } from './plan/classify.js';
import { safe, shownLogicalId } from './messages.js';
import {
  forwardRevisionValues,
  noteReversalMove,
  noteRevisionMove,
  readersToRepoint,
  readersLeftOnOldRevision,
  replayMovesOf,
  revertMayMoveRevision,
  withRevisionReaderProperties,
  type RevisionMoves,
} from './revision-readers.js';
import {
  noteEarlierReplayCopy,
  settleLostCopyRevert,
  stringDependencies,
  type LateFailedOpsRun,
} from './replay-completed-settle.js';

export type { LateFailedOpsRun } from './replay-completed-settle.js';
import { replaySingle } from './replay-single.js';
import { discardedNoEchoProducers } from './unrestorable-credential.js';
import {
  failedUpdateMayLand,
  landedCredentialReaders,
  type LandedReaderVerdict,
} from './landed-credential-readers.js';
import { credentialHoldFor } from './credential-hold.js';
import { createOnlyCredentialAttributesOf } from '../../provisioning/create-only-credential-attributes.js';
import type { HeldCredentialReaders } from '../../types/state.js';
export { replaySingle } from './replay-single.js';

export async function replayRollbackUnbound(
  journaled: CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  stackName: string,
  ctx: RollbackExecutorContext,
  options: {
    orphanLogicalIds?: Set<string>;
    afterOp?: (logicalId: string) => Promise<void> | void;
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
    /** A failed UPDATE whose call or keys may still be moving: its live read proves nothing yet. */
    failedUpdateUnsettled?: ((logicalId: string) => boolean) | undefined;
    onSuperseded?: (entry: SupersededResourceRecord) => void;
    onSupersededSettled?: (entry: SupersededResourceRecord) => void;
    movedIdCleanups?: MovedIdCleanupQueue;
    revisionMoves?: RevisionMoves;
    reversalUpstreams?: readonly string[];
    heldReaders?: ReadonlySet<string>;
    orphanedReaders?: ReadonlyMap<string, ReadonlySet<string>>;
    lateFailedOps?: {
      ops: readonly FailedOperation[];
      run: (ops: FailedOperation[]) => Promise<LateFailedOpsRun>;
    };
  } = {}
): Promise<RollbackReplayResult> {
  const revisionMoves: RevisionMoves = options.revisionMoves ?? new Map();
  const movedView: ReplayMoves = replayMovesOf(revisionMoves);
  const operations = journaled.map((op) => withRecreatedId(op, stateResources, movedView));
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

  const sweepOnly = operations.length === 0 && (options.reversalUpstreams?.length ?? 0) > 0;
  if (operations.length === 0 && !sweepOnly) {
    ctx.logger.info('No completed operations to roll back.');
    await runCleanups();
    await restoreHeldInlinePolicies(inlinePolicyWriters, stateResources, stackName, ctx, result);
    return result;
  }

  if (!sweepOnly) {
    ctx.logger.info(`Rolling back ${operations.length} completed operation(s)...`);
    ctx.recordEvent?.({ eventType: 'ROLLBACK_STARTED', stackName });
  }

  // ONE resolver per replay: its secret cache is per instance, so one per op would refetch every
  // secret.
  const resolver = new ReplayResolvers(ctx.region);

  inlinePolicyWriters.notePending(operations);
  markDeleteFirstBlocked(operations, options.failedOperations);

  const { createOps } = partitionOps(operations);
  const createdInSegment = new Set(createOps.map((o) => o.logicalId));

  const steps = replaySteps(operations, stateResources, orphanLogicalIds, ctx.logger);
  // Read before any op rewrites a record.
  const discardedProducers = discardedNoEchoProducers(operations, stateResources);
  // Read before any step deletes a rotated credential's new copy; a failed reader holding it (or
  // not proven not to) is a settled reader that keeps the copy.
  const landedReaders = await landedCredentialReaders(
    operations,
    options.failedOperations,
    ctx,
    options.failedUpdateUnsettled,
    stateResources
  );
  const regenerated = new Map<string, Set<string>>();
  const pendingRegenerating = new Map(
    steps
      .filter((step) => step.op.changeType !== 'CREATE' && step.part !== 'delete-new')
      .map((step) => step.op)
      .filter((op) => revertRegeneratesSecret(op, stateResources))
      .map((op) => [op.logicalId, regeneratedSecretAddresses(op)] as const)
  );
  const pendingNewDeletes = new Map<
    CompletedOperation,
    {
      finish: (finalReaders?: () => HeldCredentialReaders | undefined) => Promise<void>;
      keep:
        | ((reason: string, held?: HeldCredentialReaders, final?: boolean) => Promise<void>)
        | undefined;
    }
  >();
  const recreatedAhead = new Set<CompletedOperation>();
  const failedOps = new Set<CompletedOperation>();
  const supersededSkips = new Set<CompletedOperation>();
  const keptForReaders = new Set<CompletedOperation>();
  const settledSkips = new Set<CompletedOperation>();
  const settledLostIds = new Set<string>();
  // `--orphan`ed ops are never reverted, so they count as readers of every copy they name, from
  // the first step.
  const orphanedReaders = new Map(options.orphanedReaders ?? []);
  for (const [id, refs] of orphanedReaderRefs(operations, stateResources, orphanLogicalIds)) {
    orphanedReaders.set(id, new Set([...(orphanedReaders.get(id) ?? []), ...refs]));
  }
  const usedByFailedRevert = (target: CompletedOperation): boolean =>
    failedReadersOf(target).length > 0 || settledReadersOf(target).length > 0;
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
        ...(landedReaders.get(target.logicalId)?.keys() ?? []),
      ]),
    ].sort();
  }
  function landedReadersOf(target: CompletedOperation, verdict: LandedReaderVerdict): string[] {
    return [...(landedReaders.get(target.logicalId) ?? [])]
      .filter(([, v]) => v === verdict)
      .map(([id]) => id)
      .sort();
  }
  function orphanedReadersOf(target: CompletedOperation): string[] {
    return [...orphanedReaders]
      .filter(([id, refs]) => id !== target.logicalId && refs.has(target.logicalId))
      .map(([id]) => id);
  }
  /** The completed ops `include` admits whose records still name `target`. */
  function readersOf(
    target: CompletedOperation,
    include: (other: CompletedOperation) => boolean
  ): string[] {
    return operations
      .filter(
        (other) =>
          other !== target &&
          include(other) &&
          readerReferences(other, stateResources).has(target.logicalId)
      )
      .map((other) => other.logicalId);
  }
  function newCopyReaders(target: CompletedOperation, peek = false): NewCopyReaders {
    const blocking = failedReadersOf(target);
    if (blocking.length > 0 && !peek) keptForReaders.add(target);
    const settled = settledReadersOf(target);
    const orphaned = new Set(orphanedReadersOf(target));
    return {
      blocking,
      settled,
      settledLost: settled.filter((id) => settledLostIds.has(id)),
      settledOrphaned: settled.filter((id) => orphaned.has(id)),
      settledLanded: landedReadersOf(target, 'landed'),
      settledUnconfirmed: landedReadersOf(target, 'unconfirmed'),
      recordSuperseded: options.onSuperseded,
      unreverted: () => readersOf(target, (other) => !reversalRan.has(other.logicalId)),
      // A blocking reader's revert may never run: it holds the copy like a settled one.
      credentialHold: (extra) =>
        createOnlyCredentialAttributesOf(target.resourceType).length === 0
          ? undefined
          : credentialHoldFor(
              target,
              [...new Set([...blocking, ...settled, ...(extra?.() ?? [])])].sort(),
              options.failedOperations,
              stateResources,
              {
                unconfirmed: new Set(landedReadersOf(target, 'unconfirmed')),
                mayStillApply: (failed) =>
                  failedUpdateMayLand(failed, options.failedUpdateUnsettled, stateResources),
                completed: operations,
              }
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
              readerReferences(failed, stateResources).has(target.logicalId)
          )
          .map((failed) => failed.logicalId)
      ),
    ].sort();
  }
  const pendingNewIds = new Set<string>();
  const runOp = async (op: CompletedOperation, deferral?: ReplayDeferral): Promise<void> => {
    const failuresBefore = result.failures;
    const skippedBefore = result.skipped;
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
    const readsRegenerated = new Set<string>();
    for (const id of revertReferences(op, stateResources)) {
      for (const address of regenerated.get(id) ?? []) readsRegenerated.add(address);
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
      readsRegenerated.size === 0 ? resolver : new ReplayResolvers(ctx.region, readsRegenerated),
      orphanLogicalIds,
      result,
      options.onOrphan,
      inlinePolicyWriters,
      // Note a move before the save that follows the revert.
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
        return settled;
      },
      discardedProducers
    );
    if (postponed) {
      if (pendingRegeneration !== undefined) {
        pendingRegenerating.set(op.logicalId, pendingRegeneration);
      }
      return;
    }
    if (result.failures > failuresBefore || result.skipped > skippedBefore) {
      failedOps.add(op);
      if (settledLostIds.has(op.logicalId)) {
        supersededSkips.add(op);
        settledSkips.add(op);
      }
      if (action === 'skip-mismatch' && result.failures === failuresBefore) {
        supersededSkips.add(op);
        settledSkips.add(op);
        ctx.logger.debug(
          safeMsg`  Rollback: ${safe(op.logicalId)}'s readers are swept: a later attempt owns its record`
        );
      }
      if (keptForReaders.has(op)) supersededSkips.add(op);
      if (reverses && op.oldDeletedBeforeCreate === true) await repointReaders(op, undefined);
    } else {
      if (regenerates) regenerated.set(op.logicalId, regeneratedSecretAddresses(op));
      noteRevisionMove(revisionMoves, op, stateResources, forward);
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
  const namedReaders = new Set<string>();
  const repointsSent = new Map<string, Set<string>>();
  const sweepReaders = async (): Promise<void> => {
    if (reversalUpstreams.size === 0) return;
    // Readers whose revert failed or was skipped are left for the re-run; moving them now would
    // record neither version.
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
  const lateQueue = [...(options.lateFailedOps?.ops ?? [])];
  const opIds = new Set(operations.map((o) => o.logicalId));
  // A split reversal's `recreate` part may defer to `delete-new`, so having started is not having
  // run.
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
        (peek) => newCopyReaders(op, peek)
      );
      if (result.failures > failuresBefore || result.skipped > skippedBefore) failedOps.add(op);
      continue;
    }
    if (part === 'recreate') {
      if (!renamedReverseReplacement(op, stateResources, orphanLogicalIds, pendingNewIds)) continue;
      recreatedAhead.add(op);
      const newId = stateResources[op.logicalId]?.physicalId;
      let postponed = false;
      await runOp(op, {
        postpone: () => {
          postponed = true;
        },
        defer: (finish, keep) => {
          pendingNewDeletes.set(op, {
            finish: async (finalReaders) => {
              await finish(finalReaders);
              if (typeof newId === 'string') pendingNewIds.delete(newId);
            },
            keep,
          });
          if (typeof newId === 'string') pendingNewIds.add(newId);
        },
        onSuperseded: options.onSuperseded,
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
      if (pending?.keep !== undefined && usedByFailedRevert(op)) {
        const readers = newCopyReaders(op, true);
        const orphaned = readers.settledOrphaned ?? [];
        const credential = [
          ...(readers.settledLanded ?? []),
          ...(readers.settledUnconfirmed ?? []),
        ];
        await pending.keep(
          orphaned.length > 0
            ? safeMsg`${orphaned.map(shownLogicalId).join(', ')}, left at the failed deploy's configuration by --orphan, still ${orphaned.length === 1 ? 'uses' : 'use'} it`
            : credential.length > 0 && readers.blocking.length === 0
              ? safeMsg`${readers.settled.map(shownLogicalId).join(', ')}, ${settledReadersWhy(readers)}, still ${readers.settled.length === 1 ? 'uses' : 'use'} it`
              : 'a resource that references it did not revert',
          readers.credentialHold?.(),
          true
        );
      } else {
        await pending?.finish(() => newCopyReaders(op, true).credentialHold?.());
      }
      continue;
    }
    await runOp(op);
    reversalRan.add(op.logicalId);
  }
  if (!result.interrupted && !options.isInterrupted?.()) await runReadyLate(true);
  if (!result.interrupted) await sweepReaders();
  // A re-run reads this op as done and would never delete the pending new copy: record it as
  // superseded or delete it now.
  for (const [op, pending] of pendingNewDeletes) {
    if (pending.keep !== undefined) {
      // Any op whose revert has not run may still read the new copy.
      await pending.keep(
        'the rollback was interrupted',
        newCopyReaders(op, true).credentialHold?.(() => readersOf(op, () => true)),
        true
      );
    } else await pending.finish();
  }
  pendingNewDeletes.clear();

  await runCleanups();

  // Must run even when interrupted.
  await restoreHeldInlinePolicies(inlinePolicyWriters, stateResources, stackName, ctx, result);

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
    ctx.logger.info('Rollback completed. Some resources may remain if deletion failed.');
    ctx.recordEvent?.({ eventType: 'ROLLBACK_FINISHED', stackName });
  }
  if (regenerated.size > 0) result.regeneratedSecrets = regenerated;
  return result;
}

const REVERSAL_ACTIONS: ReadonlySet<string> = new Set([
  'reverse-replacement',
  'reverse-replacement-readopt',
]);
