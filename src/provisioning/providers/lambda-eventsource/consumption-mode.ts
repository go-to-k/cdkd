import {
  consumptionModeOf,
  KAFKA_CONSUMPTION_MODE_KEY,
  KAFKA_DEFAULT_CONSUMPTION_MODE,
} from './shared.js';

// cfn-verdict: lambda-esm-kafka-consumption-mode (dated in scripts/cfn-verdicts.ts, #8006)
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
 * implies is `Stream`). CloudFormation fails that update too: removing a
 * `{ ConsumerGroupId, ConsumptionMode: Queue }` block makes it replace the
 * mapping create-first, Lambda answers 409, and the stack rolls back with the
 * mapping unchanged (#7683 batch 8, us-west-2). A block naming a ConsumerGroupId
 * is refused for its own reason (#7538). The one
 * exception is a removed block whose record names no mode, the record a kept
 * removal leaves: that compares `Stream` with the live mode (`read-live`), so a
 * mapping still in Queue is refused as before rather than passed silently.
 *
 * A restore (`restoring`: a rollback replay or `drift --revert`) never reads:
 * there a difference only warns, so it keeps the comparison it always had, with
 * a record naming no mode read as `Stream`, and a failed read cannot fail it.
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
  // A record naming no mode: the live mode on the template path, `Stream` on a restore.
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
