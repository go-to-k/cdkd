import { holdsNothing } from '../s3-bucket/unsettled-verdict.js';
import { isPlainObject } from '../s3-bucket/shared.js';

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
      isPlainObject(sse) && (sse['SSEAlgorithm'] === undefined || sse['SSEAlgorithm'] === 'AES256')
    );
  });
}

type RemovalVerdict = 'sends-nothing' | ((live: unknown) => boolean);

/**
 * Keep tuples, not an object literal: `gen-nested-key-coverage` reads a spelled CFn key here as a
 * write.
 */
export const DIRECTORY_BUCKET_REMOVAL_VERDICTS: ReadonlyMap<string, RemovalVerdict> = new Map<
  string,
  RemovalVerdict
>([
  ['BucketEncryption', sseS3Default],
  ['BucketName', 'sends-nothing'],
  ['DataRedundancy', 'sends-nothing'],
  ['InventoryConfigurations', holdsNothing],
  ['LifecycleConfiguration', holdsNothing],
  ['MetricsConfigurations', holdsNothing],
  ['Tags', 'sends-nothing'],
]);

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
