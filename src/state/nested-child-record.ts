import type { ResourceState, StackState } from '../types/state.js';
import { carryRedactionMarks } from '../deployment/secret-redaction.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { unsettledPropertiesOf } from './unsettled-properties.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

/**
 * Record-only key of a nested stack's row: the child's record holds work its row does not show, so
 * the next deploy runs the child. Never a property change: compare rows without it.
 */
export const CHILD_RECORD_CHANGED_KEY = 'cdkd:ChildRecordChanged';

/** `true`: a command changed the record. `unsettled`: a deploy left values in it to send again. */
export type ChildRecordMark = true | 'unsettled';

export function withChildRecordChanged(
  row: ResourceState,
  mark: ChildRecordMark = true
): ResourceState {
  if (hasCommandMark(row)) return row;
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
      (record?.resourceType === NESTED_STACK_TYPE && isMarkedChildRow(record))
  );
}
