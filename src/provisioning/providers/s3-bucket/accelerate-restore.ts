import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

/**
 * go-to-k/cdkd#7506: what a rollback revert sends for an
 * `AccelerateConfiguration` the RESTORED record does not declare.
 *
 * A template that removes it sends nothing (CloudFormation keeps the live
 * status, measured), so a record without it says nothing about whether
 * acceleration was on before the failed deploy. The revert therefore reads
 * the restored record's `observedProperties`
 * (`UpdateContext.restoredObservedProperties`, what AWS held after that
 * record's deploy, where `readAccelerate` always emits the status):
 *
 * - the snapshot holds `Enabled` or `Suspended`: send it back;
 * - no snapshot, or any other value: send nothing and say so —
 *   `replayingState` alone never licenses changing the live status.
 *
 * @returns the configuration to Put, or `undefined` to send nothing.
 */
export function restoredAccelerateConfiguration(
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined,
  warn: (message: string) => void,
  shownBucket: string
): { AccelerationStatus: 'Enabled' | 'Suspended' } | undefined {
  const observed = restoredObservedProperties?.['AccelerateConfiguration'];
  const status =
    typeof observed === 'object' && observed !== null && !isRedactedRecordedValue(observed)
      ? (observed as Record<string, unknown>)['AccelerationStatus']
      : undefined;
  if (status === 'Enabled' || status === 'Suspended') return { AccelerationStatus: status };
  warn(
    `Bucket ${shownBucket}: the restored template declares no AccelerateConfiguration and cdkd recorded no usable pre-deploy reading of it, so the bucket's live transfer acceleration status is left as it is. Declare AccelerateConfiguration to set it.`
  );
  return undefined;
}
