import {
  GetBucketDefaultStorageClassCommand,
  PutBucketDefaultStorageClassCommand,
  type BucketDefaultStorageClass,
} from '@aws-sdk/client-s3';
import type { S3BucketProvider } from '../s3-bucket-provider.js';
import { safeMsg } from '../../../utils/display-safe.js';

/**
 * `DefaultStorageClass` (go-to-k/cdkd#7461): the storage class an object
 * written without one is stored in. S3 has no Delete call for it; a bucket that
 * never set one reads back `STANDARD`, so `STANDARD` IS the unset state.
 * CloudFormation resets a removed property to `STANDARD` (measured: a stack
 * update dropping `INTELLIGENT_TIERING` left the bucket reading `STANDARD`), and
 * `update()` does the same.
 */
export const DEFAULT_STORAGE_CLASS_UNSET = 'STANDARD';

/**
 * The declared value, `STANDARD` when the template omits it. By PRESENCE, not
 * `??`: a declared `null` is sent as declared and S3 refuses it, rather than
 * reading as the default.
 */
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
        // S3 validates it: any other value, a non-string included, is refused
        // (InvalidArgument / MalformedXML), never stored.
        DefaultStorageClass: storageClass as BucketDefaultStorageClass,
      },
    })
  );
  this.logger.debug(safeMsg`Applied DefaultStorageClass to bucket ${this.shown(bucketName)}`);
}

/**
 * CREATE: only a declared value is sent. A new bucket already reads
 * `STANDARD`, and an undeclared one on a bucket that predates this create is
 * the owner's to keep (the `AbacStatus` rule in `create.ts`).
 */
export async function applyDefaultStorageClassForCreate(
  this: S3BucketProvider,
  bucketName: string,
  properties: Record<string, unknown>
): Promise<void> {
  if (properties['DefaultStorageClass'] === undefined) return;
  await applyDefaultStorageClass.call(this, bucketName, properties['DefaultStorageClass']);
}

/**
 * UPDATE: one Put when the DECLARED values differ, absent sending `STANDARD`,
 * so a removal resets it like CloudFormation does. Compared as declared, not
 * defaulted: an explicit `STANDARD` added over an undeclared value (which may
 * be anything live: an adopted bucket, a console change) is written too.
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

/**
 * The live value for `readCurrentState`. Strict like `readAbacStatus`
 * (go-to-k/cdkd#6759): a denied or throttled read THROWS, so drift reports
 * `readFailed` instead of reporting clean over a value it never compared.
 */
export async function readDefaultStorageClass(
  this: S3BucketProvider,
  bucket: string
): Promise<string> {
  const resp = await this.s3Client.send(
    new GetBucketDefaultStorageClassCommand({ Bucket: bucket })
  );
  return resp.DefaultStorageClassConfiguration?.DefaultStorageClass ?? DEFAULT_STORAGE_CLASS_UNSET;
}
