import {
  GetVectorBucketLoggingCommand,
  PutVectorBucketLoggingCommand,
  type LoggingEnabled,
  type PartitionDateSource,
  type S3VectorsClient,
  type VectorBucketLoggingStatus,
} from '@aws-sdk/client-s3vectors';
import { isDeepStrictEqual } from 'node:util';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { ReadCurrentStateContext } from '../../../types/resource.js';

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
  | { kind: 'unusable'; refusal: string };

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
    return { kind: 'unusable', refusal: 'LoggingConfiguration must be an object' };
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
      return { kind: 'unusable', refusal: `LoggingConfiguration.${member} must be a string` };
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

/**
 * The desired `LoggingConfiguration` of a create or update, checked before
 * any call: unusable is refused on a template path; on a state-borne one
 * (`stateBorne`: a rollback replay, `drift --revert`) it warns and the
 * caller leaves logging as AWS holds it.
 */
export function checkDesiredVectorBucketLogging(
  value: unknown,
  stateBorne: boolean,
  resourceType: string,
  logicalId: string,
  physicalId: string | undefined,
  warn: (message: string) => void,
  skipped: string
): DesiredVectorBucketLogging {
  const desired = readDesiredVectorBucketLogging(value);
  if (desired.kind !== 'unusable') return desired;
  const refusal = `${desired.refusal} for ${resourceType} ${logicalId}`;
  if (!stateBorne) {
    throw new ProvisioningError(
      `${refusal}; refusing before any call`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  warn(safeMsg`${refusal}; ${skipped}`);
  return desired;
}

/**
 * An update's `LoggingConfiguration` write: sent only when it changed, a
 * removal sending the empty status (logging off, as CloudFormation does).
 * Returns the `effectiveProperties` to record when an unusable desired value
 * was skipped — the previous value, or the key dropped when that is unusable
 * too — else `undefined`.
 */
export async function applyVectorBucketLoggingUpdate(
  client: S3VectorsClient,
  vectorBucketName: string,
  desired: DesiredVectorBucketLogging,
  properties: CfnObject,
  previousProperties: CfnObject,
  onFailure: (error: unknown) => ProvisioningError
): Promise<CfnObject | undefined> {
  if (desired.kind === 'unusable') {
    const effective = { ...properties };
    const previous = readDesiredVectorBucketLogging(previousProperties['LoggingConfiguration']);
    if (previous.kind === 'usable') {
      effective['LoggingConfiguration'] = structuredClone(previous.value);
    } else {
      delete effective['LoggingConfiguration'];
    }
    return effective;
  }
  const next = desired.kind === 'usable' ? desired.value : undefined;
  if (isDeepStrictEqual(next, previousProperties['LoggingConfiguration'])) return undefined;
  try {
    await client.send(
      new PutVectorBucketLoggingCommand({
        vectorBucketName,
        vectorBucketLoggingStatus: vectorBucketLoggingStatus(next),
      })
    );
  } catch (error) {
    throw onFailure(error);
  }
  return undefined;
}

/**
 * `readCurrentState`'s `LoggingConfiguration`, set on `out` only while
 * logging is on.
 *
 * On the capture right after cdkd's own write (`context.afterOwnWrite`) a
 * USABLE or ABSENT declared value is what the write left (a create sends it
 * onto a bucket whose logging starts off; an update sends it when it changed,
 * the empty status on removal), and AWS stores it as sent (a target bucket
 * ARN is refused, a name echoed back verbatim: measured us-east-1), so an
 * ordinary deploy issues no extra call. An unusable one was skipped, so AWS
 * is read. Every other read (drift, import, `state refresh-observed`) reads
 * AWS. Only a bucket gone between the calls leaves the key out; any other
 * failure throws (go-to-k/cdkd#6759).
 */
export async function readVectorBucketLoggingInto(
  out: CfnObject,
  client: S3VectorsClient,
  vectorBucketName: string,
  properties: CfnObject | undefined,
  context: ReadCurrentStateContext | undefined,
  isNotFound: (error: unknown) => boolean,
  debug: (message: string) => void
): Promise<void> {
  if (context?.afterOwnWrite === true && properties !== undefined) {
    const declared = readDesiredVectorBucketLogging(properties['LoggingConfiguration']);
    if (declared.kind === 'usable') {
      out['LoggingConfiguration'] = cfnVectorBucketLogging(
        vectorBucketLoggingStatus(declared.value)
      );
      return;
    }
    if (declared.kind === 'absent') return;
  }
  try {
    const resp = await client.send(new GetVectorBucketLoggingCommand({ vectorBucketName }));
    const logging = cfnVectorBucketLogging(resp.vectorBucketLoggingStatus);
    if (logging !== undefined) out['LoggingConfiguration'] = logging;
  } catch (error) {
    if (!isNotFound(error)) throw error;
    debug(
      safeMsg`S3Vectors GetVectorBucketLogging(${vectorBucketName}) failed: ${describeAwsFailure(error).detail}`
    );
  }
}
