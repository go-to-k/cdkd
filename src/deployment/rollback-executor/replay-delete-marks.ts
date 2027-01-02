/**
 * A replay step deletes a resource its record still names until the step's save: the
 * `destroyUnsettled` marker names the record from before the delete is sent, so a kill in between
 * leaves the next deploy a record to read in AWS first.
 */
import {
  type MarkerSave,
  ReplacementDeleteMarking,
} from '../deploy-engine/replacement/delete-marker.js';
import { deleteChangedNothing } from '../../provisioning/delete-started.js';
import type { ResourceState, StackState } from '../../types/state.js';
import type { UpdateContext } from '../../types/resource.js';
import { CdkdError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { markNonRetryable } from '../retryable-errors.js';
import type { RevertWriteMarks } from './revert-write-marks.js';
import type { FailedOperation, FailedOpReplayResult } from './types.js';
import { cdkdRemedy } from '../../utils/pasteable-command.js';

export interface ReplayDeleteMarks {
  /** Resolves once a saved marker names `logicalId`; a throw means send no delete. */
  beforeDelete(logicalId: string): Promise<void>;
  /** The record no longer names what the step deleted, or the delete changed nothing. */
  settle(logicalId: string): void;
  /** Resolves once the state as it stands is saved; a throw means it was not. */
  saveNow?(): Promise<void>;
  /** The marker this run started from names `logicalId` with a delete last sent no later than `at`. */
  heldMarkedBy?(logicalId: string, at: number): boolean;
  /** The record of `logicalId` names a resource the replay re-created; true while the marker names it. */
  noteRecreated?(logicalId: string): boolean;
  /** Drops the noted ids from the marker; true when it changed, so a save must carry it. */
  dropRecreated?(): boolean;
}

/** `host` is the object every save of the driver spreads `destroyUnsettled` from. */
export function replayDeleteMarks(
  host: Pick<StackState, 'destroyUnsettled'>,
  save: MarkerSave,
  stackName: string
): ReplayDeleteMarks {
  const marking = new ReplacementDeleteMarking();
  marking.bind(host, save, stackName, 'rollback');
  const recreated = new Set<string>();
  return {
    beforeDelete: (logicalId) => marking.beforeOldDelete(logicalId),
    settle: (logicalId) => marking.settle(logicalId),
    saveNow: () => save(() => undefined),
    heldMarkedBy: (logicalId, at) => marking.heldMarkedBy(logicalId, at),
    noteRecreated: (logicalId) => {
      if (!marking.holds(logicalId)) return false;
      recreated.add(logicalId);
      return true;
    },
    dropRecreated: () => {
      const changed = marking.dropHeld(recreated);
      recreated.clear();
      return changed;
    },
  };
}

/**
 * A re-create's saved record names the live resource again; the marker keeps naming it until its
 * segment is clean. `kept`: a failed op a re-run can recognise as restored stays journaled until then.
 */
export function noteRecreatedRecord(
  marks: ReplayDeleteMarks | undefined,
  logicalId: string,
  kept?: { op: FailedOperation; result: Pick<FailedOpReplayResult, 'settleAwaits'> }
): void {
  if (marks?.noteRecreated?.(logicalId) !== true || kept === undefined) return;
  const awaits = (kept.result.settleAwaits ??= []);
  if (!awaits.includes(kept.op)) awaits.push(kept.op);
}

/** Before a clean segment is popped: false when the save dropping its re-created ids did not land. */
export async function settleRecreated(
  marks: ReplayDeleteMarks | undefined,
  save: () => Promise<boolean>
): Promise<boolean> {
  if (marks?.dropRecreated?.() !== true) return true;
  return await save();
}

/** After a segment's replay returned; false when a stale name could not be saved away. */
export async function settleRevertMarks(
  reverts: RevertWriteMarks,
  resources: Record<string, ResourceState>,
  save: () => Promise<boolean>
): Promise<boolean> {
  return !reverts.settle(resources) || (await save());
}

/** Every replay delete of a resource a record names is sent through here. */
export async function markedReplayDelete<T>(
  marks: ReplayDeleteMarks | undefined,
  logicalId: string,
  send: () => Promise<T>
): Promise<T> {
  if (marks === undefined) return await send();
  await marks.beforeDelete(logicalId);
  try {
    return await send();
  } catch (error) {
    if (deleteChangedNothing(error)) marks.settle(logicalId);
    throw error;
  }
}

export interface RevertGate {
  /**
   * Before an in-place revert's update is sent: resolves once a saved body names its keys
   * unsettled (`reverts`' overlay); a failed save throws and the caller sends nothing.
   */
  beforeRevert(logicalId: string): Promise<void>;
  /** Before a reversal sends a delete or a create: its resource may no longer match the record. */
  noteSending(logicalId: string): void;
  /**
   * A revert skipped for a reused id, before its first send or after an attempt: save the record as
   * the skip leaves it, withdrawing the revert's marks when none of it was sent.
   */
  afterSkip(logicalId: string, sent: boolean): Promise<void>;
}

export function revertGate(
  reverts: () => RevertWriteMarks | undefined,
  save: () => Promise<boolean>,
  stackName: string
): RevertGate {
  let saved: RevertWriteMarks | undefined;
  return {
    beforeRevert: async (logicalId) => {
      const marks = reverts();
      if (marks === undefined || !marks.has(logicalId)) return;
      const admitted = marks.admit(logicalId);
      if ((saved !== marks || admitted) && !(await save())) {
        if (admitted) marks.unadmit(logicalId);
        throw markNonRetryable(
          new CdkdError(
            safeMsg`Could not record in the state of ${stackName} that the rollback reverts ${logicalId}, so its update was not sent. State keeps its record.`,
            'ROLLBACK_REVERT_MARK_UNSAVED'
          )
        );
      }
      saved = marks;
      marks.noteSent(logicalId);
    },
    noteSending: (logicalId) => reverts()?.noteSent(logicalId),
    afterSkip: async (logicalId, sent) => {
      const marks = reverts();
      if (!sent) marks?.withdraw(logicalId);
      if (!(await save())) {
        throw markNonRetryable(
          new CdkdError(
            safeMsg`Could not save the state of ${stackName} after the rollback skipped ${logicalId}. Its record may still name keys as unsettled; settle it with ${cdkdRemedy('cdkd deploy')} or ${cdkdRemedy('cdkd destroy')}.`,
            'ROLLBACK_REVERT_MARK_UNSAVED'
          )
        );
      }
    },
  };
}

/**
 * A revert's `update()` may replace the resource, deleting the one its record names; a
 * create-first replacement's `beforeOldDelete` is `replayInUpdateRepoint`'s.
 */
export function replayReplaceHooks(
  marks: ReplayDeleteMarks | undefined,
  logicalId: string,
  onReplace?: () => void
): Pick<UpdateContext, 'beforeReplace'> {
  if (marks === undefined && onReplace === undefined) return {};
  return {
    beforeReplace: async (order) => {
      onReplace?.();
      if (order === 'delete-first') await marks?.beforeDelete(logicalId);
    },
  };
}

/** The step's save carries the settle: by its `afterOp` the record names no deleted resource. */
export function settlingAfterOp(
  marks: ReplayDeleteMarks | undefined,
  afterOp: (logicalId: string) => Promise<void> | void
): (logicalId: string) => Promise<void> {
  return async (logicalId) => {
    marks?.settle(logicalId);
    await afterOp(logicalId);
  };
}
