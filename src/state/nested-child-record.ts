import type { ResourceState, StackState } from '../types/state.js';
import { revertedPropertiesOf } from '../deployment/masked-property-fingerprints/spelled-references.js';
import { carryRedactionMarks } from '../deployment/secret-redaction.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { unsettledPropertiesOf } from './unsettled-properties.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

/**
 * Record-only key of a nested stack's row: the child's record holds work its row does not show, so
 * the next deploy runs the child. Never a property change: compare rows without it.
 */
export const CHILD_RECORD_CHANGED_KEY = 'cdkd:ChildRecordChanged';

/**
 * `true`: a command changed the record. `unsettled`: a deploy left values in it to send again.
 * `creating`: the row's own create started and never finished, so the row stands for whatever the
 * child's record holds, and only a deploy that completes it writes a row without the mark.
 */
export type ChildRecordMark = true | 'unsettled' | 'creating';

export function withChildRecordChanged(
  row: ResourceState,
  mark: ChildRecordMark = true
): ResourceState {
  if (hasCommandMark(row) || isUnfinishedCreateRow(row)) return row;
  return {
    ...row,
    properties: carryRedactionMarks(row.properties, {
      ...row.properties,
      [CHILD_RECORD_CHANGED_KEY]: mark,
    }),
  };
}

/** Any other type may declare a property of that name: its bag is answered as it is. */
export function withoutChildRecordMark<T extends Record<string, unknown> | undefined>(
  resourceType: string,
  bag: T
): T {
  if (resourceType !== NESTED_STACK_TYPE || bag === undefined || bag === null) return bag;
  if (!hasOwnKey(bag, CHILD_RECORD_CHANGED_KEY)) return bag;
  const { [CHILD_RECORD_CHANGED_KEY]: _mark, ...rest } = bag;
  return carryRedactionMarks(bag, rest) as T;
}

/**
 * For a reverted row. A command's mark outlives the revert, which cannot undo that command; an
 * `unsettled` one is judged again from the child's record.
 */
export function keepingCommandMark(live: ResourceState, restored: ResourceState): ResourceState {
  return hasCommandMark(live) ? withChildRecordChanged(restored) : restored;
}

/** Whether a command's mark is there: an `unsettled` one is dropped with what it stands for. */
export function hasCommandMark(row: Pick<ResourceState, 'properties' | 'resourceType'>): boolean {
  return (
    row.resourceType === NESTED_STACK_TYPE && row.properties?.[CHILD_RECORD_CHANGED_KEY] === true
  );
}

export function isUnfinishedCreateRow(
  row: Pick<ResourceState, 'properties' | 'resourceType'> | null | undefined
): boolean {
  return row?.resourceType === NESTED_STACK_TYPE && holdsUnfinishedCreateMark(row.properties);
}

/** For the properties of a row known to be a nested stack's. */
export function holdsUnfinishedCreateMark(
  properties: Record<string, unknown> | undefined
): boolean {
  return properties?.[CHILD_RECORD_CHANGED_KEY] === 'creating';
}

/**
 * No property is recorded: none is needed to delete or continue the child, and the resolved ones
 * can hold secrets.
 */
export function unfinishedCreateRow(row: {
  physicalId: string;
  dependencies?: readonly string[] | undefined;
  deletionPolicy?: ResourceState['deletionPolicy'];
  updateReplacePolicy?: ResourceState['updateReplacePolicy'];
}): ResourceState {
  const { physicalId, dependencies, deletionPolicy, updateReplacePolicy } = row;
  return {
    physicalId,
    resourceType: NESTED_STACK_TYPE,
    properties: { [CHILD_RECORD_CHANGED_KEY]: 'creating' },
    ...(dependencies && dependencies.length > 0 && { dependencies: [...dependencies] }),
    ...(deletionPolicy !== undefined && { deletionPolicy }),
    ...(updateReplacePolicy !== undefined && { updateReplacePolicy }),
    provisionedBy: 'sdk',
  };
}

export function isMarkedChildRow(row: Pick<ResourceState, 'properties'>): boolean {
  return hasOwnKey(row.properties ?? {}, CHILD_RECORD_CHANGED_KEY);
}

/** Whether a deploy of this stack has something to send that its template does not show. */
export function recordHoldsUnsentWork(
  state: Pick<StackState, 'resources'> | null | undefined
): boolean {
  return Object.values(state?.resources ?? {}).some(
    (record) =>
      unsettledPropertiesOf(record).size > 0 ||
      revertedPropertiesOf(record).length > 0 ||
      (record?.resourceType === NESTED_STACK_TYPE && isMarkedChildRow(record))
  );
}
