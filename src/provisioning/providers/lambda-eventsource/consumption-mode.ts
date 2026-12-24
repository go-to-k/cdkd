import {
  consumptionModeOf,
  KAFKA_CONSUMPTION_MODE_KEY,
  KAFKA_DEFAULT_CONSUMPTION_MODE,
} from './shared.js';

// cfn-verdict: lambda-esm-kafka-consumption-mode (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * `kept`: the mode is removed from a still-declared block, so the live mode stays. `read-live`:
 * the record names no mode, so it cannot tell what runs.
 */
export type ConsumptionModeCheck =
  | { kind: 'unchanged' }
  | { kind: 'kept'; mode: unknown }
  | { kind: 'refuse' }
  | { kind: 'read-live'; want: unknown };

const asObject = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export function consumptionModeCheck(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  options: { restoring: boolean }
): ConsumptionModeCheck {
  const compare = (want: unknown, had: unknown): ConsumptionModeCheck =>
    same(want, had) ? { kind: 'unchanged' } : { kind: 'refuse' };
  const againstUnrecorded = (want: unknown): ConsumptionModeCheck =>
    options.restoring ? compare(want, KAFKA_DEFAULT_CONSUMPTION_MODE) : { kind: 'read-live', want };
  const desiredBlock = properties['SelfManagedKafkaEventSourceConfig'];
  const block = asObject(desiredBlock);
  const recordedBlock = asObject(previousProperties['SelfManagedKafkaEventSourceConfig']);
  const recorded = recordedBlock?.[KAFKA_CONSUMPTION_MODE_KEY];
  if (block === undefined) {
    if (desiredBlock === undefined && recordedBlock !== undefined && recorded === undefined)
      return againstUnrecorded(KAFKA_DEFAULT_CONSUMPTION_MODE);
    return compare(consumptionModeOf(properties), consumptionModeOf(previousProperties));
  }
  const want = block[KAFKA_CONSUMPTION_MODE_KEY];
  if (want === undefined) {
    return recorded === undefined || same(recorded, KAFKA_DEFAULT_CONSUMPTION_MODE)
      ? { kind: 'unchanged' }
      : { kind: 'kept', mode: recorded };
  }
  if (recorded === undefined) return againstUnrecorded(want);
  return compare(want, recorded);
}

export const removesKafkaConsumerGroup = (desired: unknown, recorded: unknown): boolean =>
  desired === undefined && asObject(recorded)?.['ConsumerGroupId'] !== undefined;

export function liveConsumptionModeDiffers(
  want: unknown,
  live: { SelfManagedKafkaEventSourceConfig?: { ConsumptionMode?: string | undefined } | undefined }
): boolean {
  return !same(
    want,
    live.SelfManagedKafkaEventSourceConfig?.[KAFKA_CONSUMPTION_MODE_KEY] ??
      KAFKA_DEFAULT_CONSUMPTION_MODE
  );
}
