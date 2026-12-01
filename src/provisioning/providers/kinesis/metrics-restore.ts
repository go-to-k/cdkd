import type { MetricsName } from '@aws-sdk/client-kinesis';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { expandShardLevelMetrics, isUsableMetricsList } from './shared.js';

/**
 * go-to-k/cdkd#7506: the shard-level metrics a rollback revert converges to
 * when the RESTORED record does not declare `DesiredShardLevelMetrics`.
 *
 * A template that removes the property sends nothing (CloudFormation keeps
 * the live metrics enabled, measured), so a record without it says nothing
 * about which metrics were on before the failed deploy. The revert therefore
 * reads the restored record's `observedProperties`
 * (`UpdateContext.restoredObservedProperties`, what AWS held after that
 * record's deploy, where `readCurrentState` always emits the list, `[]` when
 * none is enabled):
 *
 * - the snapshot holds a usable list: converge to it (`[]` disables every
 *   metric the failed deploy enabled);
 * - no snapshot, no list, or a redacted / malformed one: send nothing and say
 *   so — `replayingState` alone never licenses disabling a live metric.
 *
 * @returns the expanded metric names to converge to, or `undefined` to send
 *   nothing.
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
