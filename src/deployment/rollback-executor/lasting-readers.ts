import type { ResourceState } from '../../types/state.js';
import type { CompletedOperation } from './types.js';

/**
 * An op with one of these writes its record back in place, or reads it as already written back:
 * none can be held. A reversal or delete can be held by readers no check here can predict, so its
 * op never excuses the record.
 */
const OWNING_ACTIONS: ReadonlySet<string> = new Set([
  'revert',
  'restore-policies',
  'skip-already-done',
]);

/**
 * Records a newer journal segment's deploy wrote that read the target: its rollback may have left
 * them on that deploy's copy. Verdicts are read live at each check.
 */
export function supersededReaderCheck(scope: {
  operations: readonly CompletedOperation[];
  stateResources: Record<string, ResourceState>;
  newerIds: ReadonlySet<string> | undefined;
  verdictNow: (op: CompletedOperation) => string;
}): (target: CompletedOperation) => string[] {
  const { operations, stateResources } = scope;
  return (target) =>
    [...(scope.newerIds ?? [])]
      .filter(
        (id) =>
          id !== target.logicalId &&
          Object.hasOwn(stateResources, id) &&
          stateResources[id]?.dependencies?.includes(target.logicalId) === true &&
          !operations.some((op) => op.logicalId === id && OWNING_ACTIONS.has(scope.verdictNow(op)))
      )
      .sort();
}
