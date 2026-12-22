import type { S3StateBackend } from '../s3-state-backend.js';
import { S3Client, HeadObjectCommand } from '@aws-sdk/client-s3';
import { rebuildClientForBucketRegion } from '../../utils/bucket-region-client.js';
import { awsClientDefaults } from '../../utils/aws-client-defaults.js';
import { s3ClientDefaults } from '../../utils/s3-client-defaults.js';
import { isNoSuchKey } from './shared.js';

export async function clientForScan(this: S3StateBackend): Promise<S3Client> {
  await this.ensureClientForBucket();
  if (this.scanClient !== undefined) return this.scanClient;
  if (!(this.s3Client instanceof S3Client)) return this.s3Client;
  const region = await this.s3Client.config.region();
  this.scanClient = new S3Client({
    ...awsClientDefaults(this.clientOpts.profile ? { profile: this.clientOpts.profile } : {}),
    ...s3ClientDefaults(),
    region,
    credentials: this.s3Client.config.credentials,
  });
  return this.scanClient;
}

/** S3 closes idle keep-alive sockets after about 5s. Never throws. */
export async function warmConnections(
  this: S3StateBackend,
  stackName: string,
  region: string,
  count: number
): Promise<void> {
  try {
    await this.ensureClientForBucket();
    const owner = await this.ownerParam();
    const key = this.getStateKey(stackName, region);
    await Promise.allSettled(
      Array.from({ length: count }, () =>
        this.s3Client.send(
          new HeadObjectCommand({ Bucket: this.config.bucket, ...owner, Key: key })
        )
      )
    );
  } catch {
    // Only a warm-up: the writes it serves open their own connections.
  }
}

/** Concurrent callers must share one in-flight resolution. */
export async function ensureClientForBucket(this: S3StateBackend): Promise<void> {
  if (this.clientResolved) return;
  if (this.resolveInFlight) return this.resolveInFlight;

  this.resolveInFlight = (async (): Promise<void> => {
    try {
      const replacement = await rebuildClientForBucketRegion(this.s3Client, this.config.bucket, {
        ...(this.clientOpts.profile && { profile: this.clientOpts.profile }),
        ...(this.clientOpts.credentials && { credentials: this.clientOpts.credentials }),
        destroyOldClient: true,
        onRebuild: ({ bucketRegion, currentRegion }) => {
          this.logger.debug(
            `State bucket '${this.config.bucket}' is in '${bucketRegion}' (client was '${String(currentRegion)}'); rebuilding S3 client.`
          );
        },
      });
      if (replacement) {
        this.s3Client = replacement;
      }
      this.clientResolved = true;
    } finally {
      this.resolveInFlight = null;
    }
  })();

  return this.resolveInFlight;
}

export async function headObject(this: S3StateBackend, key: string): Promise<boolean> {
  try {
    await this.s3Client.send(
      new HeadObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: key,
      })
    );
    return true;
  } catch (error) {
    if (isNoSuchKey(error) || (error as { name?: string }).name === 'NotFound') {
      return false;
    }
    throw error;
  }
}
