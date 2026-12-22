import {
  GetBucketDefaultStorageClassCommand,
  PutBucketDefaultStorageClassCommand,
  type BucketDefaultStorageClass,
} from '@aws-sdk/client-s3';
import type { S3BucketProvider } from '../s3-bucket-provider.js';
import { safeMsg } from '../../../utils/display-safe.js';

/** S3 has no Delete for DefaultStorageClass; STANDARD is the unset state. */
export const DEFAULT_STORAGE_CLASS_UNSET = 'STANDARD';

/** By presence, not `??`: a declared `null` is sent so S3 refuses it. */
export function defaultStorageClassOf(properties: Record<string, unknown>): unknown {
  const declared = properties['DefaultStorageClass'];
  return declared === undefined ? DEFAULT_STORAGE_CLASS_UNSET : declared;
}

export async function applyDefaultStorageClass(
  this: S3BucketProvider,
  bucketName: string,
  storageClass: unknown
): Promise<void> {
  await this.s3Client.send(
    new PutBucketDefaultStorageClassCommand({
      Bucket: bucketName,
      DefaultStorageClassConfiguration: {
        DefaultStorageClass: storageClass as BucketDefaultStorageClass,
      },
    })
  );
  this.logger.debug(safeMsg`Applied DefaultStorageClass to bucket ${this.shown(bucketName)}`);
}

export async function applyDefaultStorageClassForCreate(
  this: S3BucketProvider,
  bucketName: string,
  properties: Record<string, unknown>
): Promise<void> {
  if (properties['DefaultStorageClass'] === undefined) return;
  await applyDefaultStorageClass.call(this, bucketName, properties['DefaultStorageClass']);
}

/**
 * Compare as declared: an explicit STANDARD over an undeclared (possibly different live) value
 * must be written.
 */
export async function applyDefaultStorageClassDiff(
  this: S3BucketProvider,
  bucketName: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): Promise<void> {
  if (properties['DefaultStorageClass'] === previousProperties['DefaultStorageClass']) return;
  await applyDefaultStorageClass.call(this, bucketName, defaultStorageClassOf(properties));
}

export async function readDefaultStorageClass(
  this: S3BucketProvider,
  bucket: string
): Promise<string> {
  const resp = await this.s3Client.send(
    new GetBucketDefaultStorageClassCommand({ Bucket: bucket })
  );
  return resp.DefaultStorageClassConfiguration?.DefaultStorageClass ?? DEFAULT_STORAGE_CLASS_UNSET;
}
