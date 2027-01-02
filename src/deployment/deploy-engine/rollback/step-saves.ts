import type { RolledBackCreate } from '../../../state/name-generation.js';
import type {
  StackOrphanRecord,
  StackState,
  SupersededResourceRecord,
} from '../../../types/state.js';
import {
  type ReplayDeleteMarks,
  type RevertGate,
  replayDeleteMarks,
  revertGate,
} from '../../rollback-executor/replay-delete-marks.js';
import type { RevertWriteMarks } from '../../rollback-executor/revert-write-marks.js';
import type { LeftLiveRead, LeftLiveReaderCopy } from '../../../types/rollback-journal.js';

/** What the automatic rollback has done so far, read by each step's save. */
export interface RollbackProgress {
  readonly orphaned: readonly StackOrphanRecord[];
  readonly rolledBackCreates: readonly RolledBackCreate[];
  readonly superseded: readonly SupersededResourceRecord[];
  readonly revisionMoves: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** What the copies the rollback left live read (`leftLiveReadsOf`). */
  readonly leftLiveReads?: () => LeftLiveRead[];
  /** The copies it left live that no record names (`leftLiveCopiesOf`); seeds only `leaving`. */
  readonly leftLiveCopies?: (leaving?: boolean) => LeftLiveReaderCopy[];
}

export interface RollbackStepSaves {
  /** Every save spreads `destroyUnsettled` from here. */
  readonly host: Pick<StackState, 'destroyUnsettled'>;
  readonly stackName: string;
  /** Built before the replay changes the records. */
  readonly reverts: RevertWriteMarks;
  /** Never throws: `false` when the body was not written. */
  save(progress: RollbackProgress): Promise<boolean>;
  /** Never throws; runs before each save, so a re-run knows the copies this rollback re-created. */
  saveRecreatedCopies?(progress: RollbackProgress): Promise<void>;
  /** Without a segment, what the last step left live declines the final save. */
  flushReads?(progress: RollbackProgress): Promise<void>;
  /** What it left live did not reach the journal: no save may drop the records of it. */
  readsUnsaved?(): boolean;
  /** The reads its segment holds: a settle replacing that segment carries them on. */
  savedReads?(): LeftLiveRead[];
  /** The copies the rollback left that no record names, as its last step leaves them. */
  leftCopies?(): LeftLiveReaderCopy[];
}

export interface RollbackStepHooks {
  readonly deleteMarks: ReplayDeleteMarks;
  readonly afterOp: (logicalId: string) => Promise<void>;
  readonly revertGate: RevertGate;
  /** Whether the last step's save landed. */
  readonly saved: () => boolean;
  /** After the last step: what a failure in it left live reaches the journal before the final save. */
  readonly flushEvidence: () => Promise<void>;
}

/** The saves run one at a time, in order; a marker save rides the same queue. */
export function rollbackStepHooks(
  steps: RollbackStepSaves,
  progress: RollbackProgress
): RollbackStepHooks {
  const { reverts } = steps;
  let chain: Promise<unknown> = Promise.resolve();
  let landed = false;
  // Steps that run together share the save that has not started yet.
  let waiting: { save: Promise<boolean>; onStart: Array<() => void> } | undefined;
  const queue = (onStart?: () => void): Promise<boolean> => {
    if (waiting !== undefined) {
      if (onStart !== undefined) waiting.onStart.push(onStart);
      return waiting.save;
    }
    const starts = onStart === undefined ? [] : [onStart];
    const save = chain.then(async () => {
      waiting = undefined;
      for (const start of starts) start();
      await steps.saveRecreatedCopies?.(progress);
      return steps.save(progress);
    });
    waiting = { save, onStart: starts };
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
      landed = await queue();
    },
    saved: () => landed,
    flushEvidence: async () => {
      waiting = undefined;
      const flush = chain.then(async () => {
        await steps.saveRecreatedCopies?.(progress);
        await steps.flushReads?.(progress);
      });
      chain = flush.catch(() => undefined);
      await chain;
    },
    revertGate: revertGate(
      () => reverts,
      () => queue(),
      steps.stackName
    ),
  };
}
