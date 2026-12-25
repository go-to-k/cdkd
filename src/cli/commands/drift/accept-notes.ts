/**
 * An accepted key's capture notes go with the snapshot they described: the baseline is now AWS's
 * value, so `drift --revert` must not read it as a value the deploy replaced.
 */
import type { PropertyDrift } from '../../../analyzer/drift-calculator.js';
import type { ResourceState } from '../../../types/state.js';
import { setSentUnshownKeys, sentUnshownKeysOf } from '../../../state/sent-unshown-keys.js';

function topLevelKey(change: PropertyDrift): string {
  return String((change.keys ?? change.path.split('.'))[0]);
}

/** Mutates `record`. A key with a change the accept left out keeps its notes. */
export function withoutAcceptedNotes(
  record: ResourceState,
  changes: readonly PropertyDrift[],
  accepted: readonly PropertyDrift[]
): void {
  const taken = new Set(accepted);
  const partial = new Set(changes.filter((change) => !taken.has(change)).map(topLevelKey));
  const keys = new Set(accepted.map(topLevelKey).filter((key) => !partial.has(key)));
  if (keys.size === 0) return;
  setSentUnshownKeys(
    record,
    [...sentUnshownKeysOf(record)].filter((key) => !keys.has(key))
  );
  for (const field of ['sdkRemovalShownKeys', 'ccRemovalShownKeys'] as const) {
    const listed = record[field];
    if (!Array.isArray(listed)) continue;
    const left = listed.filter((key) => !keys.has(key));
    if (left.length > 0) record[field] = left;
    else delete record[field];
  }
}
