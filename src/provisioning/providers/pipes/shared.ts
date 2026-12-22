import type {
  PipeSourceParameters,
  PipeTargetParameters,
  UpdatePipeSourceParameters,
} from '@aws-sdk/client-pipes';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { parseCfnTimestamp } from '../../../utils/cfn-timestamp.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { refuseMalformedDesiredTags, tagMapAsList } from '../../tag-list.js';

export const PIPE_TYPE = 'AWS::Pipes::Pipe';

export function isPipeName(id: string): boolean {
  return /^[.\-_A-Za-z0-9]{1,64}$/.test(id);
}

/** DELETING and unknown states are deliberately excluded, so they answer no identity token. */
export const IDENTITY_STATES: ReadonlySet<string> = new Set([
  'CREATING',
  'CREATE_FAILED',
  'CREATE_ROLLBACK_FAILED',
  'RUNNING',
  'STARTING',
  'START_FAILED',
  'STOPPED',
  'STOPPING',
  'STOP_FAILED',
  'UPDATING',
  'UPDATE_FAILED',
  'UPDATE_ROLLBACK_FAILED',
  'DELETE_FAILED',
  'DELETE_ROLLBACK_FAILED',
]);

/**
 * Whole seconds: CreatePipe and DescribePipe must spell the same token; creationTime tells a
 * re-created pipe apart (same ARN).
 */
export function pipeIdentityToken(
  name: string,
  arn: string | undefined,
  creationTime: Date | undefined
): string | undefined {
  if (typeof arn !== 'string' || !arn.startsWith('arn:') || !arn.endsWith(`:pipe/${name}`)) {
    return undefined;
  }
  if (!(creationTime instanceof Date)) return undefined;
  const ms = creationTime.getTime();
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return `${arn}@${Math.floor(ms / 1000)}`;
}

export const SETTLED_STATES: ReadonlySet<string> = new Set(['RUNNING', 'STOPPED']);
export const MOVING_STATES: ReadonlySet<string> = new Set([
  'CREATING',
  'UPDATING',
  'STARTING',
  'STOPPING',
  'DELETING',
]);

export const PIPE_POLL_INTERVAL_MS = 5_000;
export const PIPE_SETTLE_MAX_WAIT_MS = 15 * 60_000;
export const PIPE_DELETE_MAX_WAIT_MS = 10 * 60_000;
export const PIPE_CLEANUP_MAX_WAIT_MS = 60_000;
export const PIPE_ROLE_PROPAGATION_RECREATES = 2;

export const PIPE_ROLE_PERMISSION_REASONS: readonly string[] = [
  'The provided customer role does not have permissions to call',
  'Please ensure the customer role can perform actions on source stream',
];

const rolePermissionCreateFailures = new WeakSet<object>();

export function isRolePermissionReason(reason: string | undefined): boolean {
  return reason !== undefined && PIPE_ROLE_PERMISSION_REASONS.some((p) => reason.includes(p));
}

export function markRolePermissionCreateFailure(error: Error): void {
  rolePermissionCreateFailures.add(error);
}

export function isRolePermissionCreateFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && rolePermissionCreateFailures.has(error);
}

export const UPDATABLE_SOURCE_MEMBERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    'KinesisStreamParameters',
    new Set([
      'BatchSize',
      'DeadLetterConfig',
      'OnPartialBatchItemFailure',
      'MaximumBatchingWindowInSeconds',
      'MaximumRecordAgeInSeconds',
      'MaximumRetryAttempts',
      'ParallelizationFactor',
    ]),
  ],
  [
    'DynamoDBStreamParameters',
    new Set([
      'BatchSize',
      'DeadLetterConfig',
      'OnPartialBatchItemFailure',
      'MaximumBatchingWindowInSeconds',
      'MaximumRecordAgeInSeconds',
      'MaximumRetryAttempts',
      'ParallelizationFactor',
    ]),
  ],
  ['SqsQueueParameters', new Set(['BatchSize', 'MaximumBatchingWindowInSeconds'])],
  [
    'ActiveMQBrokerParameters',
    new Set(['Credentials', 'BatchSize', 'MaximumBatchingWindowInSeconds']),
  ],
  [
    'RabbitMQBrokerParameters',
    new Set(['Credentials', 'BatchSize', 'MaximumBatchingWindowInSeconds']),
  ],
  [
    'ManagedStreamingKafkaParameters',
    new Set(['BatchSize', 'Credentials', 'MaximumBatchingWindowInSeconds']),
  ],
  [
    'SelfManagedKafkaParameters',
    new Set([
      'BatchSize',
      'MaximumBatchingWindowInSeconds',
      'Credentials',
      'ServerRootCaCertificate',
      'Vpc',
    ]),
  ],
]);

/**
 * CFn spells these PascalCase, the Pipes API camelCase; the SDK serializer silently drops unknown
 * members.
 */
function toSdkEcsTaskParameters(ecs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...ecs };
  const network = asRecord(out['NetworkConfiguration']);
  if (network && network['AwsvpcConfiguration'] !== undefined) {
    const { AwsvpcConfiguration, ...rest } = network;
    out['NetworkConfiguration'] = { ...rest, awsvpcConfiguration: AwsvpcConfiguration };
  }
  renameInList(out, 'CapacityProviderStrategy', ['CapacityProvider', 'Weight', 'Base']);
  renameInList(out, 'PlacementConstraints', ['Type', 'Expression']);
  renameInList(out, 'PlacementStrategy', ['Type', 'Field']);
  const overrides = asRecord(out['Overrides']);
  if (overrides) {
    const o: Record<string, unknown> = { ...overrides };
    if (Array.isArray(o['ContainerOverrides'])) {
      o['ContainerOverrides'] = (o['ContainerOverrides'] as unknown[]).map((item) => {
        const c = asRecord(item);
        if (!c) return item;
        const container: Record<string, unknown> = { ...c };
        renameInList(container, 'Environment', ['Name', 'Value']);
        renameInList(container, 'EnvironmentFiles', ['Type', 'Value']);
        renameInList(container, 'ResourceRequirements', ['Type', 'Value']);
        return container;
      });
    }
    const storage = asRecord(o['EphemeralStorage']);
    if (storage) o['EphemeralStorage'] = renameKeys(storage, ['SizeInGiB']);
    renameInList(o, 'InferenceAcceleratorOverrides', ['DeviceName', 'DeviceType']);
    out['Overrides'] = o;
  }
  return out;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function renameKeys(
  item: Record<string, unknown>,
  keys: readonly string[]
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...item };
  for (const key of keys) {
    if (out[key] === undefined) continue;
    out[key.charAt(0).toLowerCase() + key.slice(1)] = out[key];
    delete out[key];
  }
  return out;
}

function renameInList(
  holder: Record<string, unknown>,
  listKey: string,
  keys: readonly string[]
): void {
  const list = holder[listKey];
  if (!Array.isArray(list)) return;
  holder[listKey] = list.map((item) => {
    const r = asRecord(item);
    return r ? renameKeys(r, keys) : item;
  });
}

export function toSdkTargetParameters(value: unknown): PipeTargetParameters | undefined {
  const target = asRecord(value);
  if (!target) return value as PipeTargetParameters | undefined;
  const ecs = asRecord(target['EcsTaskParameters']);
  if (!ecs) return target as PipeTargetParameters;
  return {
    ...target,
    EcsTaskParameters: toSdkEcsTaskParameters(ecs),
  } as unknown as PipeTargetParameters;
}

/** UpdatePipe keeps an omitted member: a removed InputTemplate must be sent as '' to clear it. */
export function toUpdateParameterBlock<T>(
  desired: unknown,
  previous: unknown,
  convert: (value: unknown) => T | undefined
): T | undefined {
  const next = asRecord(desired);
  const converted = desired === undefined ? undefined : convert(desired);
  const prev = asRecord(previous);
  const cleared =
    prev?.['InputTemplate'] !== undefined &&
    (desired === undefined || (next !== undefined && next['InputTemplate'] === undefined));
  if (!cleared) return converted;
  return { ...(converted ?? {}), InputTemplate: '' } as T;
}

/**
 * What UpdatePipe does with an omitted target block is unmeasured: report it, don't claim it was
 * cleared.
 */
export function parameterMembersLeftInPlace(
  block: 'TargetParameters' | 'EnrichmentParameters',
  desired: unknown,
  previous: unknown
): string[] {
  const prev = asRecord(previous);
  if (!prev) return [];
  const next = asRecord(desired);
  if (desired !== undefined && !next) return [];
  return Object.keys(prev)
    .filter((key) => key !== 'InputTemplate' && prev[key] !== undefined)
    .filter((key) => next?.[key] === undefined)
    .map((key) => `${block}.${key}`);
}

export function parameterMembersLeftInPlaceWarning(
  logicalId: string,
  names: readonly string[],
  caller: 'deploy' | 'rollback'
): string {
  const one = names.length === 1;
  const subject = one ? 'property' : 'properties';
  return caller === 'rollback'
    ? safeMsg`${logicalId} (${PIPE_TYPE}): ${subject} ${names.join(', ')} ${one ? 'is' : 'are'} absent from the state being restored; UpdatePipe keeps a member it is not sent, so the rollback leaves the value the failed deploy applied in place.`
    : safeMsg`${logicalId} (${PIPE_TYPE}): ${subject} ${names.join(', ')} ${one ? 'was' : 'were'} removed from the template; cdkd leaves the current AWS value in place (whether CloudFormation resets it is unmeasured). Declare the intended value explicitly to change it.`;
}

/** An offset-less Kinesis StartingPositionTimestamp is read as UTC. */
export function toSdkSourceParameters(value: unknown): PipeSourceParameters | undefined {
  const source = asRecord(value);
  if (!source) return value as PipeSourceParameters | undefined;
  const kinesis = asRecord(source['KinesisStreamParameters']);
  if (!kinesis || typeof kinesis['StartingPositionTimestamp'] !== 'string') {
    return source as PipeSourceParameters;
  }
  return {
    ...source,
    KinesisStreamParameters: {
      ...kinesis,
      StartingPositionTimestamp: parseCfnTimestamp(kinesis['StartingPositionTimestamp']),
    },
  } as PipeSourceParameters;
}

/**
 * A dropped source block is sent as {}, which was measured to keep its live values. A removed
 * FilterCriteria needs { Filters: [] } or the live filter stays.
 */
export function toUpdateSourceParameters(
  desired: unknown,
  previous: unknown
): UpdatePipeSourceParameters | undefined {
  const next = asRecord(desired) ?? {};
  const prev = asRecord(previous) ?? {};
  const out: Record<string, unknown> = {};
  if (next['FilterCriteria'] !== undefined) {
    out['FilterCriteria'] = next['FilterCriteria'];
  } else if (prev['FilterCriteria'] !== undefined) {
    out['FilterCriteria'] = { Filters: [] };
  }
  for (const [block, members] of UPDATABLE_SOURCE_MEMBERS) {
    const desiredBlock = asRecord(next[block]);
    if (desiredBlock) {
      const kept: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(desiredBlock)) {
        if (members.has(key) && value !== undefined) kept[key] = value;
      }
      out[block] = kept;
    } else if (next[block] === undefined && prev[block] !== undefined) {
      out[block] = {};
    }
  }
  return Object.keys(out).length === 0 ? undefined : (out as UpdatePipeSourceParameters);
}

export function desiredTagMap(
  value: unknown,
  logicalId: string,
  physicalId?: string
): Record<string, string> {
  const tags = refuseMalformedDesiredTags(
    tagMapAsList(value),
    PIPE_TYPE,
    logicalId,
    physicalId,
    'Tags',
    'a map of tag keys to scalar values'
  );
  return Object.fromEntries(tags.map((t) => [t.Key, t.Value]));
}

const DELETE_FAILED_STATES: ReadonlySet<string> = new Set([
  'DELETE_FAILED',
  'DELETE_ROLLBACK_FAILED',
]);

/**
 * Returning normally drops the state record. A settled or non-DELETE_* failed state may predate
 * the delete until DELETING was read.
 */
export function deleteFailureClassifier(
  resourceType: string,
  logicalId: string,
  physicalId: string
): (status: string) => Error | undefined {
  let sawDeleting = false;
  let settledAfterDeleting = 0;
  return (status) => {
    if (status === 'DELETING') {
      sawDeleting = true;
      settledAfterDeleting = 0;
      return undefined;
    }
    settledAfterDeleting = sawDeleting && SETTLED_STATES.has(status) ? settledAfterDeleting + 1 : 0;
    const terminal =
      DELETE_FAILED_STATES.has(status) ||
      (sawDeleting && status.endsWith('_FAILED')) ||
      settledAfterDeleting >= 2;
    if (!terminal) return undefined;
    return new ProvisioningError(
      `Pipe ${logicalId} reached ${status} after its delete was accepted; AWS will not ` +
        `finish the delete on its own, so cdkd keeps its record`,
      resourceType,
      logicalId,
      physicalId
    );
  };
}
