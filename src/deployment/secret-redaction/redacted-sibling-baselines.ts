import {
  redactedSiblingsAmong,
  storedBaselineWithoutRedactedSiblings,
} from '../../provisioning/sibling-owned-members/redacted-siblings.js';
import type { ResourceState, StackState } from '../../types/state.js';
import { leavesInOrderOf } from './off-template-echo.js';
import { carryRedactionMarks } from './pairs.js';

type Siblings = ReturnType<typeof redactedSiblingsAmong>;

export function recordWithoutRedactedSiblingMembers(
  record: ResourceState,
  siblings: Parameters<typeof storedBaselineWithoutRedactedSiblings>[1]
): ResourceState {
  const observed = storedBaselineWithoutRedactedSiblings(record, siblings);
  if (observed === undefined) return record;
  const next: ResourceState = {
    ...record,
    observedProperties: carryRedactionMarks(record.observedProperties, observed),
  };
  if (record.observedMaskedLeaves !== undefined) {
    next.observedMaskedLeaves = leavesInOrderOf(observed, record);
  }
  return next;
}

/** Copies only the records it changes. */
export function resourcesWithoutRedactedSiblingMembers<
  R extends Readonly<Record<string, ResourceState>>,
>(resources: R, siblings: Siblings = redactedSiblingsAmong(Object.entries(resources ?? {}))): R {
  if (Object.keys(siblings).length === 0) return resources;
  let out: Record<string, ResourceState> | undefined;
  for (const [logicalId, record] of Object.entries(resources)) {
    const healed = recordWithoutRedactedSiblingMembers(record, siblings);
    if (healed === record) continue;
    out ??= { ...resources };
    out[logicalId] = healed;
  }
  return (out ?? resources) as R;
}

const DROPPED_LISTS = ['orphans', 'supersededResources'] as const;

/**
 * The one gate every state write passes: a stored baseline holds no member that may be the value
 * a sibling record redacts, so a baseline an older cdkd wrote is healed by the next write.
 */
export function stateWithoutRedactedSiblingMembers(state: StackState): StackState {
  const listed = (key: (typeof DROPPED_LISTS)[number]): Array<{ state?: ResourceState }> => {
    const list: unknown = state[key];
    return Array.isArray(list) ? (list as Array<{ state?: ResourceState }>) : [];
  };
  const siblings = redactedSiblingsAmong([
    ...Object.entries(state.resources ?? {}),
    ...DROPPED_LISTS.flatMap((key) =>
      listed(key).map((entry, i): [string, unknown] => [`${key}[${i}]`, entry?.state])
    ),
  ]);
  if (Object.keys(siblings).length === 0) return state;
  const out: StackState = {
    ...state,
    resources: resourcesWithoutRedactedSiblingMembers(state.resources ?? {}, siblings),
  };
  for (const key of DROPPED_LISTS) {
    const list = listed(key);
    const healed = list.map((entry) => {
      if (entry?.state === undefined) return entry;
      const record = recordWithoutRedactedSiblingMembers(entry.state, siblings);
      return record === entry.state ? entry : { ...entry, state: record };
    });
    if (healed.some((entry, i) => entry !== list[i])) Object.assign(out, { [key]: healed });
  }
  return out;
}
