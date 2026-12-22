import {
  isGlobalType,
  redactedSiblingsOf,
  stateWithoutRedactedSiblingMembers,
} from '../../deployment/sibling-redacted-baselines.js';
import type { StackState } from '../../types/state.js';

/**
 * By region, every redacted sibling record this process read or wrote. A save may itself drop such
 * a record, or hold a baseline of a resource another stack's record writes into.
 */
type Siblings = ReturnType<typeof redactedSiblingsOf>;
export type RedactedSiblingsSeen = Map<
  string,
  Record<string, { stackName: string; record: Siblings[string] }>
>;

export function noteRedactedSiblings(
  seen: RedactedSiblingsSeen,
  stackName: string,
  region: string,
  state: StackState
): void {
  if (typeof state !== 'object' || state === null) return;
  for (const [key, record] of Object.entries(redactedSiblingsOf(state))) {
    const inRegion = seen.get(region) ?? {};
    seen.set(region, inRegion);
    // Keyed by value too: a record this process rewrote still names what the old one hid.
    const id = JSON.stringify([stackName, key, record.physicalId, record.properties]);
    inRegion[id] = { stackName, record };
  }
}

export function withoutSeenRedactedSiblings(
  seen: RedactedSiblingsSeen,
  stackName: string,
  region: string,
  state: StackState
): StackState {
  noteRedactedSiblings(seen, stackName, region, state);
  const siblings: Siblings = {};
  for (const [from, records] of seen) {
    for (const [id, { stackName: owner, record }] of Object.entries(records)) {
      if (from !== region && !isGlobalType(record.resourceType)) continue;
      const own = from === region && owner === stackName;
      // This stack's current records are read from `state` itself.
      siblings[from === region ? id : `${from} ${id}`] = own ? { ...record, past: true } : record;
    }
  }
  return stateWithoutRedactedSiblingMembers(state, siblings);
}
