import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import type { UpdateContext } from '../../../types/resource.js';

/**
 * A removed block sends nothing (CloudFormation keeps the live pool); only a rollback revert
 * restores observed values.
 */
export function connectionPoolConfigForUpdate(
  desired: unknown,
  previous: unknown,
  context: UpdateContext | undefined,
  logicalId: string,
  warn: (message: string) => void
): Record<string, unknown> | undefined {
  if (desired !== undefined) {
    return JSON.stringify(desired) === JSON.stringify(previous)
      ? undefined
      : (desired as Record<string, unknown>);
  }
  if (previous === undefined) return undefined;
  if (context?.replayingState === true) {
    const observed = context.restoredObservedProperties?.['ConnectionPoolConfigurationInfo'];
    if (isUsablePool(observed)) return observed;
    warn(
      `${logicalId} (AWS::RDS::DBProxyTargetGroup): the restored template declares no ` +
        `ConnectionPoolConfigurationInfo and cdkd recorded no usable pre-deploy reading of it, so ` +
        `the pool settings the failed deploy applied stay. Declare ConnectionPoolConfigurationInfo to set them.`
    );
    return undefined;
  }
  warn(
    `${logicalId} (AWS::RDS::DBProxyTargetGroup): ConnectionPoolConfigurationInfo was removed ` +
      `from the template; the target group keeps its current pool settings, as CloudFormation ` +
      `keeps them. Declare the values you want instead.`
  );
  return undefined;
}

function isUsablePool(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.values(value).every((member) =>
    Array.isArray(member)
      ? member.every((item) => typeof item !== 'string' || !isRedactedRecordedValue(item))
      : typeof member !== 'string' || !isRedactedRecordedValue(member)
  );
}
