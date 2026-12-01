import { safeMsg } from '../../../utils/display-safe.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

/** A recorded security group list usable as a rollback target. */
const isSecurityGroupList = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((id) => typeof id === 'string' && id !== '') &&
  !isRedactedRecordedValue(value);

/**
 * go-to-k/cdkd#7506: the `VpcSecurityGroupIds` an `AWS::RDS::DBProxyEndpoint`
 * update sends to `ModifyDBProxyEndpoint`, or `undefined` to send none.
 *
 * - Declared: sent when it differs from the recorded list.
 * - REMOVED by a template (`cdkd deploy`): nothing. CloudFormation keeps the
 *   live security groups (real CloudFormation A/B, us-east-1: removing the
 *   property left the endpoint on its group in place; the VPC default group
 *   was not applied), where cdkd used to send `[]`.
 * - Absent from the record a rollback revert (`replayingState`) restores, and
 *   present on the failed deploy's: the list AWS held after the restored
 *   record's own deploy, read from its `observedProperties`
 *   (`readCurrentState` always emits the list). The record alone cannot say
 *   which groups the endpoint had before the failed deploy, since a kept
 *   removal leaves them undeclared. With no usable reading it sends nothing
 *   and warns: `replayingState` alone never licenses changing the live list.
 *
 * `cdkd drift --revert` never reaches the removal arm: its desired bag is the
 * observed baseline over the live readback, which always holds the list.
 */
export function endpointSecurityGroupsToSend(args: {
  desired: unknown;
  previous: unknown;
  replayingState: boolean;
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
  logicalId: string;
  warn: (message: string) => void;
}): string[] | undefined {
  const { desired, previous } = args;
  if (desired == null) {
    if (previous == null || !args.replayingState) return undefined;
    const observed = args.restoredObservedProperties?.['VpcSecurityGroupIds'];
    if (isSecurityGroupList(observed)) {
      return JSON.stringify(observed) === JSON.stringify(previous) ? undefined : [...observed];
    }
    args.warn(
      safeMsg`${args.logicalId} (AWS::RDS::DBProxyEndpoint): VpcSecurityGroupIds is absent from the state being restored and cdkd recorded no usable pre-deploy reading of it, so the rollback keeps the security groups the failed deploy applied. Declare VpcSecurityGroupIds to set them.`
    );
    return undefined;
  }
  const next = desired as string[];
  return JSON.stringify(previous ?? []) === JSON.stringify(next) ? undefined : next;
}
