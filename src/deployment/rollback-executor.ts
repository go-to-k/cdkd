import { withRegeneratedSecrets } from './rollback-executor/regenerated-scope.js';
import { replayProducerRegionEvidence } from './rollback-executor/replay-secrets.js';
import { getNestedRevertRun } from './nested-child-journal.js';
import { withoutRestoredResends } from './secret-resends.js';
import {
  markUnrevertedReaders,
  restoredProducers,
} from './rollback-executor/restored-producers.js';
import { replayRollbackUnbound } from './rollback-executor/replay-completed.js';
import { replayFailedOperationsUnbound } from './rollback-executor/replay-failed.js';
import {
  newMovedIdCleanupQueue,
  runMovedIdCleanups,
} from './rollback-executor/replay-moved-id-cleanup.js';
import {
  inPlaceResolverRecords,
  isSchemaUpdate,
  recreateLostResolvers,
} from './rollback-executor/replay-lost-resolvers.js';
import type { FailedOpReplayResult } from './rollback-executor/types.js';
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
  return await withRegeneratedSecrets(() =>
    withProducerRegions(
      () => replayProducerRegionEvidence(args[3]),
      () =>
        withStackRecords(
          replayStackRecordsView(args[1], args[4]?.orphanLogicalIds, args[4]?.failedOperations, {
            completedOps: args[0],
            ...args[3].ccCreateHistory,
          }),
          async () => {
            const [ops, records] = args;
            const before = { ...records };
            const result = await replayRollbackUnbound(...args);
            const restored = restoredProducers(
              ops,
              before,
              records,
              result.putBack,
              result.leftAsHeld
            );
            const replayed = { ...records };
            markUnrevertedReaders(ops, before, records, restored, result.leftAsHeld);
            const revert = getNestedRevertRun();
            for (const id of restored) revert?.restored.add(id);
            // Its own journal tells what a nested stack that failed still holds.
            const inDoubt = new Set(
              (args[4]?.failedOperations ?? []).flatMap((op) =>
                op.resourceType === 'AWS::CloudFormation::Stack' &&
                op.refusedByAws !== true &&
                revert?.undone.has(op.logicalId) !== true
                  ? [op.logicalId]
                  : []
              )
            );
            for (const [id, record] of restored.size > 0 ? Object.entries(records) : []) {
              const kept = (key: string): boolean =>
                inDoubt.has(id) || args[4]?.keepsMark?.(id, key) === true;
              records[id] = withoutRestoredResends(record, restored, kept);
            }
            const marked = Object.keys(records).some((id) => records[id] !== replayed[id]);
            return marked ? { ...result, marked: true } : result;
          }
        )
    )
  );
}

export async function replayFailedOperations(
  ...args: Parameters<typeof replayFailedOperationsUnbound>
): ReturnType<typeof replayFailedOperationsUnbound> {
  return await withRegeneratedSecrets(() =>
    withProducerRegions(
      () => replayProducerRegionEvidence(args[3]),
      () =>
        withStackRecords(
          replayStackRecordsView(args[1], undefined, args[0], args[3].ccCreateHistory),
          async () => {
            const [ops, stateResources, stackName, ctx, options = {}] = args;
            const settleSchemas = async (result: FailedOpReplayResult): Promise<void> => {
              const left = new Set([...result.remainingFailedOps, ...(result.skippedOps ?? [])]);
              const revertedSchemas = ops.filter((op) => isSchemaUpdate(op) && !left.has(op));
              const leave = options.leaveResolvers ?? new Set<string>();
              // A held op is never re-created from the old record it was held off (#9401).
              const held = new Set(result.heldOps ?? []);
              const failedRecords = inPlaceResolverRecords([...left].filter((op) => !held.has(op)));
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
                options,
              });
              if (!settled) result.remainingFailedOps.push(...revertedSchemas);
            };
            if (options.movedIdCleanups !== undefined) {
              const result = await replayFailedOperationsUnbound(...args);
              await settleSchemas(result);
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
            await settleSchemas(result);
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
  );
}
