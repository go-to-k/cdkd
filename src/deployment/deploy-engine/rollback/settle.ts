import { AsyncLocalStorage } from 'node:async_hooks';
import { leftArguments } from '../../rollback-executor/restored-records.js';
import { recordStackAccessKeys, withStackAccessKeys } from '../../stack-access-keys.js';
import { keptAccessKeyWriter } from '../../retained-readoption.js';
import { movesRecord, takeLeftCopies } from '../../rollback-executor/revision-readers.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { createConcurrencyLimiter } from '../../../utils/concurrency-limiter.js';
import { withoutPendingRequest } from '../../cc-pending-requests.js';
import { CcCreateKeys } from '../../cc-create-keys.js';
import { stackInstanceIdOf } from '../../../state/stack-instance-id.js';
import type { ResourceState, StackState } from '../../../types/state.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { nestedDependencySnapshot } from '../record-shape.js';
import type {
  LeftLiveRead,
  LeftLiveReaderCopy,
  RestoredRecords,
  RollbackJournalSegment,
} from '../../../types/rollback-journal.js';
import { unmanagedCopyLine } from '../../rollback-executor/left-live-reads.js';
import {
  asIsMessage,
  displaySafe,
  displayStackName,
  safeMsg,
} from '../../../utils/display-safe.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import {
  NESTED_PENDING_PARENT_REASON,
  type SettledNestedRows,
  dropNestedChildJournals,
  dropSettledNestedJournals,
  recordChildTemplateDependencies,
} from '../../nested-child-journal.js';
import { nestedPendingSnapshot } from '../../nested-pending-snapshot.js';
import type { CompletedOperation, FailedOperation } from '../../rollback-executor.js';
import {
  type ForeignHolding,
  makeForeignHolderScan,
  settleJournaledOrphansOnSuccess,
} from '../../rollback-executor/journaled-orphans.js';
import { hasReadableOrphans } from '../../../state/malformed-resources-bag.js';
import type { RollbackDeps } from './deps.js';
import {
  revertFailedHasNothingToDo,
  revertSkipsFailedCreate,
  unaddressableFailedCreateMessage,
} from './applied-nothing.js';
import { rollbackExecutorContext } from './context.js';
import { dropJournalCheckpoint, writeRollbackJournalSegment } from './journal-write.js';
import {
  deletedOutsideCdkdMessage,
  partitionDeletedOutsideCdkd,
} from '../../deleted-outside-cdkd.js';
import { deletedOutsideReadDeps } from './deleted-outside-read.js';
import { noteChildProgress } from '../../prior-attempt-scope.js';

export function foreignHolderResolver(
  deps: RollbackDeps
): (self: {
  stackName: string;
  region: string;
}) => (resourceType: string, physicalId: string) => Promise<ForeignHolding> {
  const sameBucketHolderFor = makeForeignHolderScan(deps.stateBackend);
  const crossPrefixHolder = deps.options.crossPrefixHolder;
  const crossPrefixAnswers = new Map<string, Promise<ForeignHolding>>();
  return (self) => async (resourceType, physicalId) => {
    const held = await sameBucketHolderFor(self)(resourceType, physicalId);
    if (held !== undefined || crossPrefixHolder === undefined) return held;
    let answer = crossPrefixAnswers.get(self.stackName);
    if (answer === undefined) {
      answer = crossPrefixHolder(self.stackName);
      crossPrefixAnswers.set(self.stackName, answer);
    }
    return answer;
  };
}

export async function settleJournalAfterSuccess(
  deps: RollbackDeps,
  stackName: string,
  completedOperations: CompletedOperation[],
  previousState: StackState,
  finalResources: Record<string, ResourceState>,
  initialDeploy: boolean,
  template?: CloudFormationTemplate
): Promise<number> {
  if (deps.options.parentStackInfo) {
    await writeRollbackJournalSegment(
      deps,
      stackName,
      completedOperations,
      [],
      NESTED_PENDING_PARENT_REASON,
      initialDeploy,
      {
        ...(template !== undefined &&
          nestedDependencySnapshot(
            previousState.resources,
            finalResources,
            template,
            new Set(completedOperations.map((op) => op.logicalId))
          )),
        ...nestedPendingSnapshot(previousState, (name) => {
          const verdict = deps.outputsRun().carriedExportAliasRefusal;
          const dropped = verdict === undefined || verdict(name, name) !== undefined;
          if (dropped) {
            deps.logger.warn(
              verdict === undefined
                ? 'An export alias the previous record published was not kept for a revert of ' +
                    'this nested stack: no export-name verdict is available.'
                : 'An export alias the previous record published was not kept for a revert of ' +
                    'this nested stack: its name contains a NoEcho value.'
            );
          }
          return dropped;
        }),
      }
    );
    return 0;
  }
  await dropJournalCheckpoint(deps, stackName);
  let nestedLeft = 0;
  const foreignHolderFor = foreignHolderResolver(deps);
  const deployRunId = deps.options.eventRecorder?.runId;
  const stripOnFailure = new Map<string, () => Promise<void>>();
  const nestedDeletes = createConcurrencyLimiter(1);
  const [ownLeft] = await Promise.all([
    (async (): Promise<number> => {
      await orphanUntakenResumes(
        deps,
        stackName,
        finalResources,
        previousState,
        completedOperations
      );
      if (
        deps.absentJournalVersionPurge() !== undefined &&
        deps.stateBackend.rollbackJournalReadAbsent(stackName, deps.stackRegion)
      ) {
        await deps.absentJournalVersionPurge();
        return 0;
      }
      const own = await settleJournaledOrphansOnSuccess({
        stateBackend: deps.stateBackend,
        stackName,
        stackInstanceId: stackInstanceIdOf(previousState, displayStackName(stackName)),
        region: deps.stackRegion,
        stateResources: finalResources,
        rollbackOrphans: previousState.orphans,
        retiredNameGenerations: previousState.retiredNameGenerations,
        newerOperations: completedOperations,
        alreadyDeleted: deps.clearedLeftovers?.() ?? [],
        ...(deployRunId !== undefined && { deployRunId }),
        foreignHolder: foreignHolderFor({
          stackName,
          region: deps.stackRegion,
        }),
        ctx: rollbackExecutorContext(deps, previousState, stackName),
        isInterrupted: () => deps.interrupted(),
        logger: deps.logger,
      });
      if (own.keepJournal) return own.unaddressed;
      const deleted = await deleteRollbackJournalBestEffort(
        deps,
        stackName,
        completedOperations.map((op) => op.logicalId)
      );
      if (!deleted) await own.stripCleared?.();
      return own.unaddressed;
    })(),
    dropNestedChildJournals({
      stateBackend: deps.stateBackend,
      lockManager: deps.lockManager,
      parentStackName: stackName,
      region: deps.stackRegion,
      resources: finalResources,
      logger: deps.logger,
      beforeDelete: async (child, childRecord, childEtag) => {
        let childSegments: readonly RollbackJournalSegment[] = [];
        // An unreadable orphans container may own the resource, so then delete nothing.
        const childState =
          childRecord !== undefined && hasReadableOrphans(childRecord) ? childRecord : undefined;
        // The child's own scope and kept-key record: never the parent's.
        const settled = await withStackAccessKeys(
          false,
          () => {
            recordStackAccessKeys(childState);
            return settleJournaledOrphansOnSuccess({
              stateBackend: deps.stateBackend,
              stackName: child,
              stackInstanceId: stackInstanceIdOf(childState, displayStackName(child)),
              region: deps.stackRegion,
              stateResources: childState?.resources,
              rollbackOrphans: childState?.orphans,
              retiredNameGenerations: childState?.retiredNameGenerations,
              newerOperations: [],
              ...(deployRunId !== undefined && { deployRunId }),
              foreignHolder: foreignHolderFor({
                stackName: child,
                region: deps.stackRegion,
              }),
              isInterrupted: () => deps.interrupted(),
              // A queued task would otherwise run in the key scope of the nested stack before it.
              inTurn: (act) => nestedDeletes.schedule(AsyncLocalStorage.bind(act)).promise,
              ctx: {
                ...rollbackExecutorContext(deps, childState ?? previousState, child),
                // The child's record lacks its parent's reads.
                producerRegionsIncomplete: true,
                nestedChildStack: child,
              },
              logger: deps.logger,
              onSegments: (segments) => {
                childSegments = segments;
              },
            });
          },
          undefined,
          keptAccessKeyWriter(deps.stateBackend, child, deps.stackRegion)
        );
        if (childState !== undefined && childEtag !== undefined) {
          await recordChildTemplateDependencies({
            stateBackend: deps.stateBackend,
            child,
            region: deps.stackRegion,
            state: childState,
            etag: childEtag,
            segments: childSegments,
            runId: deps.options.eventRecorder?.runId,
            logger: deps.logger,
          });
        }
        nestedLeft += settled.unaddressed;
        if (settled.stripCleared) stripOnFailure.set(child, settled.stripCleared);
        return !settled.keepJournal;
      },
      onDeleteFailed: async (child) => {
        await stripOnFailure.get(child)?.();
      },
    }),
  ]);
  return ownLeft + nestedLeft;
}

export async function deleteRollbackJournalBestEffort(
  deps: RollbackDeps,
  stackName: string,
  supersededLogicalIds: readonly string[] = []
): Promise<boolean> {
  let deleted: boolean | void;
  try {
    deleted = await deps.stateBackend.deleteRollbackJournal(stackName, deps.stackRegion);
  } catch (err) {
    deps.logger.debug(
      safeMsg`Failed to delete rollback journal for ${displayStackName(stackName)}: ${describeAwsFailure(err).detail}`
    );
    deleted = false;
  }
  if (deleted !== false) return true;
  if (supersededLogicalIds.length === 0) return false;
  try {
    await deps.stateBackend.markRollbackJournalSuperseded(
      stackName,
      deps.stackRegion,
      supersededLogicalIds
    );
  } catch (markErr) {
    deps.logger.debug(
      safeMsg`Failed to record superseded logical ids on the rollback journal for ${displayStackName(stackName)}: ${describeAwsFailure(markErr).detail}`
    );
  }
  return false;
}

/**
 * An empty segment that says the first deploy was rolled back. Only for a stack that may
 * have cross-stack reads: without it `consumerHoldsNothing` keeps counting the stack as a consumer.
 */
export async function proveRolledBackFirstDeploy(
  deps: RollbackDeps,
  stackName: string
): Promise<void> {
  if (deps.options.parentStackInfo !== undefined) return;
  await writeRollbackJournalSegment(deps, stackName, [], [], 'auto-rollback-clean', true);
}

/** Pop only this attempt's segment: older segments' completed ops are still live. */
export async function settleJournalAfterCleanRollback(
  deps: RollbackDeps,
  stackName: string,
  failedOperations: FailedOperation[],
  initialDeploy: boolean,
  revisionMoves?: ReadonlyMap<string, ReadonlyMap<string, string>>,
  removedByOwn?: (op: FailedOperation) => boolean,
  regeneratedSecrets?: ReadonlySet<string>,
  /** The popped segment's: the new one its revertable ops go to must carry them. */
  leftLiveReads?: readonly LeftLiveRead[],
  /** The records of this attempt's ops its rollback put back. */
  restored: RestoredRecords = {},
  /** The copies the rollback left that no record names: they go onto the journal with the pop. */
  leftLiveCopies: readonly LeftLiveReaderCopy[] = []
): Promise<boolean> {
  // What the replay left in the record (a held reversal's copy) is marked on the older segment.
  const left = revisionMoves === undefined ? {} : takeLeftCopies(revisionMoves, {}, {});
  const popAttempt = async (): Promise<void> => {
    const pop = deps.stateBackend.popRollbackJournalSegment.bind(deps.stateBackend);
    const moves = movesRecord(revisionMoves ?? new Map());
    const last = leftArguments(left, restored);
    if (leftLiveCopies.length > 0) {
      const [held = {}, records = {}] = last;
      const remaining = await pop(
        stackName,
        deps.stackRegion,
        moves,
        regeneratedSecrets,
        held,
        records,
        leftLiveCopies
      );
      if (remaining > 0)
        for (const copy of leftLiveCopies) deps.logger.warn(unmanagedCopyLine(copy));
    } else if (last.length > 0) {
      await pop(stackName, deps.stackRegion, moves, regeneratedSecrets, ...last);
    } else if (revisionMoves !== undefined || regeneratedSecrets !== undefined) {
      await pop(stackName, deps.stackRegion, moves, regeneratedSecrets);
    } else await pop(stackName, deps.stackRegion);
    noteChildProgress(stackName, 'popped');
  };
  if (failedOperations.length === 0) {
    try {
      await popAttempt();
    } catch (err) {
      deps.logger.debug(
        safeMsg`Failed to pop the rollback journal segment after the clean rollback: ${asIsMessage(describeAwsFailure(err).detail)}`
      );
      return false;
    }
    return true;
  }
  const { gone, kept: revertable } = await partitionDeletedOutsideCdkd(
    deletedOutsideReadDeps(deps),
    failedOperations,
    removedByOwn
  );
  try {
    await popAttempt();
  } catch (err) {
    deps.logger.warn(
      safeMsg`Failed to settle the rollback journal after the clean rollback: ${describeAwsFailure(err).detail}. ` +
        // Name no command: from a nested child, a stack-less `cdkd rollback` targets the top-level
        // stack.
        `The journal keeps the full segment; a later rollback replay is idempotent.`
    );
    return false;
  }
  for (const op of gone) deps.logger.warn(deletedOutsideCdkdMessage(op, true));
  if (revertable.length === 0) return true;
  const kept = await writeRollbackJournalSegment(
    deps,
    stackName,
    [],
    revertable,
    'auto-rollback-clean',
    initialDeploy,
    undefined,
    regeneratedSecrets,
    undefined,
    leftLiveReads
  );
  if (!kept) return true;
  if (revertable.every(revertFailedHasNothingToDo)) {
    for (const op of revertable.filter(revertSkipsFailedCreate)) {
      deps.logger.warn(unaddressableFailedCreateMessage(op));
    }
    deps.logger.debug(
      'Every failed operation leaves --revert-failed nothing to act on; no --revert-failed remedy printed.'
    );
    return true;
  }
  deps.logger.info(
    `The automatic rollback did not revert the failed resource. ` +
      `The failed resource's pre-failure record was kept — AWS may hold part of its update; revert it.` +
      safeMsg`\nRevert it with: ${
        pasteableCommand('cdkd rollback', [
          { value: stackName, hole: 'stack' },
          { literal: '--revert-failed' },
        ]).command
      }`
  );
  return true;
}

export async function settleNestedChildrenAfterCleanRollback(
  deps: RollbackDeps,
  stackName: string,
  settledNested: SettledNestedRows,
  settled: boolean
): Promise<void> {
  if (!settled) return;
  await dropSettledNestedJournals({
    stateBackend: deps.stateBackend,
    lockManager: deps.lockManager,
    parentStackName: stackName,
    region: deps.stackRegion,
    settled: settledNested,
    runId: deps.options.eventRecorder?.runId,
    logger: deps.logger,
  });
}

async function orphanUntakenResumes(
  deps: RollbackDeps,
  stackName: string,
  finalResources: Record<string, ResourceState>,
  previousState: StackState,
  completedOps: readonly CompletedOperation[]
): Promise<void> {
  if (deps.resumedCreates().size === 0) return;
  const untaken = new Map([...deps.resumedCreates().values()].map((r) => [r.requestToken, r]));
  const keys = new CcCreateKeys(finalResources, undefined, {
    state: previousState,
    segments: deps.ccCreateSegments?.(),
    completedOps,
  });
  deps.resetResumedCreates();
  try {
    await deps.stateBackend.rewriteRollbackJournalFailedOperations(
      stackName,
      deps.stackRegion,
      (op) => {
        const resumed =
          op.pendingCloudControlRequest === undefined
            ? undefined
            : untaken.get(op.pendingCloudControlRequest.requestToken);
        if (resumed === undefined) return op;
        if (
          resumed.gone ||
          finalResources[op.logicalId]?.physicalId === resumed.identifier ||
          keys.holder(op.resourceType, resumed.identifier, op.logicalId) !== undefined
        ) {
          return withoutPendingRequest(op);
        }
        return {
          ...withoutPendingRequest(op),
          provisionedBy: 'cc-api',
          physicalId: resumed.identifier,
          physicalIdRecoveredFromError: true,
          // A name can go to another owner later, so it must not license a delete by itself.
          ...(resumed.createdWithin === undefined && { createdIdentifierUnique: true }),
        };
      }
    );
  } catch (error) {
    deps.logger.warn(
      safeMsg`Could not settle the resumed Cloud Control requests in the rollback journal of ` +
        safeMsg`${displayStackName(stackName)} (${displaySafe(describeAwsFailure(error).summary)}); ` +
        'the next run settles them.'
    );
  }
}
