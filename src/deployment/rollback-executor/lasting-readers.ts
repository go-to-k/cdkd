import type { ResourceState } from '../../types/state.js';
import type { CompletedOperation } from './types.js';

/**
 * An op with one of these will revert its record, or reads it as already reverted. A CREATE's
 * delete and a re-adopt are left out: no replay order meets one pending at a reader check, and
 * leaving one out only keeps a copy.
 */
const OWNING_ACTIONS: ReadonlySet<string> = new Set([
  'revert',
  'restore-policies',
  'reverse-replacement',
  'skip-already-done',
]);

/** A lasting reader of the op's copy makes the rollback leave these as the deploy made them. */
const HOLDABLE_ACTIONS: ReadonlySet<string> = new Set([
  'reverse-replacement',
  'reverse-replacement-readopt',
]);

/**
 * Readers that keep a target's new copy after this segment's replay: records a newer segment's
 * deploy wrote, and this segment's own ops whose reversal or delete a lasting reader will hold.
 * Verdicts are read live at each check; a cycle counts as held (the safe direction).
 */
export function lastingReaderChecks(scope: {
  operations: readonly CompletedOperation[];
  stateResources: Record<string, ResourceState>;
  /** Logical ids a newer journal segment's deploy wrote. */
  newerIds: ReadonlySet<string> | undefined;
  verdictNow: (op: CompletedOperation) => string;
  keptCreatesOf: (target: CompletedOperation) => string[];
  listedReadersOf: (target: CompletedOperation) => string[];
}): {
  supersededReadersOf: (target: CompletedOperation) => string[];
  heldReadersOf: (target: CompletedOperation) => string[];
} {
  const { operations, stateResources } = scope;
  const readsTarget = (id: string, target: CompletedOperation): boolean =>
    Object.hasOwn(stateResources, id) &&
    stateResources[id]?.dependencies?.includes(target.logicalId) === true;

  function supersededReadersOf(target: CompletedOperation, seen = new Set<string>()): string[] {
    const visited = new Set([...seen, target.logicalId]);
    return [...(scope.newerIds ?? [])]
      .filter(
        (id) =>
          !visited.has(id) &&
          readsTarget(id, target) &&
          !operations.some((op) => op.logicalId === id && ownsRecordNow(op))
      )
      .sort();
  }
  function heldReadersOf(target: CompletedOperation, seen = new Set<string>()): string[] {
    const visited = new Set([...seen, target.logicalId]);
    return [
      ...new Set(
        operations
          .filter(
            (op) =>
              op.logicalId !== target.logicalId &&
              readsTarget(op.logicalId, target) &&
              HOLDABLE_ACTIONS.has(scope.verdictNow(op)) &&
              (visited.has(op.logicalId) || lastingReadersOf(op, visited).length > 0)
          )
          .map((op) => op.logicalId)
      ),
    ].sort();
  }
  function lastingReadersOf(target: CompletedOperation, seen: Set<string>): string[] {
    return [
      ...new Set([
        ...scope.keptCreatesOf(target),
        ...scope.listedReadersOf(target),
        ...supersededReadersOf(target, seen),
        ...heldReadersOf(target, seen),
      ]),
    ];
  }
  /** A held reversal still owns its record here: `heldReadersOf` counts it as a reader instead. */
  function ownsRecordNow(op: CompletedOperation): boolean {
    return OWNING_ACTIONS.has(scope.verdictNow(op));
  }
  return {
    supersededReadersOf: (target) => supersededReadersOf(target),
    heldReadersOf: (target) => heldReadersOf(target),
  };
}
