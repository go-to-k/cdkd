import type { MetricsName, RecordDistributionStrategy } from '@aws-sdk/client-kinesis';
import { maskDeep, type MaskerFn } from '../../masked-retry-logger.js';

/**
 * StreamEncryption NONE is a readback placeholder for drift; StartStreamEncryption and
 * StopStreamEncryption both reject it.
 */
export function isKmsEncryption(value: Record<string, unknown> | undefined): boolean {
  if (!value) return false;
  return value['EncryptionType'] === 'KMS';
}

/**
 * AWS expands ALL to exactly these seven, never reads back the literal ALL, and returns them in
 * its own order.
 */
export const ALL_SHARD_LEVEL_METRICS: readonly string[] = [
  'IncomingBytes',
  'IncomingRecords',
  'OutgoingBytes',
  'OutgoingRecords',
  'WriteProvisionedThroughputExceeded',
  'ReadProvisionedThroughputExceeded',
  'IteratorAgeMilliseconds',
];

/**
 * A mixed array is wholly unusable: filtering out unresolved entries would send a list the
 * template never declared.
 */
export function isUsableMetricsList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/**
 * Must stay idempotent and total (never throw): the diff runs it on unvalidated and state-borne
 * bags.
 */
export function expandShardLevelMetrics(value: unknown): unknown {
  if (!isUsableMetricsList(value)) return value;

  const names = value;
  const expanded = names.includes('ALL')
    ? [...names.filter((n) => n !== 'ALL'), ...ALL_SHARD_LEVEL_METRICS]
    : names;

  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const name of expanded) {
    if (seen.has(name)) continue;
    seen.add(name);
    deduped.push(name);
  }

  // Return the original reference on a no-op: callers compare identity to skip
  // effectiveProperties.
  if (deduped.length === names.length && deduped.every((n, i) => n === names[i])) return value;
  return deduped;
}

/** Keep `unusable` distinct from an empty list: flattening it would disable every live metric. */
export type ShardLevelMetricsRead =
  | { kind: 'absent' }
  | { kind: 'usable'; metrics: MetricsName[]; expanded: unknown }
  | { kind: 'unusable'; reason: string };

export function readShardLevelMetrics(value: unknown, mask: MaskerFn): ShardLevelMetricsRead {
  if (value == null) return { kind: 'absent' };
  if (!isUsableMetricsList(value)) {
    return {
      kind: 'unusable',
      reason:
        `AWS::Kinesis::Stream DesiredShardLevelMetrics must be an array of metric-name ` +
        `strings, got ${JSON.stringify(maskDeep(value, mask))}`,
    };
  }
  const expanded = expandShardLevelMetrics(value);
  return { kind: 'usable', metrics: expanded as MetricsName[], expanded };
}

/**
 * Never refuse on the previous side: it is state-borne and may hold values an older binary
 * recorded.
 */
export function previousMetricNames(value: unknown): MetricsName[] {
  const expanded = expandShardLevelMetrics(value);
  return isUsableMetricsList(expanded) ? (expanded as MetricsName[]) : [];
}

/** CloudFormation resets a removed MaxRecordSizeInKiB to this. */
export const DEFAULT_MAX_RECORD_SIZE_KIB = 1024;

export type MaxRecordSizeRead =
  | { kind: 'absent' }
  | { kind: 'usable'; size: number }
  | { kind: 'unusable'; reason: string };

// Don't use bare Number(): '' / [] / true become plausible sizes and NaN silently omits the field.
// Numeric strings are valid.
export function readMaxRecordSize(value: unknown, mask: MaskerFn): MaxRecordSizeRead {
  if (value == null) return { kind: 'absent' };
  if (typeof value === 'number' && Number.isFinite(value)) return { kind: 'usable', size: value };
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return { kind: 'usable', size: n };
  }
  return {
    kind: 'unusable',
    reason:
      `AWS::Kinesis::Stream MaxRecordSizeInKiB must be a number, got ` +
      `${JSON.stringify(maskDeep(value, mask))}`,
  };
}

export type FollowUpRead =
  | { kind: 'absent' }
  | { kind: 'usable'; hours?: number }
  | { kind: 'unusable'; reason: string };

/**
 * Validated before CreateStream, since the retention call runs after it. Numeric strings are valid
 * (CFn coercion); AWS judges the range.
 */
export function readRetentionHours(value: unknown, mask: MaskerFn): FollowUpRead {
  if (value == null) return { kind: 'absent' };
  if (typeof value === 'number' && Number.isFinite(value)) return { kind: 'usable', hours: value };
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return { kind: 'usable', hours: Number(value) };
  }
  return {
    kind: 'unusable',
    reason:
      `AWS::Kinesis::Stream RetentionPeriodHours must be a number, got ` +
      `${JSON.stringify(maskDeep(value, mask))}`,
  };
}

export function readEncryptionKeyId(
  value: Record<string, unknown> | undefined,
  mask: MaskerFn
): FollowUpRead {
  if (!isKmsEncryption(value)) return { kind: 'absent' };
  const keyId = value?.['KeyId'];
  if (typeof keyId === 'string' && keyId.trim() !== '') return { kind: 'usable' };
  return {
    kind: 'unusable',
    reason:
      `AWS::Kinesis::Stream StreamEncryption selects KMS but KeyId is not a non-empty string, ` +
      `got ${JSON.stringify(maskDeep(keyId, mask)) ?? 'undefined'}`,
  };
}

export function comparableRecordSize(value: unknown, mask: MaskerFn): number | undefined {
  const read = readMaxRecordSize(value, mask);
  return read.kind === 'usable' ? read.size : undefined;
}

/** CloudFormation resets a removed AUTO to this, so a template removal must send it. */
export const DEFAULT_RECORD_DISTRIBUTION_STRATEGY = 'USER_PARTITION_KEY';

export type DistributionStrategyRead =
  | { kind: 'absent' }
  | { kind: 'usable'; strategy: RecordDistributionStrategy }
  | { kind: 'unusable'; reason: string };

export function readDistributionStrategy(value: unknown, mask: MaskerFn): DistributionStrategyRead {
  if (value == null) return { kind: 'absent' };
  if (typeof value === 'string' && value.trim() !== '') {
    return { kind: 'usable', strategy: value as RecordDistributionStrategy };
  }
  return {
    kind: 'unusable',
    reason:
      `AWS::Kinesis::Stream RecordDistributionStrategy must be a non-empty string, got ` +
      `${JSON.stringify(maskDeep(value, mask))}`,
  };
}

export const KINESIS_DELETE_POLL_INTERVAL_MS = 2_000;
export const KINESIS_DELETE_MAX_WAIT_MS = 5 * 60 * 1000;

/** Absent means PROVISIONED; undefined means malformed (including an unresolved intrinsic). */
export function declaredStreamMode(details: unknown): string | undefined {
  if (details == null) return 'PROVISIONED';
  if (typeof details !== 'object' || Array.isArray(details)) return undefined;
  const keys = Object.keys(details);
  if (keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'))) return undefined;
  const mode = (details as Record<string, unknown>)['StreamMode'] ?? 'PROVISIONED';
  return typeof mode === 'string' ? mode : undefined;
}

export const SHARD_COUNT_EXPECTED = 'ShardCount is expected when StreamMode=PROVISIONED';

export function isStreamName(id: string): boolean {
  return /^[a-zA-Z0-9_.-]{1,128}$/.test(id);
}
