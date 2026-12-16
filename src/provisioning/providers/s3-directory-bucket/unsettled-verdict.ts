/**
 * go-to-k/cdkd#8453: `AWS::S3Express::DirectoryBucket`'s verdict, for the
 * settle proof after an update (`ResourceProvider.unsettledValueSettled`), on
 * a configuration the template REMOVED: `update()` sends a Delete for each
 * one it held (`create.ts`), and a read still showing it is not settled.
 */
import { holdsNothing } from '../s3-bucket/unsettled-verdict.js';
import { isPlainObject } from '../s3-bucket/shared.js';

/**
 * `DeleteBucketEncryption` leaves SSE-S3 (`AES256`) with no KMS key. Bucket
 * keys are not judged: S3 Express reports them on its own terms.
 */
function sseS3Default(live: unknown): boolean {
  if (!isPlainObject(live)) return false;
  const rules = live['ServerSideEncryptionConfiguration'];
  if (rules === undefined) return true;
  if (!Array.isArray(rules)) return false;
  return rules.every((rule: unknown) => {
    if (!isPlainObject(rule)) return false;
    const sse = rule['ServerSideEncryptionByDefault'];
    if (sse === undefined) return true;
    return (
      isPlainObject(sse) &&
      (sse['SSEAlgorithm'] === undefined || sse['SSEAlgorithm'] === 'AES256') &&
      sse['KMSMasterKeyID'] === undefined
    );
  });
}

type RemovalVerdict = 'sends-nothing' | ((live: unknown) => boolean);

/**
 * Per key `readState` reports, what it reads once the removal landed.
 * Tuples, not an object literal: `gen-nested-key-coverage` reads a spelled CFn
 * key in a provider directory as a write.
 */
export const DIRECTORY_BUCKET_REMOVAL_VERDICTS: ReadonlyMap<string, RemovalVerdict> = new Map<
  string,
  RemovalVerdict
>([
  // `DeleteBucketEncryption`: back to the SSE-S3 default.
  ['BucketEncryption', sseS3Default],
  // Create-only: a change replaces the bucket.
  ['BucketName', 'sends-nothing'],
  ['DataRedundancy', 'sends-nothing'],
  ['InventoryConfigurations', holdsNothing],
  ['LifecycleConfiguration', holdsNothing],
  ['MetricsConfigurations', holdsNothing],
  // Proven by the tag comparison before any verdict is asked.
  ['Tags', 'sends-nothing'],
]);

/** No verdict for a declared name: `readUnsettled` already answers in the template's spelling. */
export function directoryBucketUnsettledValueSettled(
  name: string,
  desired: Record<string, unknown>,
  live: unknown
): boolean | undefined {
  if (desired[name] !== undefined) return undefined;
  const removed = DIRECTORY_BUCKET_REMOVAL_VERDICTS.get(name);
  if (removed === undefined) return false;
  return removed === 'sends-nothing' ? undefined : removed(live);
}
