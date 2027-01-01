import type { ResourceState } from '../../../types/state.js';
import type { CompletedOperation, FailedOperation } from '../types.js';
import { revertMayMoveRevision } from '../revision-readers.js';
import { isReplacementOp } from './classify.js';
import { recreatesDeletedOld } from './failed-ops.js';
import { removedByOwnUpdate } from '../../deleted-outside-cdkd.js';
import { isCustomResourceType } from '../../export-change-guard.js';

type JournaledOp = CompletedOperation | FailedOperation;

/**
 * Whether the run's step for `op` may move a value its readers hold, whatever the plan predicts
 * it does: a reversal or re-create may answer a new id (replay-completed.ts `repointReaders`,
 * replay-failed-replaced-deleted.ts `noteRecreatedOldMove`), an in-place revert may mint a new
 * revision (`noteRevisionMove`). The plan cannot know the id AWS answers, so it never narrows this.
 */
export function mayMoveReaders(
  op: JournaledOp,
  view: Record<string, ResourceState>,
  /** The pass the op replays in: a journaled failed op may lack its optional fields. */
  failed: boolean = isFailedOp(op)
): boolean {
  if (op.changeType !== 'UPDATE' || op.previousState === undefined) return false;
  const current = Object.hasOwn(view, op.logicalId) ? view[op.logicalId] : undefined;
  if (failed) {
    const f = op as FailedOperation;
    // A failed update that may have removed its own resource, which the rollback re-creates.
    return (
      recreatesDeletedOld(f) ||
      removedByOwnUpdate(f, current) ||
      isReplacementOp(op) ||
      isCustomResourceType(op.resourceType)
    );
  }
  // A custom resource's revert may answer another physical id (replay-moved-id-cleanup.ts).
  return (
    isReplacementOp(op) ||
    revertMayMoveRevision(op as CompletedOperation) ||
    isCustomResourceType(op.resourceType)
  );
}

function isFailedOp(op: JournaledOp): op is FailedOperation {
  return 'attemptedProperties' in op;
}

function dependenciesOf(record: { dependencies?: unknown } | undefined): string[] {
  return Array.isArray(record?.dependencies)
    ? record.dependencies.filter((d): d is string => typeof d === 'string')
    : [];
}

/**
 * Every resource a move from `seeds` may reach, by logical id, with the moving ids it depends on.
 * The run moves only a reader that records a dependency on what moved (revision-readers.ts
 * `readersToRepoint`, `withRevisionReaderProperties`), and a moved reader may move its own readers
 * in turn, so the closure follows recorded dependencies: a record's, and each journaled op's old
 * record's.
 */
export function movedReaders(
  seeds: Iterable<string>,
  view: Record<string, ResourceState>,
  ops: readonly JournaledOp[],
  /** Dependencies a nested child's revert puts back (nested-child-journal.ts `previousDependencies`). */
  restored: ReadonlyMap<string, readonly string[]> = new Map()
): Map<string, string[]> {
  const dependents = new Map<string, Set<string>>();
  const add = (id: string, deps: readonly string[]): void => {
    for (const dep of deps) {
      if (dep === id) continue;
      let set = dependents.get(dep);
      if (set === undefined) dependents.set(dep, (set = new Set()));
      set.add(id);
    }
  };
  for (const [id, record] of Object.entries(view)) add(id, dependenciesOf(record));
  for (const op of ops) add(op.logicalId, dependenciesOf(op.previousState));
  for (const [id, deps] of restored) add(id, deps);
  const out = new Map<string, Set<string>>();
  const queue = [...new Set(seeds)];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const id = queue.shift()!;
    for (const reader of dependents.get(id) ?? []) {
      let upstreams = out.get(reader);
      if (upstreams === undefined) out.set(reader, (upstreams = new Set()));
      upstreams.add(id);
      if (!seen.has(reader)) {
        seen.add(reader);
        queue.push(reader);
      }
    }
  }
  return new Map([...out].map(([id, ups]) => [id, [...ups].sort()]));
}
