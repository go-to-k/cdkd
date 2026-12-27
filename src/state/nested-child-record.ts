import type { ResourceState, StackState } from '../types/state.js';
import { carryRedactionMarks } from '../deployment/secret-redaction.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { unsettledPropertiesOf } from './unsettled-properties.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

/**
 * Record-only key of a nested stack's row: the child's record holds work its row does not show, so
 * the next deploy runs the child, and the record of that run drops the key.
 */
export const CHILD_RECORD_CHANGED_KEY = 'cdkd:ChildRecordChanged';

export function withChildRecordChanged(row: ResourceState): ResourceState {
  return {
    ...row,
    properties: carryRedactionMarks(row.properties, {
      ...row.properties,
      [CHILD_RECORD_CHANGED_KEY]: true,
    }),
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
      (record?.resourceType === NESTED_STACK_TYPE && isMarkedChildRow(record))
  );
}
