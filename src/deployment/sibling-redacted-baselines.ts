import {
  redactedSiblingsAmong,
  storedBaselineWithoutRedactedSiblings,
} from '../provisioning/sibling-owned-members/redacted-siblings.js';
import { SG_RULE_TYPE } from '../provisioning/sg-sibling-rules.js';
import type { ResourceState, StackState } from '../types/state.js';
import { leavesInOrderOf } from './secret-redaction/off-template-echo.js';
import { carryRedactionMarks } from './secret-redaction/pairs.js';

/** A stack of any region may write onto a resource of these services. */
export const isGlobalType = (resourceType: string): boolean =>
  resourceType.startsWith('AWS::IAM::') || resourceType.startsWith('AWS::Route53::');

type Siblings = ReturnType<typeof redactedSiblingsAmong>;

export function recordWithoutRedactedSiblingMembers(
  record: ResourceState,
  siblings: Parameters<typeof storedBaselineWithoutRedactedSiblings>[1],
  read?: Parameters<typeof storedBaselineWithoutRedactedSiblings>[2]
): ResourceState {
  const observed = storedBaselineWithoutRedactedSiblings(record, siblings, read);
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

/** The records a deploy deleted or replaced: `next` has no such physical resource. */
export function goneRecords(
  previous: Readonly<Record<string, ResourceState>>,
  next: Readonly<Record<string, ResourceState>>
): Record<string, ResourceState> {
  return Object.fromEntries(
    Object.entries(previous).filter(([id, old]) => next[id]?.physicalId !== old?.physicalId)
  );
}

const DROPPED_LISTS = ['orphans', 'supersededResources'] as const;
type DroppedRecords = Partial<Pick<StackState, (typeof DROPPED_LISTS)[number]>>;
type StateRecords = Pick<StackState, 'resources'> & DroppedRecords;

function listed(
  state: DroppedRecords,
  key: (typeof DROPPED_LISTS)[number]
): Array<{ logicalId?: string; state?: ResourceState }> {
  const list: unknown = state[key];
  return Array.isArray(list) ? list : [];
}

/** Redacted records the stack no longer manages, whose AWS side may still be live. */
export function droppedRedactedSiblings(state: DroppedRecords = {}): Siblings {
  return redactedSiblingsAmong(
    DROPPED_LISTS.flatMap((key) =>
      listed(state, key).map((entry, i): [string, unknown] => [
        `${entry?.logicalId} (${key}[${i}])`,
        entry?.state,
      ])
    )
  );
}

/** The types whose members drift compares on a parent that declares none. */
const MEMBER_TYPES: ReadonlySet<unknown> = new Set([
  SG_RULE_TYPE.ingress,
  'AWS::Events::EventBusPolicy',
  'AWS::AccessAnalyzer::ArchiveRule',
]);

/** Such members the stack no longer manages, whose AWS side may still be live. */
export function droppedMembers(state: DroppedRecords = {}): Record<string, ResourceState> {
  return Object.fromEntries(
    DROPPED_LISTS.flatMap((key) =>
      listed(state, key).flatMap((entry, i): Array<[string, ResourceState]> =>
        entry?.state !== undefined && MEMBER_TYPES.has(entry.state?.resourceType)
          ? [[`${entry.logicalId} (${key}[${i}])`, entry.state]]
          : []
      )
    )
  );
}

export function redactedSiblingsOf(state: StateRecords): Siblings {
  return {
    ...redactedSiblingsAmong(Object.entries(state.resources ?? {})),
    ...droppedRedactedSiblings(state),
  };
}

/**
 * The one gate every state write passes: a stored baseline holds no member that may be the value
 * a sibling record redacts, so a baseline an older cdkd wrote is healed by the next write.
 */
export function stateWithoutRedactedSiblingMembers(
  state: StackState,
  otherSiblings?: Siblings
): StackState {
  const siblings = { ...otherSiblings, ...redactedSiblingsOf(state) };
  if (Object.keys(siblings).length === 0) return state;
  const resources = resourcesWithoutRedactedSiblingMembers(state.resources ?? {}, siblings);
  let out = resources === (state.resources ?? {}) ? state : { ...state, resources };
  for (const key of DROPPED_LISTS) {
    const list = listed(state, key);
    const healed = list.map((entry) => {
      if (entry?.state === undefined) return entry;
      const record = recordWithoutRedactedSiblingMembers(entry.state, siblings);
      return record === entry.state ? entry : { ...entry, state: record };
    });
    if (healed.some((entry, i) => entry !== list[i])) out = { ...out, [key]: healed };
  }
  return out;
}
