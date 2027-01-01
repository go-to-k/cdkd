import type { ResourceState } from '../../types/state.js';
import type { CompletedOperation } from './types.js';

/** The update a re-point sends a reader: its record, restored onto its own copy. */
export function readerRepointOp(logicalId: string, record: ResourceState): CompletedOperation {
  return {
    logicalId,
    changeType: 'UPDATE',
    resourceType: record.resourceType,
    provisionedBy: record.provisionedBy,
    physicalId: record.physicalId,
    previousState: record,
  };
}
