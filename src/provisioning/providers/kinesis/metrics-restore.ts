import type { MetricsName } from '@aws-sdk/client-kinesis';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { expandShardLevelMetrics, isUsableMetricsList } from './shared.js';

/**
 * A removed property keeps live metrics, so without a usable observed list send nothing; never
 * disable on a replay alone.
 */
export function restoredShardLevelMetrics(
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined,
  warn: (message: string) => void,
  physicalId: string
): MetricsName[] | undefined {
  const observed = restoredObservedProperties?.['DesiredShardLevelMetrics'];
  const expanded = expandShardLevelMetrics(observed);
  if (isUsableMetricsList(expanded) && !isRedactedRecordedValue(expanded)) {
    return expanded as MetricsName[];
  }
  warn(
    `Kinesis stream ${physicalId}: the restored template declares no DesiredShardLevelMetrics ` +
      `and cdkd recorded no usable pre-deploy reading of them, so the shard-level metrics the ` +
      `failed deploy enabled stay enabled. Declare DesiredShardLevelMetrics to set them.`
  );
  return undefined;
}
