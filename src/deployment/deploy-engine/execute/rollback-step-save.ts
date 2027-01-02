import { hasRunLinks } from '../../rollback-executor/recreated-copy-vouch.js';
import { crossStackReadsForPartialSave } from '../../deploy-engine.js';
import { supersededAfterRollback, withoutSuperseded } from '../../superseded-resources.js';
import {
  STATE_SCHEMA_VERSION_CURRENT,
  type ResourceState,
  type StackOrphanRecord,
  type StackState,
  type SupersededResourceRecord,
  exportNamesCarriedFrom,
  stackInstanceIdCarriedFrom,
  orphansAfterRollback,
  skippedOutputsCarriedFrom,
} from '../../../types/state.js';
import { retiredAfterRollback, type RolledBackCreate } from '../../../state/name-generation.js';
import { movedOutputs, recreatedCopiesSaver } from '../../rollback-executor/revision-readers.js';
import { leftLiveReadsWriter, unsavedCopies } from '../../rollback-executor/left-live-reads.js';
import { RevertWriteMarks } from '../../rollback-executor/revert-write-marks.js';
import type { CompletedOperation } from '../../rollback-executor.js';
import { displacedKeyRecorder } from '../../retained-readoption.js';
import { withPendingHolds } from '../../pending-key-holds.js';
import {
  retryStateSaveOverOwnWrite,
  StateOverwriteRefusedError,
} from '../../../state/state-save-conflict.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import type { RollbackProgress, RollbackStepSaves } from '../rollback/step-saves.js';
import type { DeployRun } from './run.js';

export interface RolledBackParts {
  orphans: readonly StackOrphanRecord[];
  creates: readonly RolledBackCreate[];
  superseded: readonly SupersededResourceRecord[];
  revisionMoves: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined;
}

/** The body every save of the automatic rollback writes, a step's or the last. */
export function postRollbackStateOf(
  engine: DeployRun['engine'],
  stackName: string,
  currentState: StackState,
  resources: Record<string, ResourceState>,
  parts: RolledBackParts
): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: engine.stackRegion,
    stackName: currentState.stackName,
    resources,
    outputs: movedOutputs(currentState, parts.revisionMoves, stackName, engine.logger, 'rollback'),
    ...exportNamesCarriedFrom(currentState),
    ...skippedOutputsCarriedFrom(currentState),
    ...orphansAfterRollback(currentState, [...parts.orphans]),
    ...stackInstanceIdCarriedFrom(withoutSuperseded(currentState)),
    ...supersededAfterRollback(
      currentState,
      { supersededResources: [...parts.superseded] },
      resources
    ),
    ...retiredAfterRollback(currentState, [...parts.orphans], [...parts.creates]),
    ...crossStackReadsForPartialSave(
      currentState,
      engine.recordedImports,
      engine.recordedOutputReads,
      engine.crossStackReadKeyNormalizer()
    ),
    lastModified: Date.now(),
  };
}

/** Saves after each step of the automatic rollback, so a kill leaves the steps it took recorded. */
export function rollbackStepSaves(
  engine: DeployRun['engine'],
  stackName: string,
  currentState: StackState,
  newResources: Record<string, ResourceState>,
  completedOperations: readonly CompletedOperation[],
  holds: readonly SupersededResourceRecord[],
  etag: { current: string | undefined },
  /** The timestamp of this attempt's journal segment, when it was written. */
  segmentTimestamp?: number
): RollbackStepSaves {
  const keepDisplacedKeys = displacedKeyRecorder(stackName, engine.logger);
  const noOlderSegment = engine.journalSegmentsAtStart?.length === 0;
  const evidence =
    segmentTimestamp === undefined
      ? undefined
      : {
          saver: recreatedCopiesSaver(
            engine.stateBackend,
            stackName,
            engine.stackRegion,
            engine.logger
          ),
          at: {
            timestamp: segmentTimestamp,
            ...(engine.options.eventRecorder?.runId !== undefined && {
              runId: engine.options.eventRecorder.runId,
            }),
          },
          reads: leftLiveReadsWriter(
            engine.stateBackend,
            stackName,
            engine.stackRegion,
            engine.logger
          ),
        };
  evidence?.reads.at(evidence.at);
  const reverts = new RevertWriteMarks(completedOperations, newResources);
  // Another process wrote the record: no later step writes over it.
  let declined = false;
  let readsUnsaved = false;
  let last: RollbackProgress | undefined;
  // No segment to note what it left live on, or which copies it re-created: an older segment's
  // re-run would not know it (#9741). With no older segment, nothing reads the links.
  const declineUnjournaled = (progress: RollbackProgress): void => {
    if (
      evidence === undefined &&
      ((progress.leftLiveReads?.() ?? []).length > 0 ||
        (!noOlderSegment && hasRunLinks(progress.revisionMoves)))
    ) {
      declined = true;
      readsUnsaved = true;
    }
  };
  return {
    host: currentState,
    stackName,
    reverts,
    ...(evidence !== undefined && {
      saveRecreatedCopies: async (progress) => {
        if (declined) return;
        evidence.saver.replaying(progress.revisionMoves, evidence.at);
        // Unsaved re-create links: no later state save, and the journal is kept for a re-run.
        if (!(await evidence.saver.save())) {
          declined = true;
          readsUnsaved = true;
          return;
        }
        // Unsaved, no later step save may drop the record that is the only other note of it.
        // No segment older than this attempt's to hold them: no write for them (the pop drops all).
        const copies = noOlderSegment ? [] : (progress.leftLiveCopies?.(false) ?? []);
        if (!(await evidence.reads.write(progress.leftLiveReads?.() ?? [], copies))) {
          declined = true;
          readsUnsaved = true;
        }
      },
      savedReads: () => evidence.reads.held(),
    }),
    readsUnsaved: () => readsUnsaved,
    flushReads: async (progress) => {
      last = progress;
      if (evidence === undefined) declineUnjournaled(progress);
    },
    // Read at the pop, after the last step: a step's copy may still be put back or deleted.
    leftCopies: () =>
      evidence === undefined
        ? []
        : unsavedCopies(evidence.reads.savedCopies(), last?.leftLiveCopies?.() ?? []),
    save: async (progress) => {
      declineUnjournaled(progress);
      if (declined) return false;
      if (!(await keepDisplacedKeys(currentState, progress.orphaned))) return false;
      // The holds saved before the first step stand until the rollback's last save.
      const stepState = withPendingHolds(
        // A copy: another step may drop its record while this one is being written or retried.
        postRollbackStateOf(
          engine,
          stackName,
          currentState,
          { ...reverts.overlay(newResources) },
          {
            orphans: progress.orphaned,
            creates: progress.rolledBackCreates,
            superseded: progress.superseded,
            revisionMoves: progress.revisionMoves,
          }
        ),
        holds
      );
      try {
        etag.current = await engine.stateBackend.saveState(
          stackName,
          engine.stackRegion,
          engine.withParentInfo(stepState),
          { ...(etag.current !== undefined && { expectedEtag: etag.current }) }
        );
        return true;
      } catch {
        try {
          etag.current = await retryStateSaveOverOwnWrite(
            engine.stateBackend,
            stackName,
            engine.stackRegion,
            engine.withParentInfo(stepState)
          );
          return true;
        } catch (retryError) {
          if (retryError instanceof StateOverwriteRefusedError) declined = true;
          engine.logger.warn(
            safeMsg`Failed to save state after a rollback step: ${asIsMessage(describeAwsFailure(retryError).detail)}`
          );
          return false;
        }
      }
    },
  };
}
