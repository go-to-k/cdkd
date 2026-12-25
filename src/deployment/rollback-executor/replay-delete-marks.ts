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

export interface ReplayDeleteMarks {
  /** Resolves once a saved marker names `logicalId`; a throw means send no delete. */
  beforeDelete(logicalId: string): Promise<void>;
  /** The record no longer names what the step deleted, or the delete changed nothing. */
  settle(logicalId: string): void;
}

/** `host` is the object every save of the driver spreads `destroyUnsettled` from. */
export function replayDeleteMarks(
  host: Pick<StackState, 'destroyUnsettled'>,
  save: MarkerSave,
  stackName: string
): ReplayDeleteMarks {
  const marking = new ReplacementDeleteMarking();
  marking.bind(host, save, stackName, 'rollback');
  return {
    beforeDelete: (logicalId) => marking.beforeOldDelete(logicalId),
    settle: (logicalId) => marking.settle(logicalId),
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

/** A revert's `update()` may replace the resource, deleting the one its record names. */
export function replayReplaceHooks(
  marks: ReplayDeleteMarks | undefined,
  logicalId: string
): Pick<UpdateContext, 'beforeReplace' | 'beforeOldDelete'> {
  if (marks === undefined) return {};
  return {
    beforeReplace: async (order) => {
      if (order === 'delete-first') await marks.beforeDelete(logicalId);
    },
    beforeOldDelete: () => marks.beforeDelete(logicalId),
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
