import { S3Client } from '@aws-sdk/client-s3';
import { resolveBucketRegion } from './aws-region-resolver.js';
import { awsClientDefaults } from './aws-client-defaults.js';
import { quietS3Logger } from './sdk-call-log.js';
import { s3ClientDefaults } from './s3-client-defaults.js';

export interface RebuildClientCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface RebuildClientForBucketRegionOptions {
  profile?: string;
  credentials?: RebuildClientCredentials;
  reuseClientCredentials?: boolean;
  /** Only for an owned client: the shared AwsClients.s3 must not be destroyed. */
  destroyOldClient?: boolean;
  tolerateNonStandardClient?: boolean;
  onRebuild?: (info: { bucket: string; bucketRegion: string; currentRegion: unknown }) => void;
}

// Keep separate from aws-region-resolver.ts: tests mock resolveBucketRegion, and vitest cannot
// intercept an in-module call.
export async function rebuildClientForBucketRegion(
  client: S3Client,
  bucket: string,
  opts: RebuildClientForBucketRegionOptions = {}
): Promise<S3Client | null> {
  const config = (
    client as {
      config?: { region?: unknown; credentials?: unknown };
    }
  ).config;

  if (!config || typeof config.region !== 'function') {
    if (opts.tolerateNonStandardClient) {
      return null;
    }
  }

  const currentRegion = await (config!.region as () => Promise<unknown>)();
  const fallbackRegion = typeof currentRegion === 'string' ? currentRegion : undefined;

  let probeCredentials: RebuildClientCredentials | undefined;
  if (opts.credentials) {
    probeCredentials = opts.credentials;
  } else if (opts.reuseClientCredentials && typeof config!.credentials === 'function') {
    try {
      probeCredentials = (await (
        config!.credentials as () => Promise<unknown>
      )()) as RebuildClientCredentials;
    } catch {
      probeCredentials = undefined;
    }
  }

  const bucketRegion = await resolveBucketRegion(bucket, {
    ...(opts.profile && { profile: opts.profile }),
    ...(probeCredentials && { credentials: probeCredentials }),
    ...(fallbackRegion && { fallbackRegion }),
  });

  if (bucketRegion === currentRegion) {
    return null;
  }

  opts.onRebuild?.({ bucket, bucketRegion, currentRegion });

  const rebuiltCredentials = opts.credentials
    ? opts.credentials
    : opts.reuseClientCredentials
      ? ((client as { config: { credentials: unknown } }).config.credentials as never)
      : undefined;

  const replacement = new S3Client({
    ...awsClientDefaults({ profile: opts.profile }),
    ...s3ClientDefaults(),
    region: bucketRegion,
    ...(opts.profile && { profile: opts.profile }),
    ...(rebuiltCredentials !== undefined && { credentials: rebuiltCredentials }),
    logger: quietS3Logger(),
  });

  if (opts.destroyOldClient) {
    client.destroy();
  }

  return replacement;
}
