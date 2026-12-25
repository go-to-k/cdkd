import type { ResourceState } from '../../types/state.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';
import { withSecretResends } from '../secret-resends.js';
import type { SecretResend } from '../../types/state/resource-state.js';
import { hiddenMovesOf } from './secret-moves.js';
import type { CompletedOperation } from './types.js';

/**
 * The producers of `ops` whose rollback put their properties back. A restore writes a new record:
 * two masks compare equal also where the restore was refused.
 */
export function restoredProducers(
  ops: readonly CompletedOperation[],
  before: Readonly<Record<string, ResourceState>>,
  resources: Readonly<Record<string, ResourceState>>,
  putBack: ReadonlySet<string> = new Set()
): Set<string> {
  return new Set(
    ops.flatMap((op) => {
      const { logicalId, changeType, previousState } = op;
      return changeType === 'UPDATE' &&
        (putBack.has(logicalId) || hiddenMovesOf(op).length === 0) &&
        previousState !== undefined &&
        Object.hasOwn(resources, logicalId) &&
        resources[logicalId] !== before[logicalId] &&
        keyOrderFreeJson(resources[logicalId]?.properties) ===
          keyOrderFreeJson(previousState.properties)
        ? [logicalId]
        : [];
    })
  );
}

/**
 * Marks each reader that no longer agrees with its producer: it kept what the producer returned to
 * the deploy and the rollback put the producer back, or the other way round.
 */
export function markUnrevertedReaders(
  ops: readonly CompletedOperation[],
  before: Readonly<Record<string, ResourceState>>,
  resources: Record<string, ResourceState>,
  restored: ReadonlySet<string>,
  leftAsHeld: ReadonlyMap<string, ReadonlySet<string>> = new Map()
): void {
  const updated = new Set(ops.flatMap((op) => (op.changeType === 'UPDATE' ? [op.logicalId] : [])));
  for (const op of ops) {
    const { logicalId } = op;
    const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
    if (record === undefined) continue;
    const reads = record.dependencies ?? [];
    const revertedKeys =
      record === before[logicalId]
        ? () => false
        : (key: string) => !leftAsHeld.get(logicalId)?.has(key);
    const anyRestored = reads.some((id) => restored.has(id));
    const kept = reads.filter((id) => updated.has(id) && !restored.has(id)).sort();
    resources[logicalId] = withSecretResends(
      record,
      hiddenMovesOf(op).flatMap(([key, how]): Array<[string, SecretResend]> => {
        if (!revertedKeys(key)) return anyRestored ? [[key, { move: 'unknown' }]] : [];
        return kept.length === 0
          ? []
          : [[key, { move: how === 'producer' ? 'moved' : 'unknown', producers: kept }]];
      })
    );
  }
}

/** The marks for what this update sent and its rollback could not show as put back. */
export function unrevertedMoves(op: CompletedOperation): Array<[string, SecretResend]> {
  return hiddenMovesOf(op).map(([key]) => [key, { move: 'unknown' }]);
}
