import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../retryable-errors.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { ResourceState } from '../../types/state.js';
import { classifyRollbackOp } from './plan.js';
import { stringDependencies } from './replay-completed-settle.js';
import { shownLogicalId } from './messages.js';
import { withRevisionReaderProperties, type RevisionMoves } from './revision-readers.js';
import { replayRunOperations, replayRunView } from './replay-view.js';
import { classifyFailedOp } from './plan/failed-ops.js';
import type { CompletedOperation, FailedOperation } from './types.js';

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

/** Any act but a skip can change what a newer reader reads: its copy, id, attributes or revision. */
const acts = (verdict: string): boolean => !verdict.startsWith('skip-');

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
}): NewerReaderHit | undefined {
  const { stateResources } = args;
  if (args.newerIds.size === 0) return undefined;
  // Listed copies matter only when a step notes a re-created copy, which classifying never does.
  const view = replayRunView(args.moves, () => []);
  const operations = replayRunOperations(args.operations, stateResources, view);
  const orphans = new Set(args.orphanLogicalIds);
  const verdictOf = (op: CompletedOperation): string =>
    classifyRollbackOp(withRevisionReaderProperties(op, args.moves), stateResources, orphans, view);
  const owned = (id: string): boolean =>
    operations.some((op) => {
      if (op.logicalId !== id) return false;
      const verdict = verdictOf(op);
      if (!OWNING_VERDICTS.has(verdict)) return false;
      return (
        verdict !== 'revert' ||
        !stringDependencies(op.previousState?.dependencies).some((dep) => orphans.has(dep))
      );
    });
  const acting = new Set([
    ...operations.filter((op) => acts(verdictOf(op))).map((op) => op.logicalId),
    ...args.failedOperations
      .filter((op) => acts(classifyFailedOp(op, stateResources, args.failedOperations, args.moves)))
      .map((op) => op.logicalId),
  ]);
  if (acting.size === 0) return undefined;
  // An `--orphan` reader is left out only while this run's replays hold everything it reads here.
  const heldForOrphan = (id: string): boolean => {
    const held = args.orphanedReaders?.get(id);
    return (
      held !== undefined &&
      stringDependencies(stateResources[id]?.dependencies).every(
        (dep) => !acting.has(dep) || held.has(dep)
      )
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
