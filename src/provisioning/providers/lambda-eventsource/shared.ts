import { coerceCfnBoolean } from '../../config-shape.js';
import { AmbiguousCreateLatch, RecentIdSet } from '../ambiguous-create.js';

/**
 * CreateEventSourceMapping has no idempotency token. Module-scoped because one process can build
 * several provider instances.
 */
export const createEventSourceMappingLatch = new AmbiguousCreateLatch(
  'lambda:CreateEventSourceMapping'
);
export const mappingsCreatedByThisProcess = new RecentIdSet();

export function resetEventSourceMappingCreateRetryStateForTests(): void {
  createEventSourceMappingLatch.resetForTests();
  mappingsCreatedByThisProcess.resetForTests();
}

/**
 * AWS rejects even empty FunctionResponseTypes / SourceAccessConfigurations on an unsupported
 * source kind, so callers gate on kind.
 */
export type EventSourceKind =
  | 'sqs'
  | 'kinesis'
  | 'dynamodb'
  | 'kafka'
  | 'mq'
  | 'documentdb'
  | 'unknown';

const ARN_SERVICE_RE = /^arn:aws[a-z0-9-]*:([^:]+):/;

const ARN_SERVICE_TO_EVENT_SOURCE_KIND: Readonly<Record<string, EventSourceKind>> = {
  sqs: 'sqs',
  kinesis: 'kinesis',
  dynamodb: 'dynamodb',
  kafka: 'kafka',
  mq: 'mq',
  // DocumentDB cluster ARNs use the `rds` service prefix.
  rds: 'documentdb',
};

/**
 * Creating / Updating / Deleting carry no enabled state: use what was sent (default true), or
 * `drift --revert` can disable a live mapping.
 */
export function enabledFromState(state: string, properties?: Record<string, unknown>): boolean {
  if (state === 'Enabled' || state === 'Enabling') return true;
  if (state === 'Disabled' || state === 'Disabling') return false;
  return coerceCfnBoolean(properties?.['Enabled']) ?? true;
}

/**
 * @internal EXPORTED for tests only (issue #1815). Every production consumer is a
 * `Set.has(kind)`, so the `Object.hasOwn` guard below is UNOBSERVABLE through
 * behavior — a prototype member and `'unknown'` both miss every set. That was
 * measured, not assumed: a behavior-level test for it passed with the guard
 * reverted. Rather than ship an unverifiable guard or a test that only looks
 * like one, the classifier's RETURN VALUE is asserted directly. Do not read the
 * export as an invitation to call this from outside the provider.
 */
export function classifyEventSource(resp: {
  EventSourceArn?: string | undefined;
  SelfManagedEventSource?: unknown;
  AmazonManagedKafkaEventSourceConfig?: unknown;
  SelfManagedKafkaEventSourceConfig?: unknown;
  DocumentDBEventSourceConfig?: unknown;
}): EventSourceKind {
  if (resp.SelfManagedEventSource !== undefined) return 'kafka';
  if (resp.SelfManagedKafkaEventSourceConfig !== undefined) return 'kafka';
  if (resp.AmazonManagedKafkaEventSourceConfig !== undefined) return 'kafka';
  if (resp.DocumentDBEventSourceConfig !== undefined) return 'documentdb';
  const arn = resp.EventSourceArn;
  if (!arn) return 'unknown';
  const service = ARN_SERVICE_RE.exec(arn)?.[1];
  if (!service) return 'unknown';
  // `Object.hasOwn`: the service segment is template input and can name an Object.prototype
  // member.
  return Object.hasOwn(ARN_SERVICE_TO_EVENT_SOURCE_KIND, service)
    ? ARN_SERVICE_TO_EVENT_SOURCE_KIND[service]!
    : 'unknown';
}

export function classifyEventSourceFromProperties(
  properties: Record<string, unknown>
): EventSourceKind {
  return classifyEventSource({
    EventSourceArn: properties['EventSourceArn'] as string | undefined,
    SelfManagedEventSource: properties['SelfManagedEventSource'],
    AmazonManagedKafkaEventSourceConfig: properties['AmazonManagedKafkaEventSourceConfig'],
    SelfManagedKafkaEventSourceConfig: properties['SelfManagedKafkaEventSourceConfig'],
    DocumentDBEventSourceConfig: properties['DocumentDBEventSourceConfig'],
  });
}

/**
 * The SDK keys `Endpoints` by KAFKA_BOOTSTRAP_SERVERS and forwards unknown keys verbatim. Pass
 * malformed input through for AWS to reject.
 */
const CFN_KAFKA_ENDPOINTS_KEY = 'KafkaBootstrapServers';
const SDK_KAFKA_ENDPOINTS_KEY = 'KAFKA_BOOTSTRAP_SERVERS';

function renameEndpointsKey(selfManagedEventSource: unknown, from: string, to: string): unknown {
  if (typeof selfManagedEventSource !== 'object' || selfManagedEventSource === null) {
    return selfManagedEventSource;
  }
  const source = { ...(selfManagedEventSource as Record<string, unknown>) };
  const endpoints = source['Endpoints'];
  if (typeof endpoints !== 'object' || endpoints === null || Array.isArray(endpoints)) {
    return source;
  }
  const renamed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(endpoints as Record<string, unknown>)) {
    renamed[key === from ? to : key] = value;
  }
  source['Endpoints'] = renamed;
  return source;
}

export function toSdkSelfManagedEventSource(
  selfManagedEventSource: unknown
): import('@aws-sdk/client-lambda').SelfManagedEventSource {
  return renameEndpointsKey(
    selfManagedEventSource,
    CFN_KAFKA_ENDPOINTS_KEY,
    SDK_KAFKA_ENDPOINTS_KEY
  ) as import('@aws-sdk/client-lambda').SelfManagedEventSource;
}

export function toCfnSelfManagedEventSource(selfManagedEventSource: unknown): unknown {
  return renameEndpointsKey(
    selfManagedEventSource,
    SDK_KAFKA_ENDPOINTS_KEY,
    CFN_KAFKA_ENDPOINTS_KEY
  );
}

/**
 * UpdateEventSourceMapping refuses a ConsumptionMode change, and the CFn schema does not mark it
 * create-only.
 */
export const KAFKA_CONSUMPTION_MODE_KEY = 'ConsumptionMode';
export const KAFKA_DEFAULT_CONSUMPTION_MODE = 'Stream';

export function consumptionModeOf(properties: Record<string, unknown>): unknown {
  const config = properties['SelfManagedKafkaEventSourceConfig'];
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    return KAFKA_DEFAULT_CONSUMPTION_MODE;
  }
  return (
    (config as Record<string, unknown>)[KAFKA_CONSUMPTION_MODE_KEY] ??
    KAFKA_DEFAULT_CONSUMPTION_MODE
  );
}

/**
 * Lambda refuses `Queue` beside StartingPosition or MaximumBatchingWindowInSeconds; drop it so
 * such a recorded config can replay.
 */
export function replayableKafkaConfig(
  properties: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (consumptionModeOf(properties) !== 'Queue') return undefined;
  if (
    properties['StartingPosition'] === undefined &&
    properties['StartingPositionTimestamp'] === undefined &&
    properties['MaximumBatchingWindowInSeconds'] === undefined
  ) {
    return undefined;
  }
  const { [KAFKA_CONSUMPTION_MODE_KEY]: _dropped, ...rest } = properties[
    'SelfManagedKafkaEventSourceConfig'
  ] as Record<string, unknown>;
  return rest;
}

/**
 * ConsumerGroupId is rejected on update even unchanged. A `{}` or omitted block keeps
 * SchemaRegistryConfig; `{ SchemaRegistryConfig: {} }` removes it.
 */
export function kafkaConfigForUpdate(
  desired: unknown,
  previous: unknown,
  options: { restoring: boolean }
): Record<string, unknown> | undefined {
  const asObject = (v: unknown): Record<string, unknown> | undefined =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : undefined;
  if (desired !== undefined && asObject(desired) === undefined) return undefined;
  const want = asObject(desired) ?? {};
  const had = asObject(previous) ?? {};
  const changed = (key: string): boolean => JSON.stringify(want[key]) !== JSON.stringify(had[key]);
  const out: Record<string, unknown> = {};
  if (!options.restoring && want['ConsumerGroupId'] !== undefined && changed('ConsumerGroupId')) {
    out['ConsumerGroupId'] = want['ConsumerGroupId'];
  }
  if (want['SchemaRegistryConfig'] !== undefined) {
    if (changed('SchemaRegistryConfig')) out['SchemaRegistryConfig'] = want['SchemaRegistryConfig'];
  } else if (had['SchemaRegistryConfig'] !== undefined) {
    out['SchemaRegistryConfig'] = {};
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const DOCUMENTDB_CREATE_ONLY_KEYS = ['DatabaseName', 'CollectionName'] as const;

/**
 * AWS refuses DatabaseName / CollectionName on update, even unchanged: `recorded` keeps the old ones
 * for the next diff. A failed update never changed them, so its revert already names the real ones.
 */
export function documentDbConfigForUpdate(
  desired: unknown,
  previous: unknown,
  previousIsAttempted = false
): {
  send: unknown;
  unchangeable: readonly string[];
  recorded: Record<string, unknown> | undefined;
  fullDocumentKept: boolean;
} {
  const asObject = (v: unknown): Record<string, unknown> | undefined =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : undefined;
  const none = { unchangeable: [], recorded: undefined, fullDocumentKept: false };
  const sendable = (want: Record<string, unknown>): unknown =>
    want['FullDocument'] !== undefined ? { FullDocument: want['FullDocument'] } : undefined;
  if (desired === undefined) return { send: undefined, ...none };
  const want = asObject(desired);
  if (want === undefined) return { send: desired, ...none };
  const had = asObject(previous);
  if (had === undefined) return { send: sendable(want), ...none };
  const unchangeable = DOCUMENTDB_CREATE_ONLY_KEYS.filter(
    (key) => !previousIsAttempted && JSON.stringify(want[key]) !== JSON.stringify(had[key])
  );
  let recorded: Record<string, unknown> | undefined;
  if (unchangeable.length > 0) {
    recorded = { ...want };
    for (const key of unchangeable) {
      if (had[key] === undefined) delete recorded[key];
      else recorded[key] = had[key];
    }
  }
  return {
    send: sendable(want),
    unchangeable,
    recorded,
    fullDocumentKept: want['FullDocument'] === undefined && had['FullDocument'] !== undefined,
  };
}

export const KINDS_WITH_FUNCTION_RESPONSE_TYPES: ReadonlySet<EventSourceKind> = new Set([
  'sqs',
  'kinesis',
  'dynamodb',
]);
export const KINDS_WITH_SOURCE_ACCESS_CONFIGURATIONS: ReadonlySet<EventSourceKind> = new Set([
  'kafka',
  'mq',
  'documentdb',
]);
/**
 * The other kinds default to 500 ms, which UpdateEventSourceMapping cannot restore (whole seconds
 * only).
 */
export const KINDS_WITH_ZERO_BATCHING_WINDOW_DEFAULT: ReadonlySet<EventSourceKind> = new Set([
  'sqs',
  'kinesis',
  'dynamodb',
]);
export const KINDS_WITH_STREAM_NUMERICS: ReadonlySet<EventSourceKind> = new Set([
  'kinesis',
  'dynamodb',
]);
export const KINDS_WITH_BISECT: ReadonlySet<EventSourceKind> = new Set([
  'kinesis',
  'dynamodb',
  'kafka',
]);
export const EVENT_SOURCE_KIND_LABEL: Readonly<
  Record<Exclude<EventSourceKind, 'unknown'>, string>
> = {
  sqs: 'SQS',
  kinesis: 'Kinesis',
  dynamodb: 'DynamoDB stream',
  kafka: 'Kafka',
  mq: 'Amazon MQ',
  documentdb: 'DocumentDB',
};
export const DEFAULT_BATCH_SIZE_BY_KIND: ReadonlyMap<EventSourceKind, number> = new Map([
  ['sqs', 10],
  ['kinesis', 100],
  ['dynamodb', 100],
  ['kafka', 100],
  ['mq', 100],
  ['documentdb', 100],
]);
