import type { StreamDescriptionSummary } from '@aws-sdk/client-kinesis';
import { definedAttributes } from '../../attribute-map.js';

/**
 * Without warm throughput AWS omits the field but CloudFormation reports zeros. `attributes`
 * replaces the record on update.
 */
export function streamAttributes(
  summary: StreamDescriptionSummary | undefined
): Record<string, unknown> {
  const warm = summary?.WarmThroughput;
  return definedAttributes({
    Arn: summary?.StreamARN,
    WarmThroughputObject:
      summary === undefined
        ? undefined
        : {
            TargetMiBps: warm?.TargetMiBps ?? 0,
            CurrentMiBps: warm?.CurrentMiBps ?? 0,
          },
  });
}
