import {
  consumptionModeOf,
  KAFKA_CONSUMPTION_MODE_KEY,
  KAFKA_DEFAULT_CONSUMPTION_MODE,
} from './shared.js';

/**
 * What update() does about `SelfManagedKafkaEventSourceConfig.ConsumptionMode`,
 * which `UpdateEventSourceMapping` refuses to change (issue #3850):
 *
 * - `unchanged`: nothing to check.
 * - `kept`: the member was REMOVED from a block the template still declares.
 *   CloudFormation completes that update and the mapping keeps its mode, with
 *   the same UUID (go-to-k/cdkd#7910, measured twice on a self-managed Kafka
 *   mapping in Queue mode, us-west-2). A removal is not a change: update()
 *   says the recorded non-default mode stays, and refuses nothing.
 * - `refuse`: a DECLARED mode differs from the recorded one.
 * - `read-live`: a declared mode, and the record names none. The record cannot
 *   tell what the mapping runs: a removal kept the old mode (above), and a
 *   record from before #3850 never held one. update() reads the live mode and
 *   refuses only when it differs, so re-declaring the kept mode is no change and
 *   declaring the other one is refused rather than silently ignored.
 *
 * A removed or malformed BLOCK keeps the comparison it always had (the mode it
 * implies is `Stream`): what CloudFormation does there is not measured, and a
 * block naming a ConsumerGroupId is refused for its own reason (#7538).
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
  previousProperties: Record<string, unknown>
): ConsumptionModeCheck {
  const block = asObject(properties['SelfManagedKafkaEventSourceConfig']);
  if (block === undefined) {
    return same(consumptionModeOf(properties), consumptionModeOf(previousProperties))
      ? { kind: 'unchanged' }
      : { kind: 'refuse' };
  }
  const recorded = asObject(previousProperties['SelfManagedKafkaEventSourceConfig'])?.[
    KAFKA_CONSUMPTION_MODE_KEY
  ];
  const want = block[KAFKA_CONSUMPTION_MODE_KEY];
  if (want === undefined) {
    return recorded === undefined || same(recorded, KAFKA_DEFAULT_CONSUMPTION_MODE)
      ? { kind: 'unchanged' }
      : { kind: 'kept', mode: recorded };
  }
  if (recorded === undefined) return { kind: 'read-live', want };
  return same(want, recorded) ? { kind: 'unchanged' } : { kind: 'refuse' };
}

/** Whether a declared mode differs from the mode a live mapping reads back. */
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
