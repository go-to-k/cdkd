import { replayProducerRegionEvidence } from './rollback-executor/replay-secrets.js';
import { replayRollbackUnbound } from './rollback-executor/replay-completed.js';
import { replayFailedOperationsUnbound } from './rollback-executor/replay-failed.js';
import {
  newMovedIdCleanupQueue,
  runMovedIdCleanups,
} from './rollback-executor/replay-moved-id-cleanup.js';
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
export { movedOutputs, type RevisionMoves } from './rollback-executor/revision-readers.js';

export {
  classifyReplaySecretRegion,
  producerRegionsFromState,
  regionLessSecretName,
  type ReplaySecretRegionVerdict,
} from './secret-region-classification.js';

export async function replayRollback(
  ...args: Parameters<typeof replayRollbackUnbound>
): ReturnType<typeof replayRollbackUnbound> {
  return await withProducerRegions(
    () => replayProducerRegionEvidence(args[3]),
    () =>
      withStackRecords(
        replayStackRecordsView(args[1], args[4]?.orphanLogicalIds, args[4]?.failedOperations, {
          completedOps: args[0],
          ...args[3].ccCreateHistory,
        }),
        () => replayRollbackUnbound(...args)
      )
  );
}

export async function replayFailedOperations(
  ...args: Parameters<typeof replayFailedOperationsUnbound>
): ReturnType<typeof replayFailedOperationsUnbound> {
  return await withProducerRegions(
    () => replayProducerRegionEvidence(args[3]),
    () =>
      withStackRecords(
        replayStackRecordsView(args[1], undefined, args[0], args[3].ccCreateHistory),
        async () => {
          const [ops, stateResources, stackName, ctx, options = {}] = args;
          if (options.movedIdCleanups !== undefined) {
            const result = await replayFailedOperationsUnbound(...args);
            if (result.interrupted) {
              await runMovedIdCleanups(options.movedIdCleanups, {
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
          const result = await replayFailedOperationsUnbound(ops, stateResources, stackName, ctx, {
            ...options,
            emitEnvelope: false,
            movedIdCleanups,
          });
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
  );
}
