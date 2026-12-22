/**
 * The automatic rollback of a failed deploy (`performRollback`).
 * Split out of `deploy-engine/rollback.ts` (go-to-k/cdkd#5835), which
 * re-exports what it exported.
 */
import {
  attemptUsesCompletedCreate,
  readsRegeneratingSecret,
} from '../../rollback-executor/regenerated-secrets.js';
import {
  failedOpsAfterCompleted,
  heldFromSweep,
  recreatesDeletedOld,
  seedsDeleteFirstGuard,
} from '../../rollback-executor/plan.js';
import type { RevisionMoves } from '../../rollback-executor/revision-readers.js';
import type { LateFailedOpsRun } from '../../rollback-executor/replay-completed.js';
import { snapshotSurvivorIdentities } from '../../rollback-executor/replaced-survivor.js';
import type { RolledBackCreate } from '../../../state/name-generation.js';
import type {
  ResourceState,
  StackOrphanRecord,
  StackState,
  SupersededResourceRecord,
} from '../../../types/state.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import { recoveryCommandFlags } from '../../../state/lock-contention-message.js';
import { type SettledNestedRows, withNestedRevertRun } from '../../nested-child-journal.js';
import {
  type CompletedOperation,
  type FailedOperation,
  type FailedOpReplayResult,
  demoteSupersededOrphans,
  isJournaledOrphan,
  replacementNeverSwapped,
  replayFailedOperations,
  replayRollback,
} from '../../rollback-executor.js';
import { RollbackInlinePolicyWriters } from '../../inline-policy-claims.js';
import { segmentCleanupOptions } from '../../rollback-executor/replay-moved-id-cleanup.js';
import { dropHeldSuperseded } from '../../superseded-resources.js';
import { withPrintingSecrets } from '../../resource-secrets-scope.js';
import { completedReplayEntries } from '../../secret-name-needles.js';
import type { ForeignHolding } from '../../rollback-executor/journaled-orphans.js';
import type { RollbackDeps } from './deps.js';
import { replayPrintingBag } from './printing-bag.js';
import type { UnsettledRevertHooks } from './unsettled-revert.js';
import { revertUnsettledFailedUpdates } from './unsettled-revert.js';
import { rollbackExecutorContext } from './context.js';
import { outsideEnclosingDeadlines } from '../../resource-deadline.js';

/**
 * What the automatic rollback hands `execute/rollback-after-failure.ts`.
 * Named so `scripts/gen-rollback-outcomes.ts` can require a line for each
 * field (go-to-k/cdkd#7313): a new field is how a new outcome reaches the
 * journal decision.
 */
export interface PerformRollbackResult {
  failures: number;
  warnings: number;
  /**
   * go-to-k/cdkd#3338: the ops THIS replay declined and left unreverted. The
   * caller keeps the journal segment when non-zero. A nested child's skips
   * are not counted here: they already keep the child's own segments (its
   * row is not settled).
   */
  skipped: number;
  /**
   * The user's Ctrl-C stopped the replay part-way: the caller keeps the
   * journal segment, which `cdkd rollback` resumes.
   */
  interrupted: boolean;
  orphaned: StackOrphanRecord[];
  /** go-to-k/cdkd#5064: the CREATEs it took back, whose generations retire. */
  rolledBackCreates: RolledBackCreate[];
  /**
   * go-to-k/cdkd#5064: the new copies a renamed reversal left in AWS (a
   * deferred delete that failed, or one kept for a dependent that did not
   * revert), which the caller's post-rollback save records as superseded.
   */
  superseded: SupersededResourceRecord[];
  /**
   * Issue #3754: the nested-stack rows whose child replay COMPLETED (no
   * failure, no skip), with the grandchildren each completed. A row the
   * replay skipped never reached the provider, so it is not among them.
   */
  settledNested: SettledNestedRows;
  /**
   * The failed operations a later `cdkd rollback --revert-failed` still
   * needs: every one but the proven orphans this rollback handled
   * (go-to-k/cdkd#4584). The clean-rollback settle records these.
   */
  remainingFailedOps: FailedOperation[];
  /** go-to-k/cdkd#7292: the revisions the completed-op replay moved (`RollbackReplayResult`). */
  revisionMoves?: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

/**
 * Perform best-effort rollback of completed operations (issue #1183:
 * extracted into `rollback-executor.ts` so the standalone `cdkd rollback`
 * command drives identical semantics). Thin wrapper that builds the
 * executor context from the engine's collaborators and delegates.
 */
export async function performRollback(
  ...args: Parameters<typeof performRollbackBody>
): Promise<PerformRollbackResult> {
  // go-to-k/cdkd#8836: a rollback is not part of the operation a per-resource
  // deadline timed out. A nested child's rollback runs inside its parent row's
  // deadline, which stops the retry loops that ask it once it fired; the
  // rollback's deletes and reverts must keep their own retries.
  return outsideEnclosingDeadlines(() => performRollbackBody(...args));
}

async function performRollbackBody(
  deps: RollbackDeps,
  completedOperations: CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  stackName: string,
  /**
   * The PRE-deploy state record, threaded in for issue #2057's
   * `importedProducerRegions`. Taken as a parameter rather than read off a
   * field because `currentState` is a local of `executeDeployment`, whose
   * automatic-rollback arm is this function's only caller.
   */
  previousState: StackState,
  /**
   * The attempt's failed operations. Only its journaled proven
   * failed-CREATE orphans are replayed (go-to-k/cdkd#4584): the rest stay
   * opt-in through `cdkd rollback --revert-failed`.
   */
  failedOperations: readonly FailedOperation[] = [],
  /**
   * The pre-deploy rollback-orphan records, read by the caller below the
   * deploy flow's orphans guard: one holding an orphan's id may own it.
   */
  priorOrphans: readonly StackOrphanRecord[] = [],
  /** go-to-k/cdkd#5505: the engine's side of {@link revertUnsettledFailedUpdates}. */
  unsettledRevert?: UnsettledRevertHooks
): Promise<PerformRollbackResult> {
  // go-to-k/cdkd#7441: a record this replay restores is the previous
  // generation; a revert that fails leaves the forward record, still marked
  // as this deploy's write, which the save keeps positioning.
  for (const op of completedOperations) deps.secretsRun().previousGenerationIds.add(op.logicalId);
  // go-to-k/cdkd#4584: CloudFormation parity — a CREATE whose provider proved
  // it made the resource before failing is deleted by the rollback, per its
  // journaled DeletionPolicy, exactly as `--revert-failed` would. Replayed on
  // COPIES: the supersede pass below rewrites the flag, and the originals are
  // what the journal records. Only this attempt's segment can supersede its
  // own orphans (no newer one exists), so the pass reads the pre-deploy
  // rollback-orphan records alone (`priorOrphans`).
  const orphanIndexes: number[] = [];
  const orphanOps: FailedOperation[] = [];
  // go-to-k/cdkd#4604: with them, the failed UPDATE of a replacement whose
  // orphan is among them. It settles as a no-op (the old resource was never
  // written to), and it must not outlive its orphan's entry in the journal:
  // without it, a later `--revert-failed` would force-revert the old resource.
  // go-to-k/cdkd#6958: and the failed UPDATE whose replacement deleted the
  // old resource first: the replay re-creates it (after its orphan, if any),
  // as CloudFormation's rollback; of any type since go-to-k/cdkd#7340.
  failedOperations.forEach((op, i) => {
    if (
      !isJournaledOrphan(op) &&
      !(op.changeType === 'UPDATE' && replacementNeverSwapped(op, failedOperations)) &&
      !recreatesDeletedOld(op)
    ) {
      return;
    }
    orphanIndexes.push(i);
    orphanOps.push({ ...op });
  });
  demoteSupersededOrphans(
    [{ operations: completedOperations, failedOperations: orphanOps }],
    priorOrphans
  );
  // go-to-k/cdkd#4705: a create may have been handed a resource that existed
  // under its generated name, which only the SAME stack name deployed under
  // another state prefix shares. So each delete asks the cross-prefix holder
  // alone (memoized, run only when something is to be deleted). Not the
  // same-prefix scan the settle runs: another stack there has other generated
  // names, and that scan fails closed on any unreadable record, which would
  // turn every rollback in the prefix into keep-everything.
  const crossPrefixHolder = deps.options.crossPrefixHolder;
  let crossPrefixAnswer: Promise<ForeignHolding> | undefined;
  // go-to-k/cdkd#5064: a renamed reversal's new copy still to delete; the one
  // save on this path is the caller's, which records what is left here.
  const supersededHost: Pick<StackState, 'supersededResources'> = {};
  const ctx = {
    ...rollbackExecutorContext(deps, previousState, stackName),
    // go-to-k/cdkd#8832: the automatic rollback's live records are this
    // deploy's own, in memory.
    liveRecordsInMemory: true as const,
    ccCreateHistory: {
      state: previousState,
      segments: deps.ccCreateSegments?.(),
      failedOps: failedOperations,
      completedOps: completedOperations,
      supersededHost,
      retained: new Map(),
      resumes: deps.resumedCreates(),
    },
    // A `cdkd rollback` replays the journal the keep leaves, from the
    // top-level stack (a nested child's journal included).
    createdResourceRetryCommand: pasteableCommand(
      'cdkd rollback',
      [
        {
          value: (deps.options.parentStackInfo?.parentStack ?? stackName).split('~')[0]!,
          hole: 'stack',
        },
      ],
      recoveryCommandFlags(deps.options.refusalRecovery).flags
    ).command,
    createdResourceHolder:
      crossPrefixHolder === undefined
        ? undefined
        : (): Promise<ForeignHolding> => (crossPrefixAnswer ??= crossPrefixHolder(stackName)),
  };
  // go-to-k/cdkd#4225: one record of completed writes across both replays.
  const inlinePolicyWriters = new RollbackInlinePolicyWriters();
  // go-to-k/cdkd#6120: one cleanup queue for the unsettled revert and the
  // completed-op replay, so an id a revert moved off is deleted after both.
  // Over the loaded state: the caller's save carries its entries.
  // Before the replay moves the records that hold those copies.
  dropHeldSuperseded(previousState, stateResources);
  const cleanup = segmentCleanupOptions(true, supersededHost, previousState);
  // Issue #3754: a nested-stack row reverted here replays its child's
  // journal segments for THIS run, which `NestedStackProvider` reads from
  // the scope, and reports back into it.
  const runId = deps.options.eventRecorder?.runId;
  // go-to-k/cdkd#6621: who holds each bucket survivor, before any revert writes.
  await snapshotSurvivorIdentities(ctx, completedOperations);
  // go-to-k/cdkd#7725: one moves map for every replay below (#7292 / #7723).
  const revisionMoves: RevisionMoves = new Map();
  // go-to-k/cdkd#7725: a re-create of a deleted old copy whose producer a
  // completed op's reversal may re-create runs after that replay, as in
  // `cdkd rollback` (with its new copy's orphan).
  const lateOps = failedOpsAfterCompleted(orphanOps, completedOperations);
  const firstOps = orphanOps.filter((op) => !lateOps.includes(op));
  const { result, failed, unsettled, run } = await withNestedRevertRun(runId, async (scope) => {
    /**
     * go-to-k/cdkd#7725: the deferred re-creates, run inside the completed-op
     * replay once their producers' reversals ran (`lateFailedOps`); the
     * replay's sweep then moves their readers.
     */
    const lateRuns: Array<{ ops: FailedOperation[]; result: FailedOpReplayResult }> = [];
    const replayLateRecreates = async (ops: FailedOperation[]): Promise<LateFailedOpsRun> => {
      const late = await withPrintingSecrets(
        replayPrintingBag(
          deps,
          ops.map((op) => ({ ...op, properties: op.attemptedProperties })),
          stateResources
        ),
        () =>
          replayFailedOperations(ops, stateResources, stackName, ctx, {
            emitEnvelope: false,
            inlinePolicyWriters,
            revisionMoves,
            newCopyOf: failedFirst?.newCopyOf,
            isInterrupted: () => deps.userInterrupted(),
          })
      );
      lateRuns.push({ ops, result: late });
      return { interrupted: late.interrupted, movedUpstreams: late.movedUpstreams ?? [] };
    };
    /** Both failed-op passes as one result; a late op never reached stays pending. */
    const mergeFailed = (
      first: FailedOpReplayResult | undefined
    ): FailedOpReplayResult | undefined => {
      if (lateOps.length === 0) return first;
      const lateResults = lateRuns.map((r) => r.result);
      const ran = lateResults.flatMap((r) => r.remainingFailedOps);
      const reached = new Set(lateRuns.flatMap((r) => r.ops));
      const unreached = lateOps.filter((op) => !reached.has(op));
      const sum = (pick: (r: FailedOpReplayResult) => number): number =>
        lateResults.reduce((n, r) => n + pick(r), 0);
      const base: FailedOpReplayResult = first ?? {
        failures: 0,
        warnings: 0,
        skipped: 0,
        interrupted: false,
        orphaned: [],
        rolledBackCreates: [],
        remainingFailedOps: [],
        leftInPlace: 0,
      };
      return {
        ...base,
        failures: base.failures + sum((r) => r.failures),
        warnings: base.warnings + sum((r) => r.warnings),
        skipped: base.skipped + sum((r) => r.skipped),
        interrupted:
          base.interrupted || lateResults.some((r) => r.interrupted) || unreached.length > 0,
        orphaned: [...base.orphaned, ...lateResults.flatMap((r) => r.orphaned)],
        rolledBackCreates: [
          ...base.rolledBackCreates,
          ...lateResults.flatMap((r) => r.rolledBackCreates),
        ],
        remainingFailedOps: [...base.remainingFailedOps, ...ran, ...unreached],
        leftInPlace: base.leftInPlace + sum((r) => r.leftInPlace),
      };
    };
    // The failed op is the newest work of the failed deploy, so it goes first
    // — as in `cdkd rollback`: it may depend on what the completed CREATEs
    // made, never the reverse.
    const failedFirst =
      firstOps.length > 0
        ? // go-to-k/cdkd#3869: the orphans' deletes run under a PRINTING bag,
          // so a provider's delete lines mask a name derived from a secret,
          // and the context's events mask a name an orphan READ from a record.
          await withPrintingSecrets(
            replayPrintingBag(
              deps,
              firstOps.map((op) => ({ ...op, properties: op.attemptedProperties })),
              stateResources
            ),
            () =>
              replayFailedOperations(firstOps, stateResources, stackName, ctx, {
                // `replayRollback` emits no envelope over zero ops (a failed-only
                // attempt), so this replay owns it then.
                emitEnvelope: completedOperations.length === 0,
                inlinePolicyWriters,
                revisionMoves,
              })
          )
        : undefined;
    // go-to-k/cdkd#5505: CloudFormation rolls the failed update back too. A
    // failed UPDATE that left keys unsettled is reverted here, after its keys
    // stop moving, through the `--revert-failed` arm. Before the completed ops,
    // as above: the failed resource may still use what a completed CREATE made.
    // go-to-k/cdkd#6597: except a failed op whose record reads a secret a
    // completed op's revert regenerates. It reverts after the completed ops,
    // at the secret's new value, as CloudFormation restores a reader after
    // the secret it reads; its settle wait moves with it. One whose attempt
    // names a resource a completed CREATE made keeps its place: the replay
    // deletes those CREATEs.
    const deferred = new Set<number>();
    failedOperations.forEach((op, i) => {
      if (
        op.changeType === 'UPDATE' &&
        !orphanIndexes.includes(i) &&
        !seedsDeleteFirstGuard(op) &&
        readsRegeneratingSecret(op.logicalId, stateResources, completedOperations) &&
        !attemptUsesCompletedCreate(op.attemptedProperties, completedOperations)
      ) {
        deferred.add(i);
      }
    });
    const unsettledFirst = await revertUnsettledFailedUpdates(
      deps,
      ctx,
      stackName,
      stateResources,
      failedOperations,
      new Set([...orphanIndexes, ...deferred]),
      {
        emitEnvelope: completedOperations.length === 0 && orphanOps.length === 0,
        inlinePolicyWriters,
        hooks: unsettledRevert,
        cleanup,
      }
    );
    // go-to-k/cdkd#3869: the completed ops revert under the same kind of
    // bag, judged from each op's record and the one it replaced, so a
    // provider's delete of a CREATE this deploy made masks its name.
    const completedResult = await withPrintingSecrets(
      replayPrintingBag(deps, completedReplayEntries(completedOperations), stateResources),
      () =>
        replayRollback(completedOperations, stateResources, stackName, ctx, {
          inlinePolicyWriters,
          failedOperations,
          failedUpdateUnsettled: (id) =>
            unsettledRevert !== undefined &&
            (unsettledRevert.stillRunning(id) !== undefined ||
              unsettledRevert.runMarks(id).names.size > 0),
          // Only the user's Ctrl-C (go-to-k/cdkd#5118): the sibling failure
          // that started this rollback holds the engine's other flag. It
          // also ends a name-release wait or a re-create retry here.
          isInterrupted: () => deps.userInterrupted(),
          revisionMoves,
          // go-to-k/cdkd#7725: the readers of an old copy a failed-op
          // re-create brought back move with this sweep.
          reversalUpstreams: failedFirst?.movedUpstreams ?? [],
          heldReaders: heldFromSweep(lateOps, failedOperations, stateResources),
          ...(lateOps.length > 0 && {
            lateFailedOps: { ops: lateOps, run: replayLateRecreates },
          }),
          ...cleanup,
        })
    );
    const unsettledDeferred =
      deferred.size === 0
        ? undefined
        : await revertUnsettledFailedUpdates(
            deps,
            ctx,
            stackName,
            stateResources,
            failedOperations,
            new Set(failedOperations.map((_, i) => i).filter((i) => !deferred.has(i))),
            {
              emitEnvelope: false,
              inlinePolicyWriters,
              hooks: unsettledRevert,
              cleanup,
              regeneratedSecrets: new Set(
                [...(completedResult.regeneratedSecrets?.values() ?? [])].flatMap((a) => [...a])
              ),
            }
          );
    return {
      failed: mergeFailed(failedFirst),
      unsettled:
        unsettledDeferred === undefined
          ? unsettledFirst
          : {
              handled: [...unsettledFirst.handled, ...unsettledDeferred.handled],
              warnings: unsettledFirst.warnings + unsettledDeferred.warnings,
              interrupted: unsettledFirst.interrupted || unsettledDeferred.interrupted,
            },
      result: completedResult,
      run: scope,
    };
  });
  const pendingOrphans = new Set(failed?.remainingFailedOps ?? []);
  const handled = new Set(orphanIndexes.filter((_, k) => !pendingOrphans.has(orphanOps[k]!)));
  for (const index of unsettled.handled) handled.add(index);

  // `orphaned` is relayed rather than persisted here: this function holds no
  // state save. Its caller merges it into the post-rollback record (issue
  // #2934), which is the ONLY save on this path — dropping it there makes a
  // live, billing AWS resource untrackable and re-opens the deploy loop the
  // record closes.
  return {
    failures: result.failures + (failed?.failures ?? 0),
    // A child replay's skips surface on its row as a `partial` outcome,
    // which the executor does not count; the scope does.
    warnings: result.warnings + run.warnings + (failed?.warnings ?? 0) + unsettled.warnings,
    skipped: result.skipped + (failed?.skipped ?? 0),
    interrupted:
      result.interrupted ||
      unsettled.interrupted ||
      // go-to-k/cdkd#7725: a Ctrl-C in the deferred re-creates or their sweep.
      (lateOps.length > 0 && failed?.interrupted === true),
    orphaned: [...(failed?.orphaned ?? []), ...result.orphaned],
    rolledBackCreates: [...(failed?.rolledBackCreates ?? []), ...result.rolledBackCreates],
    superseded: supersededHost.supersededResources ?? [],
    settledNested: run.settled,
    remainingFailedOps: failedOperations.filter((_, i) => !handled.has(i)),
    ...(revisionMoves.size > 0 && { revisionMoves }),
  };
}
