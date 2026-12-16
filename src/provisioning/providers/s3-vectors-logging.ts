import type {
  LoggingEnabled,
  PartitionDateSource,
  VectorBucketLoggingStatus,
} from '@aws-sdk/client-s3vectors';

/**
 * `AWS::S3Vectors::VectorBucket` `LoggingConfiguration` (PR #8389), CFn shape
 * <-> `PutVectorBucketLogging` / `GetVectorBucketLogging`'s
 * `vectorBucketLoggingStatus.loggingEnabled`.
 *
 * Member map, all five CFn paths of the schema fixture against the SDK's
 * serde aliases: `TargetBucket` -> `targetBucket`, `TargetPrefix` ->
 * `targetPrefix`, `TargetObjectKeyFormat` -> `targetObjectKeyFormat`,
 * `.PartitionedPrefix` -> `partitionedPrefix`, `.PartitionDateSource` ->
 * `partitionDateSource`. No divergence beyond the case.
 *
 * Every member is schema-required, so a declared configuration always enables
 * logging; the EMPTY status turns it off, which is what CloudFormation does
 * when the property is removed (measured us-east-1, 2026-12-16: after the
 * removal update `GetVectorBucketLogging` answered
 * `{"vectorBucketLoggingStatus":{}}`).
 */

type CfnObject = Record<string, unknown>;

function isCfnObject(value: unknown): value is CfnObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The desired `LoggingConfiguration`, read before any call. */
export type DesiredVectorBucketLogging =
  | { kind: 'absent' }
  | { kind: 'usable'; value: CfnObject }
  | { kind: 'unusable'; reason: string };

/**
 * Read the desired `LoggingConfiguration`: absent, usable, or unusable (not an
 * object, or a required string member missing or not a string — sent as-is,
 * AWS would refuse it only after the bucket or an earlier write landed).
 * The caller picks the action: a template path refuses, a state-borne one
 * warns and keeps what AWS holds.
 */
export function readDesiredVectorBucketLogging(value: unknown): DesiredVectorBucketLogging {
  if (value === undefined) return { kind: 'absent' };
  if (!isCfnObject(value)) {
    return { kind: 'unusable', reason: 'LoggingConfiguration must be an object' };
  }
  const keyFormat = isCfnObject(value['TargetObjectKeyFormat'])
    ? value['TargetObjectKeyFormat']
    : undefined;
  const partitioned = isCfnObject(keyFormat?.['PartitionedPrefix'])
    ? keyFormat['PartitionedPrefix']
    : undefined;
  const members: [string, unknown][] = [
    ['TargetBucket', value['TargetBucket']],
    ['TargetPrefix', value['TargetPrefix']],
    [
      'TargetObjectKeyFormat.PartitionedPrefix.PartitionDateSource',
      partitioned?.['PartitionDateSource'],
    ],
  ];
  for (const [member, memberValue] of members) {
    if (typeof memberValue !== 'string') {
      return { kind: 'unusable', reason: `LoggingConfiguration.${member} must be a string` };
    }
  }
  return { kind: 'usable', value };
}

/**
 * CFn `LoggingConfiguration` -> the status `PutVectorBucketLogging` sends;
 * `undefined` (a removal) -> the empty status, which turns logging off.
 * Call only with a value {@link readDesiredVectorBucketLogging} found usable.
 */
export function vectorBucketLoggingStatus(cfn: CfnObject | undefined): VectorBucketLoggingStatus {
  if (cfn === undefined) return {};
  const keyFormat = cfn['TargetObjectKeyFormat'] as CfnObject;
  const partitioned = keyFormat['PartitionedPrefix'] as CfnObject;
  const loggingEnabled: LoggingEnabled = {
    targetBucket: cfn['TargetBucket'] as string,
    targetPrefix: cfn['TargetPrefix'] as string,
    targetObjectKeyFormat: {
      partitionedPrefix: {
        partitionDateSource: partitioned['PartitionDateSource'] as PartitionDateSource,
      },
    },
  };
  return { loggingEnabled };
}

/**
 * `GetVectorBucketLogging`'s status -> CFn `LoggingConfiguration`, or
 * `undefined` while logging is off (every member is required, so there is no
 * "off" value to emit). A member AWS did not return stays absent.
 */
export function cfnVectorBucketLogging(
  status: VectorBucketLoggingStatus | undefined
): CfnObject | undefined {
  const l = status?.loggingEnabled;
  if (l === undefined) return undefined;
  const out: CfnObject = {};
  if (l.targetBucket !== undefined) out['TargetBucket'] = l.targetBucket;
  if (l.targetPrefix !== undefined) out['TargetPrefix'] = l.targetPrefix;
  const source = l.targetObjectKeyFormat?.partitionedPrefix?.partitionDateSource;
  if (l.targetObjectKeyFormat !== undefined) {
    out['TargetObjectKeyFormat'] =
      l.targetObjectKeyFormat.partitionedPrefix !== undefined
        ? {
            PartitionedPrefix: source !== undefined ? { PartitionDateSource: source } : {},
          }
        : {};
  }
  return out;
}
