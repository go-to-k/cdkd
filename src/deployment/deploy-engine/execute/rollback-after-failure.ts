import type { SecretResend } from '../../../types/state/resource-state.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import {
  performRollback,
  recoveryHint,
  proveRolledBackFirstDeploy,
  settleJournalAfterCleanRollback,
  settleNestedChildrenAfterCleanRollback,
  writeRollbackJournalSegment,
} from '../rollback.js';
import { secretNameBagFor } from '../masking.js';
import { withPrintingSecrets } from '../../resource-secrets-scope.js';
import { unionOfSecretBags } from '../../secret-redaction.js';
import { orphanRecordsPrintingBag } from '../../secret-name-needles.js';
import { supersededAfterRollback, withoutSuperseded } from '../../superseded-resources.js';
import { InterruptedError, crossStackReadsForPartialSave } from '../../deploy-engine.js';
import { isInterruptedWaitError } from '../../../provisioning/interrupt-watch.js';
import {
  STATE_SCHEMA_VERSION_CURRENT,
  type StackOrphanRecord,
  type StackState,
  type SupersededResourceRecord,
  exportNamesCarriedFrom,
  stackInstanceIdCarriedFrom,
  orphansAfterRollback,
  skippedOutputsCarriedFrom,
} from '../../../types/state.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import { deleteKeptKeyCommand } from '../../stack-access-keys.js';
import type { SettledNestedRows } from '../../nested-child-journal.js';
import type { FailedOperation } from '../../rollback-executor.js';
import { retiredAfterRollback, type RolledBackCreate } from '../../../state/name-generation.js';
import { owesSecret, secretResendOf } from '../../secret-resends.js';
import { settleChildOutputGenerations } from '../output-generations.js';
import {
  leavesHiddenMoves,
  restoredProducers,
  unrevertedMoves,
} from '../../rollback-executor/restored-producers.js';
import { dropUnsettledMarks, recordUnsettledMarks } from './helpers.js';
import {
  journalOwnUpdateMarks,
  ranOwnUpdateMarks,
  syncOwnUpdateMarks,
} from './own-update-marks.js';
import {
  deletedOutsideCdkdMessage,
  partitionDeletedOutsideCdkd,
} from '../../deleted-outside-cdkd.js';
import {
  revertFailedHasNothingToDo,
  revertSkipsFailedCreate,
  unaddressableFailedCreateMessage,
} from '../rollback/applied-nothing.js';
import { deletedOutsideReadDeps } from '../rollback/deleted-outside-read.js';
import { settleOwnPendingCreates } from '../rollback/own-pending-creates.js';
import type { DeployRun } from './run.js';
import { diagnoseBeforeRollback } from './diagnose-failure.js';
import { movedOutputs } from '../../rollback-executor/revision-readers.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { forgetRevertRefusals } from '../../rollback-executor/invalid-refusals.js';
import {
  retryStateSaveOverOwnWrite,
  StateOverwriteRefusedError,
} from '../../../state/state-save-conflict.js';
import { displacedKeyRecorder } from '../../retained-readoption.js';
import { pendingHoldRows } from '../../pending-key-holds.js';
import { savePendingHolds } from './pre-rollback-state.js';
import { withoutUnheldVersions } from '../../same-content-versions.js';

export function interruptedRemedy(parentStack: string | undefined, stackName: string): string {
  if (parentStack === undefined) return partialStateRemedy(stackName);
  return (
    'This is a nested stack: recover it through its top-level stack. ' +
    partialStateRemedy(parentStack.split('~')[0]!)
  );
}

function partialStateRemedy(stackName: string): string {
  const stack = { value: stackName, hole: 'stack' } as const;
  const matched = { ...stack, opts: { patternMatched: true } } as const;
  return (
    'Resume, revert, or clean up with one of:\n' +
    `  ${pasteableCommand('cdkd deploy', [matched]).command}\n` +
    `  ${pasteableCommand('cdkd rollback', [stack]).command}\n` +
    `  ${pasteableCommand('cdkd destroy', [matched]).command}`
  );
}

function warnRollbackNotStarted(
  engine: DeployRun['engine'],
  stackName: string,
  holds: readonly SupersededResourceRecord[],
  journaled: boolean
): void {
  const keys = holds
    .map(
      (h) =>
        safeMsg`${displayPhysicalId(h.state.resourceType, h.state.physicalId)} (${h.logicalId})`
    )
    .join(', ');
  const parentStack = engine.rollbackDeps().options.parentStackInfo?.parentStack;
  engine.logger.warn(
    safeMsg`The automatic rollback did not start: it would keep the access key(s) ${asIsMessage(keys)} for ` +
      `resources that may read them, and cdkd could not save that first. Nothing was reverted; ` +
      `the stack is as the failed deploy left it. ` +
      safeMsg`${asIsMessage(
        journaled
          ? recoveryHint(engine.rollbackDeps(), interruptedRemedy(parentStack, stackName))
          : `No rollback journal was written, so run ${proseQuoted(cdkdRemedy('cdkd deploy'))} to converge the stack.`
      )}`
  );
}

export async function rollbackFailedDeploy(
  run: DeployRun,
  error: unknown,
  initialDeploy: boolean,
  currentEtag: string | undefined
): Promise<void> {
  const { engine, stackName, currentState, newResources, completedOperations, failedOperations } =
    run;
  // True only after a journaled automatic rollback replays with no failures, skips or interrupt;
  // gates the journal deletion after the save.
  let autoRollbackClean = false;
  forgetRevertRefusals(stackName, engine.stackRegion);
  let autoRollbackJournaled = false;
  let replayedClean = false;
  let rollbackOrphans: StackOrphanRecord[] = [];
  let rollbackCreates: RolledBackCreate[] = [];
  let rollbackSuperseded: SupersededResourceRecord[] = [];
  let rollbackSettledNested: SettledNestedRows = new Map();
  let rollbackRemainingFailedOps: FailedOperation[] = failedOperations;
  let rollbackRevisionMoves: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined;
  let rollbackRegeneratedSecrets: ReadonlySet<string> | undefined;
  const rollbackOutputs = (state: StackState): StackState['outputs'] =>
    movedOutputs(state, rollbackRevisionMoves, stackName, engine.logger, 'rollback');

  /** A clean rollback that left no failed operation also left no journal. */
  const keepFirstDeployProof = async (): Promise<void> => {
    // A nested stack records its reads itself, and takes its proof from here.
    const reads =
      engine.recordedImports.length + engine.recordedOutputReads.length > 0 ||
      [...run.changes.values()].some((c) => c.resourceType === 'AWS::CloudFormation::Stack');
    if (!initialDeploy || engine.options.noRollback || !reads) return;
    const nothingSent = completedOperations.length + failedOperations.length === 0;
    // With an operation left, a missing journal means its write failed: never claim it settled.
    if (!nothingSent && !(autoRollbackClean && rollbackRemainingFailedOps.length === 0)) return;
    try {
      const left = await engine.stateBackend.loadRollbackJournal(stackName, engine.stackRegion);
      if (left === null) await proveRolledBackFirstDeploy(engine.rollbackDeps(), stackName);
    } catch (journalError) {
      engine.logger.debug(
        safeMsg`Could not record the rolled-back first deploy: ${describeAwsFailure(journalError).summary}`
      );
    }
  };

  const ownRunMarked = (op: FailedOperation): boolean =>
    (op.updatedViaSdk !== true && ranOwnUpdateMarks(engine, op.logicalId)) ||
    op.replacementAttempt === 'old-delete-sent';

  // Judge a wrapped InterruptedError by interruptCause, not its class: a nested child's
  // sibling-failure one must still roll back.
  if (
    error instanceof InterruptedError ||
    isInterruptedWaitError(error) ||
    engine.interruptCause === 'user'
  ) {
    await writeRollbackJournalSegment(
      engine.rollbackDeps(),
      stackName,
      completedOperations,
      failedOperations,
      'interrupted',
      initialDeploy
    );
    engine.logger.info(
      // asIsMessage keeps cdkd's own line breaks; the stack name is already gated by
      // pasteableCommand.
      safeMsg`Partial state saved (${Object.keys(newResources).length} resources). ${asIsMessage(
        interruptedRemedy(engine.rollbackDeps().options.parentStackInfo?.parentStack, stackName)
      )}`
    );
    throw error;
  }

  if (engine.options.noRollback) {
    await writeRollbackJournalSegment(
      engine.rollbackDeps(),
      stackName,
      completedOperations,
      failedOperations,
      'no-rollback-failure',
      initialDeploy
    );
    await diagnoseBeforeRollback(engine, stackName, run.failuresToDiagnose);
    engine.logger.warn('Deployment failed. --no-rollback is set, skipping rollback.');
    engine.logger.warn(
      safeMsg`Partial state has been saved. ${asIsMessage(
        recoveryHint(engine.rollbackDeps(), partialStateRemedy(stackName))
      )}`
    );
  } else {
    // The segment is written first so a rollback that dies partway stays resumable.
    autoRollbackJournaled = await writeRollbackJournalSegment(
      engine.rollbackDeps(),
      stackName,
      completedOperations,
      failedOperations,
      'auto-rollback-started',
      initialDeploy
    );
    await diagnoseBeforeRollback(engine, stackName, run.failuresToDiagnose);
    const holds = pendingHoldRows(completedOperations, newResources);
    if (holds.length > 0) {
      const hold = autoRollbackJournaled
        ? await savePendingHolds(engine, stackName, currentState, newResources, holds, currentEtag)
        : ({ saved: false } as const);
      if (!hold.saved) {
        warnRollbackNotStarted(engine, stackName, holds, autoRollbackJournaled);
        return;
      }
      currentEtag = hold.etag;
    }
    const rollbackFailedOps = autoRollbackJournaled
      ? await settleOwnPendingCreates(
          engine,
          stackName,
          currentState,
          newResources,
          failedOperations
        )
      : failedOperations;
    settleChildOutputGenerations(engine, newResources);
    const beforeRollback = { ...newResources };
    const rollbackResult = await performRollback(
      engine.rollbackDeps(),
      completedOperations,
      newResources,
      stackName,
      currentState,
      rollbackFailedOps,
      currentState.orphans ?? [],
      {
        runMarks: (logicalId) => ({
          names: engine.unsettledMarks.get(logicalId) ?? new Set(),
          items: engine.unsettledItemMarks.get(logicalId) ?? new Map(),
        }),
        stillRunning: (logicalId) => engine.inFlightBodies.get(logicalId),
        recordMarks: (logicalId) => recordUnsettledMarks(engine, newResources, logicalId),
        onReverted: (logicalId, settled) => dropUnsettledMarks(engine, logicalId, settled),
      },
      autoRollbackJournaled
    );
    replayedClean =
      rollbackResult.failures === 0 && rollbackResult.skipped === 0 && !rollbackResult.interrupted;
    engine.secretsRun.owing = owesSecret(newResources);
    engine.secretsRun.updatesUndone =
      replayedClean &&
      !engine.secretsRun.updateInDoubt &&
      !leavesHiddenMoves(completedOperations, rollbackResult.putBack);
    for (const id of restoredProducers(
      completedOperations,
      beforeRollback,
      newResources,
      rollbackResult.putBack
    )) {
      engine.secretsRun.owedReaders.delete(id);
    }
    for (const op of completedOperations) {
      const left = unrevertedMoves(op).flatMap(([key]): Array<[string, SecretResend]> => {
        const mark = secretResendOf(newResources[op.logicalId], key);
        return mark === undefined ? [] : [[key, mark]];
      });
      if (left.length > 0) engine.secretsRun.unrevertedReaders.set(op.logicalId, new Map(left));
    }
    // A skipped op was not reverted, so its journal segment must be kept.
    autoRollbackClean =
      autoRollbackJournaled &&
      rollbackResult.failures === 0 &&
      rollbackResult.skipped === 0 &&
      !rollbackResult.interrupted;
    const ownMarksChanged = syncOwnUpdateMarks(engine, [
      ...new Set([...rollbackFailedOps, ...rollbackResult.remainingFailedOps]),
    ]);
    if (autoRollbackJournaled && !autoRollbackClean) {
      await journalOwnUpdateMarks(engine, stackName, ownMarksChanged);
    }
    if (rollbackResult.interrupted) {
      // Without the flag that command drops the record of the failed operation unreverted.
      const needsFlag = rollbackResult.remainingFailedOps.some(
        (op) => !revertFailedHasNothingToDo(op)
      );
      const remedy = autoRollbackJournaled
        ? recoveryHint(
            engine.rollbackDeps(),
            'The rollback journal keeps them; finish the rollback with: ' +
              pasteableCommand('cdkd rollback', [
                {
                  value: (
                    engine.rollbackDeps().options.parentStackInfo?.parentStack ?? stackName
                  ).split('~')[0]!,
                  hole: 'stack',
                },
                ...(needsFlag ? [{ literal: '--revert-failed' }] : []),
              ]).command
          )
        : '';
      engine.logger.warn(
        safeMsg`The automatic rollback was interrupted before it reverted every operation. ${remedy}`
      );
    }
    if (rollbackResult.failures === 0 && rollbackResult.skipped > 0) {
      engine.logger.warn(
        safeMsg`The automatic rollback could not revert ${rollbackResult.skipped} operation(s) ` +
          `(see the warnings above; each is recorded as a ROLLBACK_RESOURCE_SKIPPED event).` +
          (autoRollbackJournaled ? ` The rollback journal keeps them.` : '')
      );
      if (
        autoRollbackJournaled &&
        engine.options.parentStackInfo === undefined &&
        rollbackResult.remainingFailedOps.some((op) => op.changeType !== 'DELETE')
      ) {
        const { gone, kept } = await partitionDeletedOutsideCdkd(
          deletedOutsideReadDeps(engine.rollbackDeps()),
          rollbackResult.remainingFailedOps,
          ownRunMarked
        );
        for (const op of gone) engine.logger.warn(deletedOutsideCdkdMessage(op, false));
        const actionable = kept.some((op) => !revertFailedHasNothingToDo(op));
        if (!actionable) {
          for (const op of kept.filter(revertSkipsFailedCreate)) {
            engine.logger.warn(unaddressableFailedCreateMessage(op));
          }
        }
        if (actionable) {
          engine.logger.warn(
            safeMsg`The record of the operation that failed is kept too. Revert it with: ${
              pasteableCommand('cdkd rollback', [
                { value: stackName, hole: 'stack' },
                { literal: '--revert-failed' },
              ]).command
            }`
          );
        }
      }
    }
    rollbackOrphans = rollbackResult.orphaned;
    rollbackCreates = rollbackResult.rolledBackCreates;
    rollbackSuperseded = rollbackResult.superseded;
    rollbackSettledNested = rollbackResult.settledNested;
    rollbackRemainingFailedOps = rollbackResult.remainingFailedOps;
    rollbackRevisionMoves = rollbackResult.revisionMoves;
    rollbackRegeneratedSecrets = rollbackResult.regeneratedSecrets;
  }

  // Only once every reader is back: one left forward may still return to an earlier version.
  if (autoRollbackClean) {
    Object.assign(newResources, withoutUnheldVersions(newResources, currentState));
  }
  if (replayedClean) settleRevertedReplacements(engine, rollbackRemainingFailedOps);

  // If rollback deleted resources, state must reflect it, or the next deploy thinks they still
  // exist.
  recordUnsettledMarks(engine, newResources);
  const keptKeysRecorded = await displacedKeyRecorder(stackName, engine.logger)(
    currentState,
    rollbackOrphans
  );
  if (!keptKeysRecorded) {
    engine.logger.warn(
      'State was not saved after the rollback; it still records the deploy before the rollback. ' +
        (autoRollbackJournaled
          ? safeMsg`The rollback journal is kept: run ${proseQuoted(cdkdRemedy('cdkd rollback'))} to record the rollback.`
          : safeMsg`Run ${proseQuoted(cdkdRemedy('cdkd deploy'))} to converge the stack.`)
    );
    return;
  }
  try {
    const postRollbackState: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: engine.stackRegion,
      stackName: currentState.stackName,
      resources: newResources,
      outputs: rollbackOutputs(currentState),
      ...exportNamesCarriedFrom(currentState),
      ...skippedOutputsCarriedFrom(currentState),
      ...orphansAfterRollback(currentState, rollbackOrphans),
      ...stackInstanceIdCarriedFrom(withoutSuperseded(currentState)),
      ...supersededAfterRollback(
        currentState,
        { supersededResources: rollbackSuperseded },
        newResources
      ),
      ...retiredAfterRollback(currentState, rollbackOrphans, rollbackCreates),
      ...crossStackReadsForPartialSave(
        currentState,
        engine.recordedImports,
        engine.recordedOutputReads,
        engine.crossStackReadKeyNormalizer()
      ),
      lastModified: Date.now(),
    };
    await engine.stateBackend.saveState(
      stackName,
      engine.stackRegion,
      engine.withParentInfo(postRollbackState),
      {
        ...(currentEtag !== undefined && { expectedEtag: currentEtag }),
      }
    );
    engine.logger.debug('State saved after deployment failure');
    if (autoRollbackClean) {
      await settleNestedChildrenAfterCleanRollback(
        engine.rollbackDeps(),
        stackName,
        rollbackSettledNested,
        await settleJournalAfterCleanRollback(
          engine.rollbackDeps(),
          stackName,
          rollbackRemainingFailedOps,
          initialDeploy,
          rollbackRevisionMoves,
          ownRunMarked,
          rollbackRegeneratedSecrets
        )
      );
    }
    await keepFirstDeployProof();
  } catch (saveError) {
    // Retry only over this process's own last write; never overwrite another process's record.
    engine.logger.debug(
      safeMsg`Retrying state save after rollback (ETag mismatch): ${asIsMessage(describeAwsFailure(saveError).detail)}`
    );
    try {
      recordUnsettledMarks(engine, newResources);
      const postRollbackState: StackState = {
        version: STATE_SCHEMA_VERSION_CURRENT,
        region: engine.stackRegion,
        stackName: currentState.stackName,
        resources: newResources,
        outputs: rollbackOutputs(currentState),
        ...exportNamesCarriedFrom(currentState),
        ...skippedOutputsCarriedFrom(currentState),
        ...orphansAfterRollback(currentState, rollbackOrphans),
        ...stackInstanceIdCarriedFrom(withoutSuperseded(currentState)),
        ...supersededAfterRollback(
          currentState,
          { supersededResources: rollbackSuperseded },
          newResources
        ),
        ...retiredAfterRollback(currentState, rollbackOrphans, rollbackCreates),
        ...crossStackReadsForPartialSave(
          currentState,
          engine.recordedImports,
          engine.recordedOutputReads,
          engine.crossStackReadKeyNormalizer()
        ),
        lastModified: Date.now(),
      };
      await retryStateSaveOverOwnWrite(
        engine.stateBackend,
        stackName,
        engine.stackRegion,
        engine.withParentInfo(postRollbackState)
      );
      engine.logger.debug('State saved after deployment failure (retry succeeded)');
      if (autoRollbackClean) {
        await settleNestedChildrenAfterCleanRollback(
          engine.rollbackDeps(),
          stackName,
          rollbackSettledNested,
          await settleJournalAfterCleanRollback(
            engine.rollbackDeps(),
            stackName,
            rollbackRemainingFailedOps,
            initialDeploy,
            rollbackRevisionMoves,
            ownRunMarked,
            rollbackRegeneratedSecrets
          )
        );
      }
      await keepFirstDeployProof();
    } catch (retryError) {
      engine.logger.warn(
        safeMsg`Failed to save state after rollback: ${asIsMessage(describeAwsFailure(retryError).detail)}${asIsMessage(
          !(retryError instanceof StateOverwriteRefusedError)
            ? ''
            : autoRollbackJournaled
              ? `. The rollback journal is kept; run ${proseQuoted(cdkdRemedy('cdkd rollback'))} once no other cdkd process is working on this stack.`
              : '. No rollback journal was written, so cdkd rollback cannot replay it.'
        )}`
      );
      for (const entry of rollbackSuperseded) {
        withPrintingSecrets(
          unionOfSecretBags([
            secretNameBagFor(engine.secretsRun, entry.logicalId),
            orphanRecordsPrintingBag([entry]),
          ]),
          () =>
            engine.logger.warn(
              entry.heldForCredentialReaders !== undefined
                ? safeMsg`  ${entry.logicalId}'s new ${entry.state.resourceType} ` +
                    safeMsg`(${displayPhysicalId(entry.state.resourceType, entry.state.physicalId)}) the rollback kept for its readers is recorded as kept, but the rollback's result is not. ` +
                    safeMsg`Recover the state first: the rollback journal is kept, and ${proseQuoted(cdkdRemedy(pasteableCommand('cdkd rollback', [{ value: (engine.rollbackDeps().options.parentStackInfo?.parentStack ?? stackName).split('~')[0]!, hole: 'stack' }]).command))} records the result. ` +
                    safeMsg`Do not delete it while a reader may use it: move every reader off it first, then run ${proseQuoted(deleteKeptKeyCommand(entry.state))}.`
                : safeMsg`  ${entry.logicalId}'s new ${entry.state.resourceType} ` +
                    safeMsg`(${displayPhysicalId(entry.state.resourceType, entry.state.physicalId)}) the rollback left to delete is NOT recorded: ` +
                    'delete it manually.'
            )
        );
      }
    }
  }
}

/** A failed replacement a clean rollback reverted no longer leaves a record of a deleted resource. */
function settleRevertedReplacements(
  engine: DeployRun['engine'],
  remaining: readonly FailedOperation[]
): void {
  const unreverted = new Set(remaining.map((op) => op.logicalId));
  const marking = engine.replacementRun.deleteMarking;
  for (const logicalId of [...marking.marked]) {
    if (!unreverted.has(logicalId)) marking.settle(logicalId);
  }
}
