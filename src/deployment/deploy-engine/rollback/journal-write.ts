import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { getCurrentSkipPrefix } from '../../../provisioning/resource-name.js';
import { getCdkdVersion } from '../../../state/deployment-events-store.js';
import type { RollbackJournalSegment } from '../../../types/rollback-journal.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import type { CompletedOperation, FailedOperation } from '../../rollback-executor.js';
import { maskOutputsByPosition } from '../noecho.js';
import type { RollbackDeps } from './deps.js';
import { redactOperationsForJournal } from './adopt-orphans.js';
import { trackJournalWrite } from '../../force-quit-journal.js';
import { noteChildProgress } from '../../prior-attempt-scope.js';
import {
  hasPendingCredentialMacs,
  settleRotatedCredentialMacs,
} from '../../rotated-credential-macs.js';

/**
 * Returns true only if THIS call appended; otherwise popping the newest segment removes an older
 * attempt's.
 */
export async function writeRollbackJournalSegment(
  deps: RollbackDeps,
  stackName: string,
  completedOperations: CompletedOperation[],
  failedOperations: FailedOperation[],
  reason: RollbackJournalSegment['reason'],
  initialDeploy: boolean,
  /**
   * A nested child's success segment is written even when empty: it tells the parent nothing needs
   * undoing.
   */
  nestedPending?: Pick<
    RollbackJournalSegment,
    'previousOutputs' | 'previousCrossStackReads' | 'previousDependencies' | 'templateDependencies'
  >
): Promise<boolean> {
  if (!nestedPending && completedOperations.length === 0 && failedOperations.length === 0) {
    return false;
  }
  noteChildProgress(stackName, 'written');
  const write = async (): Promise<void> => {
    // An interrupted run writes now: a MAC still pending is left out, which keeps the new copy.
    if (
      reason !== 'interrupted' &&
      hasPendingCredentialMacs(completedOperations) &&
      !deps.userInterrupted()
    ) {
      await settleRotatedCredentialMacs(completedOperations, () => deps.userInterrupted());
    }
    const redactedCompleted = redactOperationsForJournal(deps, completedOperations);
    const redactedFailed = redactOperationsForJournal(deps, failedOperations);
    const segment: RollbackJournalSegment = {
      ...(deps.options.eventRecorder?.runId !== undefined && {
        runId: deps.options.eventRecorder.runId,
      }),
      timestamp: Date.now(),
      reason,
      initialDeploy,
      ...(deps.options.roleArn && { roleArn: deps.options.roleArn }),
      cdkdVersion: getCdkdVersion(),
      skipPrefix: getCurrentSkipPrefix(),
      operations: redactedCompleted,
      ...(redactedFailed.length > 0 && { failedOperations: redactedFailed }),
      ...(nestedPending?.previousOutputs && {
        previousOutputs: {
          ...nestedPending.previousOutputs,
          outputs: maskOutputsByPosition(
            deps.noEchoRun(),
            deps.noEchoDeps(),
            nestedPending.previousOutputs.outputs
          ),
        },
      }),
      ...(nestedPending?.previousCrossStackReads && {
        previousCrossStackReads: nestedPending.previousCrossStackReads,
      }),
      ...(nestedPending?.previousDependencies && {
        previousDependencies: nestedPending.previousDependencies,
      }),
      ...(nestedPending?.templateDependencies && {
        templateDependencies: nestedPending.templateDependencies,
      }),
    };
    await deps.stateBackend.appendRollbackJournalSegment(stackName, deps.stackRegion, segment);
  };
  // Read before write() starts, so a throw here leaves no write promise unawaited.
  const trackedStack = deps.options.parentStackInfo === undefined ? stackName : undefined;
  try {
    await trackJournalWrite(write(), trackedStack);
    deps.logger.debug(safeMsg`Rollback journal segment written (${reason})`);
    return true;
  } catch (journalError) {
    deps.logger.warn(
      safeMsg`Failed to write rollback journal: ${asIsMessage(describeAwsFailure(journalError).detail)}. ` +
        safeMsg`'cdkd rollback' will NOT be able to revert this deploy — use ${proseQuoted(cdkdRemedy('cdkd deploy'))} to resume or ${proseQuoted(cdkdRemedy('cdkd destroy'))} to clean up.`
    );
    return false;
  }
}

export function replaceForceQuitSegmentFailedOperations(
  deps: RollbackDeps,
  stackName: string,
  failedOperations: FailedOperation[],
  segmentMatch: (segment: RollbackJournalSegment) => boolean
): Promise<void> {
  return deps.stateBackend.setRollbackJournalFailedOperations(
    stackName,
    deps.stackRegion,
    redactOperationsForJournal(deps, failedOperations),
    segmentMatch
  );
}
