import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { getCurrentSkipPrefix } from '../../../provisioning/resource-name.js';
import { getCdkdVersion } from '../../../state/deployment-events-store.js';
import type { LeftLiveRead, RollbackJournalSegment } from '../../../types/rollback-journal.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { isSettledWithOrphan } from '../../rollback-executor/journaled-orphans.js';
import type { CompletedOperation, FailedOperation } from '../../rollback-executor.js';
import { maskOutputsByPosition } from '../noecho.js';
import type { RollbackDeps } from './deps.js';
import { redactOperationsForJournal } from './adopt-orphans.js';
import { isCheckpointSegment } from '../execute/journal-checkpoint.js';
import { trackJournalWrite } from '../../force-quit-journal.js';
import { noteChildProgress } from '../../prior-attempt-scope.js';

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
    | 'previousOutputs'
    | 'previousCrossStackReads'
    | 'previousNestedStackTags'
    | 'previousConditionVerdicts'
    | 'previousDependencies'
    | 'templateDependencies'
  >,
  regeneratedSecrets?: ReadonlySet<string>,
  /** The segment's key: the automatic rollback saves its evidence on it by this. */
  timestamp = Date.now(),
  /** What the run left live reading a custom resource's id, carried onto the new segment. */
  leftLiveReads: readonly LeftLiveRead[] = [],
  /** Runs before the write is sent: a write whose answer is lost can still have landed. */
  onSend?: () => void
): Promise<boolean> {
  // An empty clean segment is written for a first deploy only: see `proveRolledBackFirstDeploy`.
  const proof = reason === 'auto-rollback-clean' && initialDeploy;
  if (!nestedPending && !proof && completedOperations.length + failedOperations.length === 0) {
    await dropJournalCheckpoint(deps, stackName);
    return false;
  }
  noteChildProgress(stackName, 'written');
  const redactedCompleted = redactOperationsForJournal(deps, completedOperations);
  const redactedFailed = redactOperationsForJournal(deps, failedOperations);
  try {
    const segment: RollbackJournalSegment = {
      ...(deps.options.eventRecorder?.runId !== undefined && {
        runId: deps.options.eventRecorder.runId,
      }),
      timestamp,
      reason,
      initialDeploy,
      ...(deps.options.roleArn && { roleArn: deps.options.roleArn }),
      cdkdVersion: getCdkdVersion(),
      skipPrefix: getCurrentSkipPrefix(),
      operations: redactedCompleted,
      ...(redactedFailed.length > 0 && { failedOperations: redactedFailed }),
      ...(regeneratedSecrets !== undefined && { regeneratedSecrets: [...regeneratedSecrets] }),
      ...(leftLiveReads.length > 0 && { leftLiveReads: [...leftLiveReads] }),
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
      ...(nestedPending?.previousNestedStackTags && {
        previousNestedStackTags: nestedPending.previousNestedStackTags,
      }),
      ...(nestedPending?.previousConditionVerdicts && {
        previousConditionVerdicts: nestedPending.previousConditionVerdicts,
      }),
      ...(nestedPending?.previousDependencies && {
        previousDependencies: nestedPending.previousDependencies,
      }),
      ...(nestedPending?.templateDependencies && {
        templateDependencies: nestedPending.templateDependencies,
      }),
    };
    const cleared = deps.clearedLeftovers?.() ?? [];
    const replaces = ownCheckpoint(deps);
    const replaced = [...(deps.journalCheckpoint?.().timestamps ?? [])];
    if (replaces !== undefined) noteChildProgress(stackName, 'replaced');
    onSend?.();
    const append = deps.stateBackend.appendRollbackJournalSegment(
      stackName,
      deps.stackRegion,
      segment,
      cleared.length === 0 ? undefined : (op, of) => isSettledWithOrphan(cleared, of, op),
      () => deps.savedRecords?.(stackName) ?? {},
      ...(replaces === undefined ? [] : [replaces])
    );
    await trackJournalWrite(
      append,
      deps.options.parentStackInfo === undefined ? stackName : undefined
    );
    const checkpoint = deps.journalCheckpoint?.();
    for (const old of replaced) {
      checkpoint?.replaced.add(old);
      checkpoint?.timestamps.delete(old);
    }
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

function ownCheckpoint(deps: RollbackDeps): ReturnType<typeof isCheckpointSegment> {
  const checkpoint = deps.journalCheckpoint?.();
  return checkpoint && isCheckpointSegment(checkpoint, deps.options.eventRecorder?.runId);
}

/** Best-effort: one that stays is still named by the checkpoint, and the state save supersedes it. */
export async function dropJournalCheckpoint(deps: RollbackDeps, stackName: string): Promise<void> {
  const drop = ownCheckpoint(deps);
  if (drop === undefined) return;
  try {
    const { stateBackend, stackRegion } = deps;
    if ((await stateBackend.dropRollbackJournalSegments(stackName, stackRegion, drop)) === 0)
      return;
    deps.journalCheckpoint?.().timestamps.clear();
    noteChildProgress(stackName, 'replaced');
  } catch (error) {
    deps.logger.debug(
      safeMsg`Could not drop the journal entry written before the credentials expire: ${describeAwsFailure(error).summary}`
    );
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
