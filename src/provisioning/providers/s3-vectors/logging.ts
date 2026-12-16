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
 * What THIS operation wrote to a bucket's logging, per region and bucket name:
 * the CFn configuration a `PutVectorBucketLogging` sent, or `null` for logging
 * off (the empty status, or a bucket this create made without logging, which
 * starts off). Only the capture right after cdkd's own write consumes it
 * (`readVectorBucketLoggingInto`): `afterOwnWrite` proves the resource was
 * written, not its logging, so an update that sent no logging call leaves no
 * note and the capture reads AWS (an out-of-band or `drift --accept`ed value
 * must stay in the baseline). Process-wide, in memory only, the Tags
 * precedent's shape (`tags-own-write-baseline.ts`).
 */
const loggingWrites = new Map<string, CfnObject | null>();

const writeKey = (region: string, vectorBucketName: string): string =>
  `${region}\u0000${vectorBucketName}`;

/** Note that this operation left `vectorBucketName`'s logging as `value` (`undefined`: off). */
export function noteVectorBucketLoggingWrite(
  region: string,
  vectorBucketName: string,
  value: CfnObject | undefined
): void {
  loggingWrites.set(writeKey(region, vectorBucketName), value === undefined ? null : value);
}

/** Forget every note: a unit test's isolation, never production. */
export function resetVectorBucketLoggingWritesForTests(): void {
  loggingWrites.clear();
}

/**
 * Drop a note an earlier operation left behind (its capture never ran: it
 * threw after the write), so this operation's capture cannot take it.
 */
export function clearVectorBucketLoggingWrite(region: string, vectorBucketName: string): void {
  loggingWrites.delete(writeKey(region, vectorBucketName));
}

/**
 * An update's `LoggingConfiguration` write: sent only when it changed, a
 * removal sending the empty status (logging off, as CloudFormation does), and
 * noted for the capture after it. Returns the `effectiveProperties` to record
 * when an unusable desired value was skipped — the previous value, or the key
 * dropped when that is unusable too — else `undefined`.
 */
export async function applyVectorBucketLoggingUpdate(
  client: S3VectorsClient,
  region: string,
  vectorBucketName: string,
  desired: DesiredVectorBucketLogging,
  properties: CfnObject,
  previousProperties: CfnObject,
  wrapLoggingError: (error: unknown) => ProvisioningError
): Promise<CfnObject | undefined> {
  clearVectorBucketLoggingWrite(region, vectorBucketName);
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
    throw wrapLoggingError(error);
  }
  noteVectorBucketLoggingWrite(region, vectorBucketName, next);
  return undefined;
}

/**
 * `readCurrentState`'s `LoggingConfiguration`, set on `out` only while
 * logging is on.
 *
 * On the capture right after cdkd's own write (`context.afterOwnWrite`), a
 * logging write THIS operation noted ({@link noteVectorBucketLoggingWrite})
 * is taken without a call: AWS stores the configuration as sent (a target
 * bucket ARN is refused, a name echoed back verbatim: measured us-east-1).
 * With no note (an update that sent no logging call) and on every other read
 * (drift, import, `state refresh-observed`), AWS is read. Only a bucket gone
 * between the calls leaves the key out; any other failure throws
 * (go-to-k/cdkd#6759).
 */
export async function readVectorBucketLoggingInto(
  out: CfnObject,
  client: S3VectorsClient,
  region: string,
  vectorBucketName: string,
  context: ReadCurrentStateContext | undefined,
  isNotFound: (error: unknown) => boolean,
  debug: (message: string) => void
): Promise<void> {
  if (context?.afterOwnWrite === true) {
    const key = writeKey(region, vectorBucketName);
    if (loggingWrites.has(key)) {
      const written = loggingWrites.get(key);
      loggingWrites.delete(key);
      if (written !== null && written !== undefined) {
        out['LoggingConfiguration'] = cfnVectorBucketLogging(vectorBucketLoggingStatus(written));
      }
      return;
    }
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
