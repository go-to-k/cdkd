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

/** PutVectorBucketLogging with an empty status turns logging off. */

type CfnObject = Record<string, unknown>;

function isCfnObject(value: unknown): value is CfnObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type DesiredVectorBucketLogging =
  | { kind: 'absent' }
  | { kind: 'usable'; value: CfnObject }
  | { kind: 'unusable'; refusal: string };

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
 * Note only logging THIS operation wrote; an update that sent no logging call must leave none, so
 * the capture reads AWS.
 */
const loggingWrites = new Map<string, CfnObject | null>();

const writeKey = (region: string, vectorBucketName: string): string =>
  `${region}\u0000${vectorBucketName}`;

export function noteVectorBucketLoggingWrite(
  region: string,
  vectorBucketName: string,
  value: CfnObject | undefined
): void {
  loggingWrites.set(writeKey(region, vectorBucketName), value === undefined ? null : value);
}

export function resetVectorBucketLoggingWritesForTests(): void {
  loggingWrites.clear();
}

export function clearVectorBucketLoggingWrite(region: string, vectorBucketName: string): void {
  loggingWrites.delete(writeKey(region, vectorBucketName));
}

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
