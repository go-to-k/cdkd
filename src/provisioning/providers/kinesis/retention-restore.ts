import type { UpdateContext } from '../../../types/resource.js';

/**
 * Lowering retention deletes records, so with no usable observed value send nothing; never fall
 * back to the 24h default.
 */
export function absentRetentionTarget(
  context: UpdateContext | undefined,
  previousDeclared: boolean,
  warn: (message: string) => void,
  physicalId: string
): number | undefined {
  const unsettled = context?.unsettledProperties?.has('RetentionPeriodHours') === true;
  if (context?.replayingState === true) {
    if (!previousDeclared && !unsettled) return undefined;
    return observedHours(context.restoredObservedProperties, warn, physicalId, 'restored');
  }
  if (!unsettled) return undefined;
  return observedHours(context?.currentRecordObservedProperties, warn, physicalId, 'unsettled');
}

function observedHours(
  snapshot: Readonly<Record<string, unknown>> | undefined,
  warn: (message: string) => void,
  physicalId: string,
  arm: 'restored' | 'unsettled'
): number | undefined {
  const observed = snapshot?.['RetentionPeriodHours'];
  if (typeof observed === 'number' && Number.isInteger(observed) && observed > 0) {
    return observed;
  }
  warn(
    `Kinesis stream ${physicalId}: the ${arm === 'restored' ? 'restored template' : 'template'} ` +
      `declares no RetentionPeriodHours and cdkd recorded no usable pre-deploy reading of it, ` +
      `so the live retention period stays as it is. ` +
      `Declare RetentionPeriodHours to set it.`
  );
  return undefined;
}
