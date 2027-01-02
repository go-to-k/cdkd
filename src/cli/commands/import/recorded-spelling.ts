import { LOWER_CASE_NAME_TYPES, storedName } from '../../../provisioning/stored-name.js';
import type { StackState } from '../../../types/state.js';
import { recordedCopies } from '../../../deployment/rollback-executor/retained-copies.js';

export type IdSpelling = (resourceType: string, physicalId: string) => string;

/**
 * The spelling an import records for an id: the one a record of the stack already has for the same
 * resource, so the stack never holds two spellings of it, else the one AWS stores.
 */
export function recordedSpelling(state: StackState | null | undefined): IdSpelling {
  return (resourceType, physicalId) => {
    const stored = storedName(resourceType, physicalId);
    if (!LOWER_CASE_NAME_TYPES.has(resourceType) || state == null) return stored;
    for (const record of recordedCopies(state.resources ?? {}, state)) {
      if (
        record?.resourceType === resourceType &&
        typeof record.physicalId === 'string' &&
        storedName(resourceType, record.physicalId) === stored
      ) {
        return record.physicalId;
      }
    }
    return stored;
  };
}
