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
import type { StackState } from '../../types/state.js';
import type { UpdateContext } from '../../types/resource.js';
import { CdkdError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { markNonRetryable } from '../retryable-errors.js';
import type { RevertWriteMarks } from './revert-write-marks.js';

export interface ReplayDeleteMarks {
  /** Resolves once a saved marker names `logicalId`; a throw means send no delete. */
  beforeDelete(logicalId: string): Promise<void>;
  /** The record no longer names what the step deleted, or the delete changed nothing. */
  settle(logicalId: string): void;
  /** Resolves once the state as it stands is saved; a throw means it was not. */
  saveNow?(): Promise<void>;
  /** The step recorded a live resource under `logicalId`; `settleRecorded` unmarks it. */
  recorded?(logicalId: string): void;
  /**
   * Once the replay is clean, as the automatic rollback's `settleRevertedReplacements` does;
   * answers whether the marker changed, so a save is owed.
   */
  settleRecorded?(): boolean;
}

/** `host` is the object every save of the driver spreads `destroyUnsettled` from. */
export function replayDeleteMarks(
  host: Pick<StackState, 'destroyUnsettled'>,
  save: MarkerSave,
  stackName: string
): ReplayDeleteMarks {
  const marking = new ReplacementDeleteMarking();
  marking.bind(host, save, stackName, 'rollback');
  const recorded = new Set<string>();
  return {
    beforeDelete: (logicalId) => marking.beforeOldDelete(logicalId),
    settle: (logicalId) => marking.settle(logicalId),
    saveNow: () => save(() => undefined),
    recorded: (logicalId) => recorded.add(logicalId),
    settleRecorded: () => {
      if (recorded.size === 0) return false;
      marking.dropSuspects(recorded);
      recorded.clear();
      return true;
    },
  };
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

/**
 * Before an in-place revert's update is sent: resolves once a saved body names its keys
 * unsettled (`reverts`' overlay); a failed save throws and the caller sends nothing.
 */
export function revertGate(
  reverts: () => RevertWriteMarks | undefined,
  save: () => Promise<boolean>,
  stackName: string
): (logicalId: string) => Promise<void> {
  let saved: RevertWriteMarks | undefined;
  return async (logicalId) => {
    const marks = reverts();
    if (marks === undefined || !marks.has(logicalId) || saved === marks) return;
    if (!(await save())) {
      throw markNonRetryable(
        new CdkdError(
          safeMsg`Could not record in the state of ${stackName} that the rollback reverts ${logicalId}, so its update was not sent. State keeps its record.`,
          'ROLLBACK_REVERT_MARK_UNSAVED'
        )
      );
    }
    saved = marks;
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
