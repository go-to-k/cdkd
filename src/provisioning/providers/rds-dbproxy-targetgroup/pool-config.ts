import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import type { UpdateContext } from '../../../types/resource.js';

/**
 * The `ConnectionPoolConfig` an update of an `AWS::RDS::DBProxyTargetGroup`
 * sends, or `undefined` to send none.
 *
 * - A declared block that changed is sent as declared.
 * - A block REMOVED from the template sends nothing: CloudFormation keeps the
 *   live pool settings (go-to-k/cdkd#7538, real A/B: MaxConnectionsPercent 50,
 *   MaxIdleConnectionsPercent 10, ConnectionBorrowTimeout 60, InitQuery and the
 *   pinning filter all read back unchanged, and CloudTrail recorded no
 *   `ModifyDBProxyTargetGroup` for the removal). cdkd used to send `{}`.
 * - Only a rollback revert sends anything for a removal: what AWS held after
 *   the RESTORED record's deploy, from its `observedProperties`
 *   (`readCurrentState` always emits the block). No snapshot, or a malformed
 *   or redacted member: send nothing and say so.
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
