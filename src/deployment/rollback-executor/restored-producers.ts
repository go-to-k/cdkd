import type { ResourceState } from '../../types/state.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';
import { withResendMarks } from '../passed-secret-marks.js';
import type { CompletedOperation } from './types.js';

/**
 * The producers of `ops` whose rollback put their properties back. A restore writes a new record:
 * two masks compare equal also where the restore was refused.
 */
export function restoredProducers(
  ops: readonly CompletedOperation[],
  before: Readonly<Record<string, ResourceState>>,
  resources: Readonly<Record<string, ResourceState>>
): Set<string> {
  return new Set(
    ops.flatMap(({ logicalId, changeType, previousState, sentUnprovenMask, producerMovedKeys }) =>
      changeType === 'UPDATE' &&
      sentUnprovenMask !== true &&
      !producerMovedKeys?.length &&
      previousState !== undefined &&
      Object.hasOwn(resources, logicalId) &&
      resources[logicalId] !== before[logicalId] &&
      keyOrderFreeJson(resources[logicalId]?.properties) ===
        keyOrderFreeJson(previousState.properties)
        ? [logicalId]
        : []
    )
  );
}

/** Marks each reader that kept what its producer returned to the deploy the rollback undid. */
export function markUnrevertedReaders(
  ops: readonly CompletedOperation[],
  before: Readonly<Record<string, ResourceState>>,
  resources: Record<string, ResourceState>
): void {
  for (const { logicalId, producerMovedKeys } of ops) {
    const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
    if (record === undefined || record !== before[logicalId]) continue;
    if (producerMovedKeys?.length) {
      resources[logicalId] = withResendMarks(record, producerMovedKeys);
    }
  }
}
