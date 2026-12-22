import { safeMsg } from '../../../utils/display-safe.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

const isSecurityGroupList = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((id) => typeof id === 'string' && id !== '') &&
  !isRedactedRecordedValue(value);

/**
 * A removal sends nothing (CloudFormation keeps the live groups); only a rollback replay restores
 * them from observedProperties.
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
