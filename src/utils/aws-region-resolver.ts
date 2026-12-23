import { GetBucketLocationCommand, S3Client } from '@aws-sdk/client-s3';
import { awsClientDefaults, awsEndpointOverrideUrl } from './aws-client-defaults.js';
import { s3ClientDefaults } from './s3-client-defaults.js';

const cache = new Map<string, Promise<string>>();

export interface ResolveBucketRegionOptions {
  profile?: string;
  credentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  fallbackRegion?: string;
  region?: string;
}

/**
 * Keyed by endpoint too: AWS Emulator mixed mode can read one bucket name in both real AWS and the
 * emulator.
 */
function regionKey(bucketName: string): string {
  return JSON.stringify([awsEndpointOverrideUrl() ?? '', bucketName]);
}

/** SECURITY: only from a 200; a 301 is not owner-checked and can be another account's bucket. */
export function recordBucketRegion(bucketName: string, region: string | undefined): void {
  if (awsEndpointOverrideUrl() !== undefined) return;
  if (region === undefined || !/^[a-z]{2,}(?:-[a-z]+)+-\d+$/.test(region)) return;
  const key = regionKey(bucketName);
  if (!cache.has(key)) cache.set(key, Promise.resolve(region));
}

async function readClientRegion(client: S3Client): Promise<string | undefined> {
  try {
    const config = (client as { config?: { region?: unknown } }).config;
    if (!config || typeof config.region !== 'function') return undefined;
    const region = await (config.region as () => Promise<unknown>)();
    return typeof region === 'string' && region.length > 0 ? region : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Not HeadBucket: SDK v3 turns its cross-region 301 into `Unknown`. Probe in the bucket's
 * partition, so never pin us-east-1.
 */
export async function resolveBucketRegion(
  bucketName: string,
  opts: ResolveBucketRegionOptions = {}
): Promise<string> {
  const key = regionKey(bucketName);
  const cached = cache.get(key);
  if (cached) return cached;

  let probeFailed = false;

  const promise = (async (): Promise<string> => {
    // Call awsClientDefaults() inside each client literal, not in `auth` (no shared handler), and
    // before `auth` so explicit credentials win.
    const auth = {
      ...(opts.profile && { profile: opts.profile }),
      ...(opts.credentials && { credentials: opts.credentials }),
    };
    const explicitRegion = opts.region ?? opts.fallbackRegion;
    let client = new S3Client({
      ...awsClientDefaults({ profile: opts.profile }),
      ...s3ClientDefaults(),
      ...auth,
      ...(explicitRegion && { region: explicitRegion }),
    });
    let probeRegion = explicitRegion ?? (await readClientRegion(client));
    if (!probeRegion) {
      client.destroy();
      probeRegion = 'us-east-1';
      client = new S3Client({
        ...awsClientDefaults({ profile: opts.profile }),
        ...s3ClientDefaults(),
        ...auth,
        region: probeRegion,
      });
    }
    try {
      const { expectedOwnerParam } = await import('./expected-bucket-owner.js');
      const response = await client.send(
        new GetBucketLocationCommand({
          Bucket: bucketName,
          ...(await expectedOwnerParam(client)),
        })
      );
      return response.LocationConstraint || 'us-east-1';
    } catch {
      probeFailed = true;
      return opts.fallbackRegion ?? probeRegion;
    } finally {
      client.destroy();
    }
  })();

  cache.set(key, promise);
  const region = await promise;
  if (probeFailed && cache.get(key) === promise) cache.delete(key);
  return region;
}

export function clearBucketRegionCache(): void {
  cache.clear();
}

export async function resolveCrossAccountStateBucket(
  accountId: string,
  credentials: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  }
): Promise<{ bucket: string; region: string }> {
  const bucket = `cdkd-state-${accountId}`;
  const region = await resolveBucketRegion(bucket, { credentials });
  return { bucket, region };
}
