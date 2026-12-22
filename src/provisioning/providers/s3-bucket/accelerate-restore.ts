import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

/**
 * A removed AccelerateConfiguration leaves the live status, so only the restored
 * observedProperties say what to revert to.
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
