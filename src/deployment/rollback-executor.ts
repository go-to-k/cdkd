import { withReplayedBaselines } from './journaled-baseline-scope.js';
import { withRegeneratedSecrets } from './rollback-executor/regenerated-scope.js';
import { replayProducerRegionEvidence } from './rollback-executor/replay-secrets.js';
import { replayRollbackUnbound } from './rollback-executor/replay-completed.js';
import { replayFailedOperationsUnbound } from './rollback-executor/replay-failed.js';
import {
  newMovedIdCleanupQueue,
  type MovedIdCleanupQueue,
  runMovedIdCleanups,
} from './rollback-executor/replay-moved-id-cleanup.js';
import {
  inPlaceResolverRecords,
  isSchemaUpdate,
  recreateLostResolvers,
} from './rollback-executor/replay-lost-resolvers.js';
import type { FailedOpReplayResult } from './rollback-executor/types.js';
import type { ReplayFailedOperationsOptions } from './rollback-executor/replay-failed-checks.js';
import { withProducerRegions } from './producer-regions-scope.js';
import { replayStackRecordsView, withStackRecords } from './stack-records-scope.js';

export type { OwnUnsettled } from './rollback-executor/replay-failed-checks.js';

export {
  rollbackFinalSnapshotId,
  rollbackRetainsNewResource,
  retainedSurvivorMessages,
} from './rollback-executor/messages.js';

export {
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
  type RollbackActionKind,
  type FailedOpActionKind,
  type FailedOpPlanItem,
  type RollbackPlanItem,
  type FailedOpReplayResult,
  type RollbackReplayResult,
} from './rollback-executor/types.js';
export {
  resolveReplacementOldType,
  isTypeChangeOp,
  isReplacementOp,
  classifyRollbackOp,
  withPreviousPolicies,
  classifyFailedOp,
  demoteSupersededOrphans,
  isJournaledOrphan,
  isReplacedRecord,
  isReplacementOrphan,
  markProvenDistinctFromRecord,
  replacementNeverSwapped,
  planFailedOps,
  recheckFailedPlan,
  recordUnderIdIsNotOwn,
  planRollback,
  sortRollbackCreates,
} from './rollback-executor/plan.js';

export { refuseUnprovenReplaySecret } from './rollback-executor/replay-secrets.js';
export { resolversBeforeCompleted } from './rollback-executor/replay-lost-resolvers.js';
export {
  movedOutputs,
  recreatedCopiesSaver,
  takeLeftCopies,
  type RevisionMoves,
} from './rollback-executor/revision-readers.js';

export {
  classifyReplaySecretRegion,
  producerRegionsFromState,
  regionLessSecretName,
  type ReplaySecretRegionVerdict,
} from './secret-region-classification.js';

/** A replay that throws still writes the copy-deleted stamps it collected. */
export async function replayRollback(
  ...args: Parameters<typeof replayRollbackUnbound>
): ReturnType<typeof replayRollbackUnbound> {
  const closing: Array<() => Promise<void>> = [];
  try {
    return await replayRollbackBound(args, closing);
  } finally {
    for (const close of closing) await close();
  }
}

function replayRollbackBound(
  args: Parameters<typeof replayRollbackUnbound>,
  closing: Array<() => Promise<void>>
): ReturnType<typeof replayRollbackUnbound> {
  return withRegeneratedSecrets(() =>
    withProducerRegions(
      () => replayProducerRegionEvidence(args[3]),
      () =>
        withStackRecords(
          replayStackRecordsView(args[1], args[4]?.orphanLogicalIds, args[4]?.failedOperations, {
            completedOps: args[0],
            ...args[3].ccCreateHistory,
          }),
          () =>
            withReplayedBaselines(args[0], args[1], args[3].ccCreateHistory, () =>
              replayRollbackUnbound(args[0], args[1], args[2], args[3], args[4], closing)
            )
        )
    )
  );
}

type FailedUnboundArgs = Parameters<typeof replayFailedOperationsUnbound>;

export async function replayFailedOperations(
  ...args: [
    FailedUnboundArgs[0],
    FailedUnboundArgs[1],
    FailedUnboundArgs[2],
    FailedUnboundArgs[3],
    options?: ReplayFailedOperationsOptions,
  ]
): ReturnType<typeof replayFailedOperationsUnbound> {
  return await withRegeneratedSecrets(() =>
    withProducerRegions(
      () => replayProducerRegionEvidence(args[3]),
      () =>
        withReplayedBaselines(args[0], args[1], args[3].ccCreateHistory, () =>
          withStackRecords(
            replayStackRecordsView(
              args[1],
              args[4]?.orphanLogicalIds,
              args[0],
              args[3].ccCreateHistory
            ),
            async () => {
              const [ops, stateResources, stackName, ctx, options = {}] = args;
              const settleSchemas = async (
                result: FailedOpReplayResult,
                queue: MovedIdCleanupQueue
              ): Promise<void> => {
                const left = new Set([...result.remainingFailedOps, ...(result.skippedOps ?? [])]);
                const revertedSchemas = ops.filter((op) => isSchemaUpdate(op) && !left.has(op));
                const leave = options.leaveResolvers ?? new Set<string>();
                // A held op is never re-created from the old record it was held off (#9401).
                const held = new Set(result.heldOps ?? []);
                const failedRecords = inPlaceResolverRecords(
                  [...left].filter((op) => !held.has(op))
                );
                const settled = await recreateLostResolvers({
                  revertedSchemas,
                  leftAlone: new Set([
                    ...leave,
                    ...[...left].map((op) => op.logicalId).filter((id) => !failedRecords.has(id)),
                  ]),
                  previousRecords: new Map([...(options.resolverRecords ?? []), ...failedRecords]),
                  unrestoredSecrets: options.unrestoredSecrets,
                  leaveNestedStacks: options.leaveNestedStacks,
                  stateResources,
                  stackName,
                  ctx,
                  result,
                  options: { ...options, movedIdCleanups: queue },
                });
                if (!settled) result.remainingFailedOps.push(...revertedSchemas);
              };
              const shared = options.movedIdCleanups;
              if (shared !== undefined) {
                const result = await replayFailedOperationsUnbound(
                  ops,
                  stateResources,
                  stackName,
                  ctx,
                  {
                    ...options,
                    movedIdCleanups: shared,
                  }
                );
                await settleSchemas(result, shared);
                if (result.interrupted) {
                  await runMovedIdCleanups(shared, {
                    stateResources,
                    stackName,
                    ctx,
                    result,
                    afterOp: options.afterOp,
                    interrupted: true,
                  });
                }
                return result;
              }
              const movedIdCleanups = newMovedIdCleanupQueue(options);
              const envelope = options.emitEnvelope === true && ops.length > 0;
              if (envelope) ctx.recordEvent?.({ eventType: 'ROLLBACK_STARTED', stackName });
              const result = await replayFailedOperationsUnbound(
                ops,
                stateResources,
                stackName,
                ctx,
                {
                  ...options,
                  emitEnvelope: false,
                  movedIdCleanups,
                }
              );
              await settleSchemas(result, movedIdCleanups);
              await runMovedIdCleanups(movedIdCleanups, {
                stateResources,
                stackName,
                ctx,
                result,
                afterOp: options.afterOp,
                interrupted: result.interrupted || options.isInterrupted?.() === true,
              });
              if (envelope) ctx.recordEvent?.({ eventType: 'ROLLBACK_FINISHED', stackName });
              return result;
            }
          )
        )
    )
  );
}
