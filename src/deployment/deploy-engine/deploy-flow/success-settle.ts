import { redactOutputs } from '../masking.js';
import { maskCreateOnlyCredentialCopies } from '../../secret-redaction/create-only-credential-copies.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { settleJournalAfterSuccess } from '../rollback.js';
import { importableOutputs } from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { forgetRecordedCreateTokens } from '../../../provisioning/providers/create-token-ledger.js';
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
  const ledgerAndKeptCleanup = (async (): Promise<void> => {
    await warnOfUnrecordedCreates(
      engine,
      newState.resources,
      (logicalId) => changes.get(logicalId)?.changeType === 'CREATE'
    );
    await forgetRecordedCreateTokens(Object.keys(newState.resources));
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
      ? engine.exportIndexStore.updateForStack(
          stackName,
          engine.stackRegion,
          // Exports only: indexing every output would let a plain Output shadow a real export in
          // `Fn::ImportValue`.
          importableOutputs(
            maskCreateOnlyCredentialCopies(newState.resources, {
              ...newState,
              outputs: redactOutputs(engine.maskingDeps(), newState.outputs),
            })
          ),
          newState,
          engine.outputsRun.importedCredentialNeedles()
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
