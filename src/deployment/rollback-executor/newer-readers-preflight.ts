import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../retryable-errors.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { ResourceState } from '../../types/state.js';
import { classifyRollbackOp } from './plan.js';
import { stringDependencies } from './replay-completed-settle.js';
import { shownLogicalId } from './messages.js';
import {
  replayMovesOf,
  withRevisionReaderProperties,
  type RevisionMoves,
} from './revision-readers.js';
import type { CompletedOperation, FailedOperation } from './types.js';

export const ROLLBACK_SEGMENT_READ_BY_NEWER = 'ROLLBACK_SEGMENT_READ_BY_NEWER';

/** Verdicts that write the record back in place, or read it as written back: none deletes a copy. */
const OWNING_VERDICTS: ReadonlySet<string> = new Set([
  'revert',
  'restore-policies',
  'skip-already-done',
]);

/** Verdicts whose step deletes or replaces the record's copy. */
const COPY_DELETING_VERDICTS: ReadonlySet<string> = new Set([
  'delete',
  'delete-with-final-snapshot',
  'reverse-replacement',
  'reverse-replacement-readopt',
]);

export interface NewerReaderHit {
  /** The record a newer segment's deploy wrote. */
  reader: string;
  /** The id this segment's rollback would delete or replace a copy of, which `reader` reaches. */
  target: string;
}

/**
 * Before a segment runs: a record a newer segment's deploy wrote that this segment does not put
 * back may still be on that deploy's copy, so nothing it reaches through its dependencies may
 * lose a copy here. Whether a newer replay held it is not knowable from the journal alone.
 */
export function newerReaderHit(args: {
  operations: readonly CompletedOperation[];
  failedOperations: readonly FailedOperation[];
  stateResources: Record<string, ResourceState>;
  newerIds: ReadonlySet<string>;
  orphanLogicalIds: ReadonlySet<string>;
  moves: RevisionMoves;
}): NewerReaderHit | undefined {
  const { operations, stateResources } = args;
  if (args.newerIds.size === 0) return undefined;
  const view = replayMovesOf(args.moves);
  const orphans = new Set(args.orphanLogicalIds);
  const verdictOf = (op: CompletedOperation): string =>
    classifyRollbackOp(withRevisionReaderProperties(op, args.moves), stateResources, orphans, view);
  const owned = (id: string): boolean =>
    operations.some((op) => op.logicalId === id && OWNING_VERDICTS.has(verdictOf(op)));
  const deleting = new Set([
    ...operations
      .filter((op) => {
        const verdict = verdictOf(op);
        return (
          COPY_DELETING_VERDICTS.has(verdict) ||
          (verdict === 'revert' && op.oldPhysicalIdLeftForCleanup === true)
        );
      })
      .map((op) => op.logicalId),
    ...args.failedOperations.map((op) => op.logicalId),
  ]);
  if (deleting.size === 0) return undefined;
  // One BFS over the records' dependencies, each id visited once.
  const reachedFrom = new Map<string, string>();
  const queue: string[] = [];
  for (const id of [...args.newerIds].sort()) {
    if (!Object.hasOwn(stateResources, id) || owned(id) || reachedFrom.has(id)) continue;
    reachedFrom.set(id, id);
    queue.push(id);
  }
  while (queue.length > 0) {
    const id = queue.shift()!;
    const reader = reachedFrom.get(id)!;
    const record = Object.hasOwn(stateResources, id) ? stateResources[id] : undefined;
    for (const dep of stringDependencies(record?.dependencies)) {
      if (dep !== reader && deleting.has(dep)) return { reader, target: dep };
      if (reachedFrom.has(dep)) continue;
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
        `whose copy this segment's rollback would delete or replace while that newer copy may ` +
        `still read it. Nothing was changed, and no older segment was replayed. ` +
        (nestedChild
          ? `Re-deploy the top-level stack to converge it; its success sets the journal aside.`
          : safeMsg`Run ${proseQuoted(cdkdRemedy('cdkd deploy', stackName), '`')} to converge ` +
            `the stack; its success sets the journal aside.`),
      ROLLBACK_SEGMENT_READ_BY_NEWER
    )
  );
}
