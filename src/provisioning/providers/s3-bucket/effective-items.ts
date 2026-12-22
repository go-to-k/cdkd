/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import { canonicalizeItemList } from './lifecycle-fold.js';
import { coerceCfnBoolean, configBooleanRefusal, configStringRefusal } from '../../config-shape.js';
import { isPlainObject } from './shared.js';

export function effectiveS3BucketDestination(declared: unknown, sentFormat?: unknown): unknown {
  if (!isPlainObject(declared)) return declared;
  if (!declared['BucketArn']) return declared;
  const out: Record<string, unknown> = { BucketArn: declared['BucketArn'] };
  if (declared['BucketAccountId'] !== undefined) {
    out['BucketAccountId'] = declared['BucketAccountId'];
  }
  out['Format'] =
    sentFormat ?? declaredOrDefault(declared, 'Format', INVENTORY_DESTINATION_DEFAULT_FORMAT);
  if (declared['Prefix'] !== undefined) out['Prefix'] = declared['Prefix'];
  return sameScalarRecord(out, declared) ? declared : out;
}

/**
 * Presence, never `??`: a declared null or malformed value must stay visible to `cdkd diff`, or
 * the substitution warning stops.
 */
export function declaredOrDefault(
  container: Record<string, unknown>,
  key: string,
  fallback: unknown
): unknown {
  return key in container ? container[key] : fallback;
}

export const INVENTORY_DESTINATION_DEFAULT_FORMAT = 'CSV';

export const INVENTORY_DEFAULT_ENABLED = true;
export const INVENTORY_DEFAULT_INCLUDED_OBJECT_VERSIONS = 'All';

export const ANALYTICS_DEFAULT_OUTPUT_SCHEMA_VERSION = 'V_1';

export function sameScalarRecord(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && Object.is(a[k], b[k]));
}

export const INVENTORY_DEFAULT_SCHEDULE_FREQUENCY = 'Weekly';

/** Never mutate `item`: it belongs to the caller's desired bag, which the diff still reads. */
export function effectiveInventoryItem(
  item: Record<string, unknown>,
  sent?: { frequency?: unknown; format?: unknown }
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const declaredEnabled = item['Enabled'];
  if (declaredEnabled === undefined) {
    patch['Enabled'] = INVENTORY_DEFAULT_ENABLED;
  } else {
    const coercedEnabled = coerceCfnBoolean(declaredEnabled);
    if (coercedEnabled !== undefined && !Object.is(declaredEnabled, coercedEnabled)) {
      patch['Enabled'] = coercedEnabled;
    }
  }
  if (item['IncludedObjectVersions'] === undefined) {
    patch['IncludedObjectVersions'] = INVENTORY_DEFAULT_INCLUDED_OBJECT_VERSIONS;
  }

  // Run the wire's own predicate (configStringRefusal), not a hand-rolled shape test, to decide
  // whether Schedule is sent.
  const declaredSchedule = item['Schedule'];
  const declaresScheduleFrequency = item['ScheduleFrequency'] !== undefined;
  const scheduleFrequencyUsable =
    declaresScheduleFrequency &&
    configStringRefusal(
      item,
      'ScheduleFrequency',
      INVENTORY_DEFAULT_SCHEDULE_FREQUENCY,
      'AWS::S3::Bucket InventoryConfigurations[]'
    ) === undefined;
  // These arguments must stay identical to the applier's skipOnUnusableConfigString call.
  const scheduleContainerUsable =
    configStringRefusal(
      declaredSchedule,
      'Frequency',
      INVENTORY_DEFAULT_SCHEDULE_FREQUENCY,
      'AWS::S3::Bucket InventoryConfigurations[].Schedule'
    ) === undefined;
  // A refused ScheduleFrequency is not folded even if Schedule.Frequency covers it, or the
  // applier's fallback warning stops.
  const canFoldSchedule =
    sent?.frequency !== undefined ||
    scheduleFrequencyUsable ||
    (!declaresScheduleFrequency && scheduleContainerUsable);

  if (canFoldSchedule) {
    const declaredFrequency = declaresScheduleFrequency
      ? item['ScheduleFrequency']
      : isPlainObject(declaredSchedule) && declaredSchedule['Frequency'] !== undefined
        ? declaredSchedule['Frequency']
        : INVENTORY_DEFAULT_SCHEDULE_FREQUENCY;
    const frequency = sent?.frequency ?? declaredFrequency;
    if (!Object.is(item['ScheduleFrequency'], frequency)) patch['ScheduleFrequency'] = frequency;
  }

  const destination = effectiveS3BucketDestination(item['Destination'], sent?.format);
  if (destination !== item['Destination']) patch['Destination'] = destination;

  const dropsSchedule = declaredSchedule !== undefined && canFoldSchedule;
  if (!dropsSchedule && Object.keys(patch).length === 0) return item;
  const out = { ...item, ...patch };
  // Delete the key, not set undefined: structuredClone keeps undefined keys, which Object.keys
  // walkers see.
  if (dropsSchedule) delete out['Schedule'];
  return out;
}

export function effectiveAnalyticsItem(
  item: Record<string, unknown>,
  sent?: { outputSchemaVersion?: unknown; format?: unknown }
): Record<string, unknown> {
  const storageClassAnalysis = item['StorageClassAnalysis'];
  if (!isPlainObject(storageClassAnalysis)) return item;
  const dataExport = storageClassAnalysis['DataExport'];
  if (!isPlainObject(dataExport)) return item;

  const patch: Record<string, unknown> = {};
  const outputSchemaVersion =
    sent?.outputSchemaVersion ??
    declaredOrDefault(dataExport, 'OutputSchemaVersion', ANALYTICS_DEFAULT_OUTPUT_SCHEMA_VERSION);
  if (!Object.is(dataExport['OutputSchemaVersion'], outputSchemaVersion)) {
    patch['OutputSchemaVersion'] = outputSchemaVersion;
  }
  const destination = effectiveS3BucketDestination(dataExport['Destination'], sent?.format);
  if (destination !== dataExport['Destination']) patch['Destination'] = destination;

  if (Object.keys(patch).length === 0) return item;
  return {
    ...item,
    StorageClassAnalysis: {
      ...storageClassAnalysis,
      DataExport: { ...dataExport, ...patch },
    },
  };
}

export const INTELLIGENT_TIERING_DEFAULT_STATUS = 'Enabled';

export function effectiveIntelligentTieringItem(
  item: Record<string, unknown>
): Record<string, unknown> {
  if (item['Status'] !== undefined) return item;
  return { ...item, Status: INTELLIGENT_TIERING_DEFAULT_STATUS };
}

export function foldToleratedAliases(
  bag: Record<string, unknown>,
  aliases: ReadonlyArray<readonly [emitted: string, tolerated: string]>
): Record<string, unknown> {
  let out: Record<string, unknown> | undefined;
  for (const [emitted, tolerated] of aliases) {
    if (bag[tolerated] === undefined) continue;
    out ??= { ...bag };
    out[emitted] = bag[emitted] ?? bag[tolerated];
    delete out[tolerated];
  }
  return out ?? bag;
}

export const TRANSITION_DATE_KEY = 'TransitionDate';

export const TRANSITION_ALIASES = [
  ['TransitionInDays', 'Days'],
  ['TransitionDate', 'Date'],
] as const;

export const EVENTBRIDGE_CONFIG_PATH =
  'AWS::S3::Bucket NotificationConfiguration.EventBridgeConfiguration';

/**
 * Computed key on purpose: gen-nested-key-coverage reads a spread-and-patch naming the member as
 * delivering the whole subtree.
 */
export const EVENTBRIDGE_CONFIG_KEY = 'EventBridgeConfiguration';

export const EVENTBRIDGE_DEFAULT_ENABLED = true;

/** Callers must clear configBooleanRefusal first. */
export function eventBridgeEnabledOf(eb: unknown): boolean {
  const declared = isPlainObject(eb) ? eb['EventBridgeEnabled'] : undefined;
  return coerceCfnBoolean(declared) ?? EVENTBRIDGE_DEFAULT_ENABLED;
}

export const NOTIFICATION_LIST_KEYS = [
  'TopicConfigurations',
  'QueueConfigurations',
  'LambdaConfigurations',
] as const;

/**
 * Drop only empty arrays: readNotification omits empty families. A non-array is malformed and must
 * stay visible.
 */
export function dropEmptyNotificationFamilies(
  config: Record<string, unknown>
): Record<string, unknown> {
  let out: Record<string, unknown> | undefined;
  for (const listKey of NOTIFICATION_LIST_KEYS) {
    const list = config[listKey];
    if (!Array.isArray(list) || list.length > 0) continue;
    out ??= { ...config };
    delete out[listKey];
  }
  return out ?? config;
}

export function foldNotificationEvents(item: Record<string, unknown>): Record<string, unknown> {
  const events = item['Events'];
  if (events === undefined) return item;
  const out = { ...item };
  if (item['Event'] === undefined) {
    if (!Array.isArray(events) || events.length !== 1) return item;
    out['Event'] = events[0];
  }
  delete out['Events'];
  return out;
}

export function effectiveNotificationConfiguration(config: unknown): unknown {
  if (!isPlainObject(config)) return config;
  let out = config;
  for (const listKey of NOTIFICATION_LIST_KEYS) {
    out = canonicalizeItemList(out, listKey, foldNotificationEvents);
  }
  out = dropEmptyNotificationFamilies(out);
  return foldEventBridgeConfiguration(out);
}

/**
 * Leave a value configBooleanRefusal rejects unfolded: the wire skips the whole Put, and folding
 * it would silence the skip warning.
 */
export function foldEventBridgeConfiguration(
  config: Record<string, unknown>
): Record<string, unknown> {
  const eb = config[EVENTBRIDGE_CONFIG_KEY];
  if (eb === undefined) return config;
  if (eb !== null && configBooleanRefusal(eb, 'EventBridgeEnabled', EVENTBRIDGE_CONFIG_PATH)) {
    return config;
  }
  const enabled = eb === null ? false : eventBridgeEnabledOf(eb);
  const declared = isPlainObject(eb) ? eb['EventBridgeEnabled'] : undefined;
  if (isPlainObject(eb) && Object.keys(eb).length === 1 && Object.is(declared, enabled)) {
    return config;
  }
  return { ...config, [EVENTBRIDGE_CONFIG_KEY]: { EventBridgeEnabled: enabled } };
}
