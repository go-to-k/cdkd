import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../retryable-errors.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { ResourceState } from '../../types/state.js';
import { classifyRollbackOp, deepEqual } from './plan.js';
import { stringDependencies } from './replay-completed-settle.js';
import { shownLogicalId } from './messages.js';
import {
  withMovedDependencyValues,
  withRevisionReaderProperties,
  type RevisionMoves,
} from './revision-readers.js';
import { replayRunOperations, replayRunView } from './replay-view.js';
import { classifyFailedOp } from './plan/failed-ops.js';
import type {
  CompletedOperation,
  FailedOpActionKind,
  FailedOperation,
  RollbackActionKind,
} from './types.js';

export const ROLLBACK_SEGMENT_READ_BY_NEWER = 'ROLLBACK_SEGMENT_READ_BY_NEWER';

/**
 * Verdicts that leave the record as the older deploy left it. A `revert` does only while nothing
 * it reads is under `--orphan`: a reader held behind an orphaned copy (#9401) keeps it as it is.
 */
const OWNING_VERDICTS: ReadonlySet<string> = new Set([
  'revert',
  'restore-policies',
  'skip-already-done',
]);

/**
 * What each verdict does to the record's resource. `drop` moves off a copy (a delete or a
 * reversal), which an `--orphan` hold keeps; `change` alters it in place, which no hold stops.
 * An orphan, a skip or an unrecoverable delete leaves AWS as it is; a refusal raises its own error.
 */
type Act = 'drop' | 'change' | 'none';
const ACT: Readonly<Record<RollbackActionKind | FailedOpActionKind, Act>> = {
  delete: 'drop',
  'delete-with-final-snapshot': 'drop',
  'orphan-retain': 'none',
  'orphan-flag': 'none',
  revert: 'change',
  'restore-policies': 'change',
  'reverse-replacement': 'drop',
  'reverse-replacement-readopt': 'drop',
  'skip-already-done': 'none',
  'skip-mismatch': 'none',
  'skip-absent': 'none',
  'refuse-replacement-routing': 'none',
  'refuse-stale-update': 'none',
  'unrecoverable-delete': 'none',
  'revert-failed-update': 'change',
  'delete-failed-create': 'drop',
  'delete-failed-create-with-final-snapshot': 'drop',
  'orphan-failed-create-retain': 'none',
  'skip-failed-unknown': 'none',
  'skip-failed-noop': 'none',
  'skip-failed-replaced-deleted': 'none',
  'recreate-failed-replaced-deleted': 'drop',
  'skip-failed-superseded': 'none',
  'skip-failed-mismatch': 'none',
  'skip-failed-absent': 'none',
  'skip-failed-type-change': 'none',
};

export interface NewerReaderHit {
  /** The record a newer segment's deploy wrote. */
  reader: string;
  /** The id this segment's rollback acts on, which `reader` reaches. */
  target: string;
}

/**
 * Before a segment runs: a record a newer segment's deploy wrote that this segment does not leave
 * as the older deploy left it may still read that deploy's copies, so nothing it depends on may be
 * acted on here. Verdicts are the run's own (`replay-view.ts`); where one cannot be predicted the
 * check takes the refusing side.
 */
export function newerReaderHit(args: {
  /** As journaled: the run's view maps them as the replay does. */
  operations: readonly CompletedOperation[];
  /** The failed ops this segment's passes replay. */
  failedOperations: readonly FailedOperation[];
  stateResources: Record<string, ResourceState>;
  newerIds: ReadonlySet<string>;
  orphanLogicalIds: ReadonlySet<string>;
  moves: RevisionMoves;
  /** This run's `--orphan` readers (`orphanReaders`): what each reads every segment holds. */
  orphanedReaders?: ReadonlyMap<string, ReadonlySet<string>>;
  /** The preview's: a link only a live read at run time decides counts, as in its plan. */
  preview?: boolean;
}): NewerReaderHit | undefined {
  const { stateResources } = args;
  if (args.newerIds.size === 0) return undefined;
  // Listed copies matter only when a step notes a re-created copy, which classifying never does.
  const view = replayRunView(args.moves, () => [], args.preview === true);
  const operations = replayRunOperations(args.operations, stateResources, view);
  const orphans = new Set(args.orphanLogicalIds);
  const verdictOf = (op: CompletedOperation): RollbackActionKind =>
    classifyRollbackOp(withRevisionReaderProperties(op, args.moves), stateResources, orphans, view);
  const owned = (id: string): boolean =>
    operations.some((op) => {
      if (op.logicalId !== id) return false;
      const verdict = verdictOf(op);
      if (!OWNING_VERDICTS.has(verdict)) return false;
      if (verdict === 'revert') {
        return !stringDependencies(op.previousState?.dependencies).some((dep) => orphans.has(dep));
      }
      // Only a record still as this segment leaves it: a later deploy may have changed it since.
      const current = stateResources[id];
      return (
        current !== undefined &&
        op.previousState !== undefined &&
        deepEqual(
          withMovedDependencyValues(current, current.properties, args.moves),
          withMovedDependencyValues(current, op.previousState.properties, args.moves)
        )
      );
    });
  const acting = new Map<string, Exclude<Act, 'none'>>();
  const note = (id: string, act: Act) => {
    if (act !== 'none') acting.set(id, acting.get(id) === 'change' ? 'change' : act);
  };
  for (const op of operations) note(op.logicalId, ACT[verdictOf(op)]);
  // The failed-op pass takes no `--orphan` hold: its drop counts as a change, which none stops.
  for (const op of args.failedOperations) {
    const act = ACT[classifyFailedOp(op, stateResources, args.failedOperations, args.moves)];
    note(op.logicalId, act === 'drop' ? 'change' : act);
  }
  if (acting.size === 0) return undefined;
  // `orphanReaders` keeps a copy from being dropped, never from a change: an `--orphan` reader is
  // left out only while every act on what it reads here is a drop the run holds.
  const heldForOrphan = (id: string): boolean => {
    const held = args.orphanedReaders?.get(id);
    return (
      held !== undefined &&
      stringDependencies(stateResources[id]?.dependencies).every((dep) => {
        const act = acting.get(dep);
        return act === undefined || (act === 'drop' && held.has(dep));
      })
    );
  };
  // Only through records a newer deploy wrote and this segment leaves: any other record is the
  // older deploy's, whose own dependencies this segment's ordering already serves.
  const unowned = new Set(
    [...args.newerIds].filter(
      (id) => Object.hasOwn(stateResources, id) && !heldForOrphan(id) && !owned(id)
    )
  );
  const reachedFrom = new Map<string, string>();
  const queue: string[] = [];
  for (const id of [...unowned].sort()) {
    reachedFrom.set(id, id);
    queue.push(id);
  }
  while (queue.length > 0) {
    const id = queue.shift()!;
    const reader = reachedFrom.get(id)!;
    for (const dep of stringDependencies(stateResources[id]?.dependencies)) {
      if (dep !== reader && acting.has(dep)) return { reader, target: dep };
      if (!unowned.has(dep) || reachedFrom.has(dep)) continue;
      reachedFrom.set(dep, reader);
      queue.push(dep);
    }
  }
  return undefined;
}

export function newerReaderRefusal(
  hit: NewerReaderHit,
  stackName: string,
  nestedChild: boolean
): CdkdError {
  return markNonRetryable(
    new CdkdError(
      safeMsg`Not rolling back this journal segment: ${shownLogicalId(hit.reader)}, which a newer ` +
        safeMsg`deploy wrote and its rollback left in state, depends on ${shownLogicalId(hit.target)}, ` +
        `which this segment's rollback would change while that newer resource may still read ` +
        `what the newer deploy left. Nothing was changed, and no older segment was replayed. ` +
        (nestedChild
          ? `Re-deploy the top-level stack to converge it; its success sets the journal aside.`
          : safeMsg`Run ${proseQuoted(cdkdRemedy('cdkd deploy', stackName), '`')} to converge ` +
            `the stack; its success sets the journal aside.`),
      ROLLBACK_SEGMENT_READ_BY_NEWER
    )
  );
}
