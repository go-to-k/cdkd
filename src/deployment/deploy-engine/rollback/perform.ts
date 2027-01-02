import { createdItsChild } from '../../unfinished-nested-creates.js';
import { warnOfFailedReadersBehind } from '../../rollback-executor/readers-behind.js';
import {
  regeneratedRevision,
  regeneratedSecretsSoFar,
  withRegeneratedSecrets,
} from '../../rollback-executor/regenerated-scope.js';
import {
  attemptUsesCompletedCreate,
  readsRegeneratingSecret,
} from '../../rollback-executor/regenerated-secrets.js';
import { holdStartedRotations } from '../../rollback-executor/started-credential-readers.js';
import { recordStackAccessKeys, withReplaySegmentStart } from '../../stack-access-keys.js';
import {
  failedOpsAfterCompleted,
  heldFromSweep,
  recreatesDeletedOld,
  seedsDeleteFirstGuard,
} from '../../rollback-executor/plan.js';
import { hasLeftCopies, type RevisionMoves } from '../../rollback-executor/revision-readers.js';
import type { LateFailedOpsRun } from '../../rollback-executor/replay-completed.js';
import { revertedIds } from '../../rollback-executor/replay-completed-settle.js';
import type { UnrestoredReplacements } from '../../rollback-executor/unrestored-replacements.js';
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
  resolversBeforeCompleted,
} from '../../rollback-executor.js';
import { RollbackInlinePolicyWriters } from '../../inline-policy-claims.js';
import {
  leftLiveReadersOf,
  leftLiveReadsOf,
  leftLiveCopiesOf,
  segmentCleanupOptions,
} from '../../rollback-executor/replay-moved-id-cleanup.js';
import { journaledCopiesOf } from '../../rollback-executor/attempt-reads.js';
import { olderSegmentRestores } from '../../rollback-executor/replay-moved-id-readopt.js';
import {
  isSegmentSupersededBySuccess,
  supersededJournalSegmentsOf,
} from '../../../types/state/superseded-journal-segments.js';
import { dropHeldSuperseded } from '../../superseded-resources.js';
import { withPrintingSecrets } from '../../resource-secrets-scope.js';
import { handlerChanges } from '../../rollback-executor/failed-after-completed.js';
import { revertsAhead, withOtherWaits } from '../../rollback-executor/reverts-ahead.js';
import { completedReplayEntries } from '../../secret-name-needles.js';
import type { ForeignHolding } from '../../rollback-executor/journaled-orphans.js';
import { journalRecreateStamp } from '../../rollback-executor/recreate-stamp.js';
import {
  journalCopyDeletedStamp,
  journalReversalStamp,
} from '../../rollback-executor/reversal-stamp.js';
import { holdsMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';
import type { RollbackDeps } from './deps.js';
import { replayPrintingBag } from './printing-bag.js';
import type { UnsettledRevertHooks } from './unsettled-revert.js';
import { revertUnsettledFailedUpdates } from './unsettled-revert.js';
import { rollbackExecutorContext } from './context.js';
import { type RollbackStepSaves, rollbackStepHooks } from './step-saves.js';
import { outsideEnclosingDeadlines } from '../../resource-deadline.js';

/** Each field needs a RESULT_FIELDS line in scripts/rollback-outcomes.ts. */
export interface PerformRollbackResult {
  failures: number;
  warnings: number;
  /** Excludes a nested child's skips, which already keep the child's own journal segments. */
  skipped: number;
  interrupted: boolean;
  orphaned: StackOrphanRecord[];
  rolledBackCreates: RolledBackCreate[];
  superseded: SupersededResourceRecord[];
  settledNested: SettledNestedRows;
  remainingFailedOps: FailedOperation[];
  revisionMoves?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  regeneratedSecrets?: ReadonlySet<string>;
  /** Failed ops held unsent behind a replacement the rollback did not restore (#9401). */
  heldLogicalIds?: ReadonlySet<string>;
}

/** Whether no earlier deploy's journal, read when this one started, still names the resource. */
export function noEarlierAttempt(
  logicalId: string,
  segmentsAtStart: RollbackDeps['ccCreateSegments']
): boolean {
  const segments = segmentsAtStart?.();
  if (segmentsAtStart === undefined || segments === null) return false;
  return !(segments ?? []).some((segment) =>
    [...(segment.operations ?? []), ...(segment.failedOperations ?? [])].some(
      (op) => op.logicalId === logicalId
    )
  );
}

export async function performRollback(
  ...args: Parameters<typeof performRollbackBody>
): Promise<PerformRollbackResult> {
  // Run outside enclosing deadlines: a timed-out parent row must not stop the rollback's own
  // retries.
  // Every key this rollback re-creates is newer than this instant.
  return withReplaySegmentStart(Date.now(), () =>
    outsideEnclosingDeadlines(() => withRegeneratedSecrets(() => performRollbackBody(...args)))
  );
}

async function performRollbackBody(
  deps: RollbackDeps,
  completedOperations: CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  stackName: string,
  previousState: StackState,
  failedOperations: readonly FailedOperation[] = [],
  priorOrphans: readonly StackOrphanRecord[] = [],
  unsettledRevert?: UnsettledRevertHooks,
  journaled = true,
  steps?: RollbackStepSaves
): Promise<PerformRollbackResult> {
  for (const op of completedOperations) deps.secretsRun().previousGenerationIds.add(op.logicalId);
  // Replay COPIES: the supersede pass rewrites the flag, and the journal records the originals.
  const orphanIndexes: number[] = [];
  const orphanOps: FailedOperation[] = [];
  // The failed UPDATE of a replacement replays with its orphan, or a later --revert-failed
  // force-reverts the old resource.
  failedOperations.forEach((op, i) => {
    if (
      !isJournaledOrphan(op) &&
      !createdItsChild(op) &&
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
  // Ask only the cross-prefix holder: the same-prefix scan fails closed on unreadable records and
  // would keep everything.
  const crossPrefixHolder = deps.options.crossPrefixHolder;
  let crossPrefixAnswer: Promise<ForeignHolding> | undefined;
  const supersededHost: Pick<StackState, 'supersededResources'> = {};
  const mintedOrphans: StackOrphanRecord[] = [];
  const revisionMoves: RevisionMoves = new Map();
  const stepOrphans: StackOrphanRecord[] = [];
  const stepCreates: RolledBackCreate[] = [];
  const hooks =
    steps &&
    rollbackStepHooks(steps, {
      orphaned: stepOrphans,
      rolledBackCreates: stepCreates,
      get superseded() {
        return supersededHost.supersededResources ?? [];
      },
      revisionMoves,
      leftLiveReads: () => leftLiveReadsOf(leftLiveReadersOf(supersededHost), stateResources),
      // Its seeds are settled only at the pop, as the segment leaves.
      leftLiveCopies: (leaving = true) =>
        leftLiveCopiesOf(
          leftLiveReadersOf(supersededHost),
          stateResources,
          [
            ...(supersededHost.supersededResources ?? []),
            ...(previousState.orphans ?? []),
            ...mintedOrphans,
            ...stepOrphans,
          ],
          leaving
        ),
    });
  const step = hooks && {
    afterOp: hooks.afterOp,
    stepSaved: hooks.saved,
    onRolledBackCreate: (create: RolledBackCreate) => stepCreates.push(create),
    onOrphan: (record: StackOrphanRecord) => stepOrphans.push(record),
  };
  const stamp = supersededJournalSegmentsOf(previousState);
  const ctx = {
    ...rollbackExecutorContext(deps, previousState, stackName, [
      supersededHost,
      { orphans: mintedOrphans },
    ]),
    liveRecordsInMemory: true as const,
    // Read before any revert replaces a record.
    ...([...completedOperations, ...failedOperations].some(
      (op) => op.changeType === 'UPDATE' && holdsMaskLeaf(op.previousState?.properties)
    ) && { forwardRecords: deps.savedRecords?.(stackName) }),
    ownsEveryAttempt: (logicalId: string) => noEarlierAttempt(logicalId, deps.ccCreateSegments),
    sentReferences: (logicalId: string) => {
      const sent = deps.secretsRun().perResourceSpelledFingerprints.get(logicalId);
      return sent && new Map(Object.entries(sent));
    },
    sentInputs: (logicalId: string) => {
      const sent = deps.secretsRun().perResourceInputFingerprints.get(logicalId);
      return sent && new Map(Object.entries(sent));
    },
    restoredByOlderSegment: (copy: ResourceState) =>
      olderSegmentRestores(
        (deps.ccCreateSegments?.() ?? []).filter((s) => !isSegmentSupersededBySuccess(stamp, s)),
        copy
      ),
    ...(hooks && { deleteMarks: hooks.deleteMarks, ...hooks.revertGate }),
    ccCreateHistory: {
      state: previousState,
      segments: deps.ccCreateSegments?.(),
      failedOps: failedOperations,
      completedOps: completedOperations,
      supersededHost,
      retained: new Map(),
      resumes: deps.resumedCreates(),
    },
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
  const inlinePolicyWriters = new RollbackInlinePolicyWriters();
  // One cleanup queue for both replays; dropHeldSuperseded must run before the replay moves
  // records.
  dropHeldSuperseded(previousState, stateResources);
  const mayHold = (logicalId: string): boolean =>
    unsettledRevert !== undefined &&
    (unsettledRevert.stillRunning(logicalId) !== undefined ||
      unsettledRevert.acceptedWrite?.(logicalId) === true ||
      unsettledRevert.runMarks(logicalId).names.size > 0);
  const cleanup = segmentCleanupOptions(true, supersededHost, previousState, {
    failedOperations,
    journaled: journaledCopiesOf([
      ...(deps.ccCreateSegments?.() ?? []),
      { operations: completedOperations, failedOperations },
    ]),
    mayHold,
  });
  const resolvers = resolversBeforeCompleted(completedOperations, stateResources);
  // stateResources is the deploy's live bag, already a source; rows this rollback adds are not.
  recordStackAccessKeys(supersededHost);
  // Before the failed-op pass, which may reach a rotated key's user first.
  holdStartedRotations(completedOperations);
  const runId = deps.options.eventRecorder?.runId;
  // The journal holds the originals; the replay stamps its copy, and this stamps both.
  // Only with a save per step: the stamp follows the save of the re-created record.
  const recordRecreate =
    journaled && runId !== undefined && hooks !== undefined
      ? journalRecreateStamp(
          {
            backend: deps.stateBackend,
            stackName,
            region: deps.stackRegion,
            logger: deps.logger,
            saved: hooks.saved,
          },
          (segment) => segment.runId === runId && segment.reason === 'auto-rollback-started',
          (copy) => {
            const original = failedOperations[orphanIndexes[orphanOps.indexOf(copy)] ?? -1];
            if (original !== undefined) original.recreatedPhysicalId = copy.recreatedPhysicalId;
          }
        )
      : undefined;
  const recordReversal =
    journaled && runId !== undefined && hooks !== undefined
      ? journalReversalStamp(
          {
            backend: deps.stateBackend,
            stackName,
            region: deps.stackRegion,
            logger: deps.logger,
            saved: hooks.saved,
          },
          (segment) => segment.runId === runId && segment.reason === 'auto-rollback-started'
        )
      : undefined;
  const recordCopyDeleted =
    journaled && runId !== undefined
      ? journalCopyDeletedStamp(
          {
            backend: deps.stateBackend,
            stackName,
            region: deps.stackRegion,
            logger: deps.logger,
          },
          (segment) => segment.runId === runId && segment.reason === 'auto-rollback-started'
        )
      : undefined;
  // Must run before any revert writes.
  await snapshotSurvivorIdentities(ctx, completedOperations);
  // A re-create whose producer a completed op's reversal may re-create must run after that replay.
  const lateOps = failedOpsAfterCompleted(orphanOps, completedOperations);
  const firstOps = orphanOps.filter((op) => !lateOps.includes(op));
  const ownUpdates = failedOperations.filter((_, i) => !orphanIndexes.includes(i));
  const handlers = handlerChanges(ownUpdates, stateResources, completedOperations);
  const ahead = withOtherWaits(
    revertsAhead(
      ownUpdates.filter((op) => mayHold(op.logicalId)),
      stateResources,
      completedOperations
    ),
    handlers
  );
  const awaitsHandler = new Map<FailedOperation, ReadonlySet<string>>([
    ...handlers,
    ...[...ahead].map(([op, reverts]) => [op, reverts.awaits] as const),
  ]);
  const awaitingIndexes = failedOperations.flatMap((op, i) => (awaitsHandler.has(op) ? [i] : []));
  const { result, failed, unsettled, run } = await withNestedRevertRun(
    runId,
    async (scope) => {
      const lateRuns: Array<{ ops: FailedOperation[]; result: FailedOpReplayResult }> = [];
      const replayLateRecreates = async (
        ops: FailedOperation[],
        unrestored: UnrestoredReplacements
      ): Promise<LateFailedOpsRun> => {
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
              listedCopies: cleanup.listedCopies,
              leftLiveReaders: cleanup.leftLiveReaders,
              recordRecreate,
              ...resolvers,
              newCopyOf: failedFirst?.newCopyOf,
              unrestoredReplacements: unrestored,
              isInterrupted: () => deps.userInterrupted(),
              ...step,
            })
        );
        lateRuns.push({ ops, result: late });
        return {
          interrupted: late.interrupted,
          movedUpstreams: late.movedUpstreams ?? [],
          reverted: revertedIds(ops, late),
        };
      };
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
          heldOps: [...(base.heldOps ?? []), ...lateResults.flatMap((r) => r.heldOps ?? [])],
          leftInPlace: base.leftInPlace + sum((r) => r.leftInPlace),
        };
      };
      // The failed op replays first: it may depend on completed CREATEs, never the reverse.
      const failedFirst =
        firstOps.length > 0
          ? await withPrintingSecrets(
              replayPrintingBag(
                deps,
                firstOps.map((op) => ({ ...op, properties: op.attemptedProperties })),
                stateResources
              ),
              () =>
                replayFailedOperations(firstOps, stateResources, stackName, ctx, {
                  emitEnvelope: completedOperations.length === 0,
                  inlinePolicyWriters,
                  revisionMoves,
                  listedCopies: cleanup.listedCopies,
                  leftLiveReaders: cleanup.leftLiveReaders,
                  recordRecreate,
                  ...resolvers,
                  ...step,
                })
            )
          : undefined;
      // Failed updates revert before completed ops, unless they read a secret those reverts
      // regenerate and their attempt uses no completed CREATE's resource.
      const deferred = new Set<number>();
      failedOperations.forEach((op, i) => {
        if (
          op.changeType === 'UPDATE' &&
          !orphanIndexes.includes(i) &&
          !awaitsHandler.has(op) &&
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
        new Set([...orphanIndexes, ...deferred, ...awaitingIndexes]),
        {
          emitEnvelope: completedOperations.length === 0 && orphanOps.length === 0,
          inlinePolicyWriters,
          hooks: unsettledRevert,
          cleanup: { ...cleanup, ...resolvers, ...(hooks && { afterOp: hooks.afterOp }) },
        }
      );
      const customRuns: Array<Awaited<ReturnType<typeof revertUnsettledFailedUpdates>>> = [];
      const revertAfterHandler = async (
        ops: FailedOperation[],
        unrestored: UnrestoredReplacements
      ): Promise<LateFailedOpsRun> => {
        const run = await revertUnsettledFailedUpdates(
          deps,
          ctx,
          stackName,
          stateResources,
          failedOperations,
          new Set(failedOperations.flatMap((op, i) => (ops.includes(op) ? [] : [i]))),
          {
            emitEnvelope: false,
            inlinePolicyWriters,
            hooks: unsettledRevert,
            cleanup: {
              ...cleanup,
              ...resolvers,
              unrestoredReplacements: unrestored,
              ...(hooks && { afterOp: hooks.afterOp }),
            },
          }
        );
        customRuns.push(run);
        return {
          interrupted: run.interrupted,
          movedUpstreams: [],
          reverted: run.handled.map((i) => failedOperations[i]!.logicalId),
        };
      };
      const runLate = async (
        ops: FailedOperation[],
        unrestored: UnrestoredReplacements
      ): Promise<LateFailedOpsRun> => {
        const custom = ops.filter((op) => awaitsHandler.has(op));
        const recreates = ops.filter((op) => !awaitsHandler.has(op));
        const first =
          recreates.length > 0 ? await replayLateRecreates(recreates, unrestored) : undefined;
        if (custom.length === 0 || first?.interrupted === true) return first!;
        const then = await revertAfterHandler(custom, unrestored);
        return {
          ...then,
          movedUpstreams: first?.movedUpstreams ?? [],
          reverted: [...(first?.reverted ?? []), ...then.reverted],
        };
      };
      const lateAll = [...lateOps, ...awaitsHandler.keys()];
      const restoredAt = regeneratedRevision();
      const completedResult = await withPrintingSecrets(
        replayPrintingBag(deps, completedReplayEntries(completedOperations), stateResources),
        () =>
          replayRollback(completedOperations, stateResources, stackName, ctx, {
            concurrency: deps.options.concurrency,
            inlinePolicyWriters,
            failedOperations,
            // A failed UPDATE deferred past this replay is restored after it.
            ...step,
            onOrphan: (record) => {
              mintedOrphans.push(record);
              step?.onOrphan(record);
            },
            // Only the user's Ctrl-C: the engine's other interrupt flag is held by the failure that
            // started this rollback.
            isInterrupted: () => deps.userInterrupted(),
            revisionMoves,
            recordReversal,
            recordCopyDeleted,
            reversalUpstreams: failedFirst?.movedUpstreams ?? [],
            heldReaders: heldFromSweep(lateAll, failedOperations, stateResources),
            ...(lateAll.length > 0 && {
              lateFailedOps: { ops: lateAll, run: runLate, awaits: awaitsHandler, ahead },
            }),
            ...cleanup,
          })
      );
      warnOfFailedReadersBehind(
        failedOperations.filter((_, i) => {
          const orphan = orphanOps[orphanIndexes.indexOf(i)];
          return (
            !deferred.has(i) &&
            !awaitingIndexes.includes(i) &&
            (orphan === undefined || !lateOps.includes(orphan))
          );
        }),
        stateResources,
        stackName,
        ctx,
        restoredAt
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
                cleanup: {
                  ...cleanup,
                  ...resolvers,
                  unrestoredSecrets: completedResult.unrestoredSecrets,
                  unrestoredReplacements: completedResult.unrestoredReplacements,
                  ...(hooks && { afterOp: hooks.afterOp }),
                },
              }
            );
      const unsettledRuns = [
        unsettledFirst,
        ...customRuns,
        ...(unsettledDeferred === undefined ? [] : [unsettledDeferred]),
      ];
      return {
        failed: mergeFailed(failedFirst),
        unsettled: {
          handled: unsettledRuns.flatMap((r) => r.handled),
          warnings: unsettledRuns.reduce((n, r) => n + r.warnings, 0),
          interrupted: unsettledRuns.some((r) => r.interrupted),
          held: unsettledRuns.flatMap((r) => r.held),
        },
        result: completedResult,
        run: scope,
      };
    },
    journaled
  );
  // The caller's last save writes what this leaves.
  steps?.reverts.settle(stateResources);
  await hooks?.flushEvidence();
  const pendingOrphans = new Set(failed?.remainingFailedOps ?? []);
  const handled = new Set(orphanIndexes.filter((_, k) => !pendingOrphans.has(orphanOps[k]!)));
  for (const index of unsettled.handled) handled.add(index);

  // The caller must merge `orphaned` into the post-rollback save, or live AWS resources become
  // untracked.
  const heldLogicalIds = new Set([
    ...(failed?.heldOps ?? []).map((op) => op.logicalId),
    ...unsettled.held,
  ]);
  return {
    failures: result.failures + (failed?.failures ?? 0),
    warnings: result.warnings + run.warnings + (failed?.warnings ?? 0) + unsettled.warnings,
    skipped: result.skipped + (failed?.skipped ?? 0),
    interrupted:
      result.interrupted ||
      unsettled.interrupted ||
      (lateOps.length > 0 && failed?.interrupted === true),
    orphaned: [...(failed?.orphaned ?? []), ...result.orphaned],
    rolledBackCreates: [...(failed?.rolledBackCreates ?? []), ...result.rolledBackCreates],
    superseded: supersededHost.supersededResources ?? [],
    settledNested: run.settled,
    remainingFailedOps: failedOperations.filter((_, i) => !handled.has(i)),
    // Carried even with no move: the copies the replay left ride the same map.
    ...((revisionMoves.size > 0 || hasLeftCopies(revisionMoves)) && { revisionMoves }),
    ...(regeneratedSecretsSoFar().size > 0 && { regeneratedSecrets: regeneratedSecretsSoFar() }),
    ...(heldLogicalIds.size > 0 && { heldLogicalIds }),
  };
}
