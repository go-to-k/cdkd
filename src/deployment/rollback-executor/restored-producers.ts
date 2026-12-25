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
 * Marks each reader that kept what its producer returned to the deploy, where the rollback put that
 * producer back. Otherwise the two agree.
 */
export function markUnrevertedReaders(
  ops: readonly CompletedOperation[],
  before: Readonly<Record<string, ResourceState>>,
  resources: Record<string, ResourceState>,
  restored: ReadonlySet<string>
): void {
  if (restored.size === 0) return;
  for (const op of ops) {
    const { logicalId } = op;
    const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
    if (record === undefined || record !== before[logicalId]) continue;
    if (!(record.dependencies ?? []).some((id) => restored.has(id))) continue;
    resources[logicalId] = withSecretResends(record, unrevertedMoves(op));
  }
}

/** The marks for what this update sent and its rollback could not show as put back. */
export function unrevertedMoves(op: CompletedOperation): Array<[string, SecretResend]> {
  return hiddenMovesOf(op).map(([key]) => [key, { move: 'unknown' }]);
}
