import type { RolledBackCreate } from '../../../state/name-generation.js';
import type {
  StackOrphanRecord,
  StackState,
  SupersededResourceRecord,
} from '../../../types/state.js';
import {
  type ReplayDeleteMarks,
  replayDeleteMarks,
  revertGate,
} from '../../rollback-executor/replay-delete-marks.js';
import type { RevertWriteMarks } from '../../rollback-executor/revert-write-marks.js';

/** What the automatic rollback has done so far, read by each step's save. */
export interface RollbackProgress {
  readonly orphaned: readonly StackOrphanRecord[];
  readonly rolledBackCreates: readonly RolledBackCreate[];
  readonly superseded: readonly SupersededResourceRecord[];
  readonly revisionMoves: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

export interface RollbackStepSaves {
  /** Every save spreads `destroyUnsettled` from here. */
  readonly host: Pick<StackState, 'destroyUnsettled'>;
  readonly stackName: string;
  /** Built before the replay changes the records. */
  readonly reverts: RevertWriteMarks;
  /** Never throws: `false` when the body was not written. */
  save(progress: RollbackProgress): Promise<boolean>;
}

export interface RollbackStepHooks {
  readonly deleteMarks: ReplayDeleteMarks;
  readonly afterOp: (logicalId: string) => Promise<void>;
  readonly beforeRevert: (logicalId: string, hidden?: readonly string[]) => Promise<void>;
  readonly revertFailed: (logicalId: string) => void;
}

/** One save per step, in order; a marker save rides the same queue. */
export function rollbackStepHooks(
  steps: RollbackStepSaves,
  progress: RollbackProgress
): RollbackStepHooks {
  const { reverts } = steps;
  let chain: Promise<unknown> = Promise.resolve();
  const queue = (onStart?: () => void): Promise<boolean> => {
    const save = chain.then(() => {
      onStart?.();
      return steps.save(progress);
    });
    chain = save.catch(() => undefined);
    return save;
  };
  const deleteMarks = replayDeleteMarks(
    steps.host,
    async (onStart) => {
      if (!(await queue(onStart))) throw new Error('the state was not saved');
    },
    steps.stackName
  );
  return {
    deleteMarks,
    afterOp: async (logicalId) => {
      reverts.done(logicalId);
      deleteMarks.settle(logicalId);
      await queue();
    },
    revertFailed: (logicalId) => reverts.failed(logicalId),
    beforeRevert: revertGate(
      () => reverts,
      () => queue(),
      steps.stackName
    ),
  };
}
