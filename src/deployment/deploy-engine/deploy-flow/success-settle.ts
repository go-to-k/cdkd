import { warnOfOwedReaders } from '../owed-readers.js';
import { redactOutputs } from '../masking.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { settleJournalAfterSuccess } from '../rollback.js';
import { publishStackExports } from '../outputs/publish-index.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { forgetSettledCreates, sdkProviders } from '../../../provisioning/create-token-holders.js';
import { warnOfUnrecordedCreates } from '../unrecorded-creates.js';
import { buildDisplayOutputs } from '../outputs.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { StackState, ResourceChange } from '../../../types/state.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { PhaseClock } from '../../../utils/phase-timings.js';
import type { DeployResult } from '../options.js';
import type { executeDeployment } from '../execute.js';
import { clearReadoptedRetained } from '../../retained-readoption.js';

type ExecutedDeployment = Awaited<ReturnType<typeof executeDeployment>>;

export async function settleSuccessfulDeploy(
  engine: DeployEngine,
  {
    stackName,
    template,
    conditions,
    currentState,
    currentEtag,
    changes,
    newState,
    actualCounts,
    completedOperations,
    finalSaveCleanup,
    startTime,
    clock,
  }: {
    stackName: string;
    template: CloudFormationTemplate;
    conditions: Record<string, boolean>;
    currentState: StackState;
    currentEtag: string | undefined;
    changes: Map<string, ResourceChange>;
    newState: ExecutedDeployment['state'];
    actualCounts: ExecutedDeployment['actualCounts'];
    completedOperations: ExecutedDeployment['completedOperations'];
    finalSaveCleanup: Promise<void> | undefined;
    startTime: number;
    clock: PhaseClock;
  }
): Promise<DeployResult> {
  warnOfOwedReaders(engine, {
    template,
    resources: newState.resources,
    conditions,
  });
  const ledgerAndKeptCleanup = (async (): Promise<void> => {
    await warnOfUnrecordedCreates(
      engine,
      newState.resources,
      (logicalId) => changes.get(logicalId)?.changeType === 'CREATE'
    );
    await forgetSettledCreates(newState, sdkProviders(engine.providerRegistry));
    const readopted = (await engine.generatedNameGuard?.readoptedFromRetained()) ?? [];
    if (readopted.length > 0) {
      try {
        await clearReadoptedRetained(
          engine.stateBackend,
          stackName,
          engine.stackRegion,
          readopted.flatMap((logicalId) => {
            const record = newState.resources[logicalId];
            return record === undefined ? [] : [{ logicalId, resourceType: record.resourceType }];
          })
        );
      } catch (error) {
        engine.logger.debug(
          safeMsg`Could not clear re-adopted resources from the kept-resource record: ${describeAwsFailure(error).summary}`
        );
      }
    }
  })();

  // Both writes must stay after the state save and before the lock release.
  const [journaledOrphansLeft] = await Promise.all([
    settleJournalAfterSuccess(
      engine.rollbackDeps(),
      stackName,
      completedOperations,
      currentState,
      newState.resources,
      currentEtag === undefined,
      template
    ),
    engine.exportIndexStore
      ? publishStackExports(
          engine.exportIndexStore,
          { maskingDeps: engine.maskingDeps(), outputsRun: engine.outputsRun },
          stackName,
          engine.stackRegion,
          newState
        )
      : Promise.resolve(),
    ledgerAndKeptCleanup,
    finalSaveCleanup,
  ]);
  clock.lap('journal settle, exports index');

  const durationMs = Date.now() - startTime;
  const unchangedCount =
    engine.diffCalculator.filterByType(changes, 'NO_CHANGE').length + actualCounts.skipped;

  return {
    stackName,
    created: actualCounts.created,
    updated: actualCounts.updated,
    deleted: actualCounts.deleted,
    deleteSkipped: actualCounts.deleteSkipped + journaledOrphansLeft,
    updatePartial: actualCounts.updatePartial,
    nestedUpdatePartial: actualCounts.nestedUpdatePartial,
    ...((actualCounts.crossPrefixKept ?? 0) > 0 && {
      crossPrefixKept: actualCounts.crossPrefixKept,
    }),
    ...((actualCounts.queuedRemovals ?? 0) > 0 && { queuedRemovals: actualCounts.queuedRemovals }),
    unchanged: unchangedCount,
    durationMs,
    outputs: buildDisplayOutputs(
      template,
      redactOutputs(engine.maskingDeps(), newState.outputs ?? {})
    ),
    attributeFallbackCount: engine.resolver.getPhysicalIdFallbackCount(),
  };
}
