import type { ResourceState } from '../../types/state.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';
import type { CompletedOperation } from './types.js';

/** The producers of `ops` whose rollback put their properties back. */
export function restoredProducers(
  ops: readonly CompletedOperation[],
  resources: Readonly<Record<string, ResourceState>>
): Set<string> {
  return new Set(
    ops.flatMap(({ logicalId, changeType, previousState }) =>
      changeType === 'UPDATE' &&
      previousState !== undefined &&
      Object.hasOwn(resources, logicalId) &&
      keyOrderFreeJson(resources[logicalId]?.properties) ===
        keyOrderFreeJson(previousState.properties)
        ? [logicalId]
        : []
    )
  );
}
