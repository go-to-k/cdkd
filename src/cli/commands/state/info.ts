import { Command } from 'commander';
import {
  GetBucketLocationCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  type S3Client,
} from '@aws-sdk/client-s3';
import { commonOptions, stateOptions } from '../../options.js';
import { getLogger, reserveStdoutForPayload } from '../../../utils/logger.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import { withErrorHandling } from '../../../utils/error-handler.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import {
  displayIdent,
  safeMsg,
  stringifyJsonPayload,
  STACK_REF_MAX_CODE_POINTS,
} from '../../../utils/display-safe.js';
import { LISTING_ENCODING_TYPE, decodeListingKey } from '../../../utils/s3-listing-keys.js';
import { setAwsClients, AwsClients } from '../../../utils/aws-clients.js';
import { applyRoleArnIfSet } from '../../../utils/role-arn.js';
import {
  exportInferredRegionForSdk,
  foldRegionOption,
  legacyStateBucketFallbackRegion,
  resolveEffectiveRegion,
} from '../../region-options.js';
import {
  resolveStateBucketWithDefaultAndSource,
  type StateBucketSource,
} from '../../config-loader.js';
import { BOOTSTRAP_MARKER_PREFIX, parseBootstrapMarker } from '../../../assets/asset-storage.js';
import type { StackState } from '../../../types/state.js';
import { expectedOwnerParam } from '../../../utils/expected-bucket-owner.js';
import { rebuildClientForBucketRegion } from '../../../utils/bucket-region-client.js';
import { writeStdout } from '../../../utils/terminal-write.js';

function formatBucketSource(source: StateBucketSource): string {
  switch (source) {
    case 'cli-flag':
      return '--state-bucket flag';
    case 'env':
      return 'CDKD_STATE_BUCKET env';
    case 'cdk.json':
      return 'cdk.json (context.cdkd.stateBucket)';
    case 'default':
      return 'default (account ID from STS)';
    case 'default-legacy':
      return 'default (legacy region-suffixed name; cdkd state migrate recommended)';
  }
}

async function detectBucketRegion(s3: S3Client, bucket: string): Promise<string | undefined> {
  try {
    const resp = await s3.send(
      new GetBucketLocationCommand({
        Bucket: bucket,
        ...(await expectedOwnerParam(s3)),
      })
    );
    // S3 returns null/empty LocationConstraint for us-east-1.
    const constraint: string | undefined = resp.LocationConstraint;
    if (!constraint) return 'us-east-1';
    if (constraint === 'EU') return 'eu-west-1';
    return constraint;
  } catch {
    return undefined;
  }
}

async function listStateFileKeys(s3: S3Client, bucket: string, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let continuationToken: string | undefined;
  const searchPrefix = `${prefix}/`;
  do {
    const resp = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: searchPrefix,
        // Without URL encoding, the XML round-trip turns a CR in a key into LF, addressing the
        // wrong object.
        EncodingType: LISTING_ENCODING_TYPE,
        ...(continuationToken && { ContinuationToken: continuationToken }),
      })
    );
    for (const obj of resp.Contents ?? []) {
      const key = decodeListingKey(obj.Key);
      if (typeof key === 'string' && key.endsWith('/state.json')) {
        keys.push(key);
      }
    }
    continuationToken = resp.NextContinuationToken;
  } while (continuationToken);
  return keys;
}

async function readSchemaVersion(
  s3: S3Client,
  bucket: string,
  keys: string[]
): Promise<number | 'unknown'> {
  if (keys.length === 0) return 'unknown';
  try {
    const resp = await s3.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: keys[0]!,
        ...(await expectedOwnerParam(s3)),
      })
    );
    if (!resp.Body) return 'unknown';
    const body = await resp.Body.transformToString();
    const parsed = JSON.parse(body) as Partial<StackState>;
    return typeof parsed.version === 'number' ? parsed.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

interface AssetStorageInfo {
  region: string;
  assetBucket: string;
  containerRepo: string;
  createdAt: string;
}

async function listAssetStorageMarkers(s3: S3Client, bucket: string): Promise<AssetStorageInfo[]> {
  const logger = getLogger();
  const entries: AssetStorageInfo[] = [];
  let continuationToken: string | undefined;
  const keys: string[] = [];
  do {
    const resp = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: BOOTSTRAP_MARKER_PREFIX,
        // URL encoding keeps the key exact; it is sliced into a region and passed back to
        // GetObject.
        EncodingType: LISTING_ENCODING_TYPE,
        ...(continuationToken && { ContinuationToken: continuationToken }),
      })
    );
    for (const obj of resp.Contents ?? []) {
      const markerKey = decodeListingKey(obj.Key);
      if (
        typeof markerKey === 'string' &&
        markerKey.startsWith(BOOTSTRAP_MARKER_PREFIX) &&
        markerKey.endsWith('.json')
      ) {
        keys.push(markerKey);
      }
    }
    continuationToken = resp.NextContinuationToken;
  } while (continuationToken);

  for (const key of keys) {
    const region = key.slice(BOOTSTRAP_MARKER_PREFIX.length, -'.json'.length);
    try {
      const resp = await s3.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          ...(await expectedOwnerParam(s3)),
        })
      );
      const body = (await resp.Body?.transformToString()) ?? '';
      const marker = parseBootstrapMarker(body, key);
      entries.push({
        region,
        assetBucket: marker.assetBucket,
        containerRepo: marker.containerRepo,
        createdAt: marker.createdAt,
      });
    } catch (error) {
      logger.warn(
        safeMsg`Skipping malformed/unreadable bootstrap marker ` +
          safeMsg`${displayIdent(key, { maxCodePoints: STACK_REF_MAX_CODE_POINTS })}: ${(error as Error).message}`
      );
    }
  }
  return entries.sort((a, b) => a.region.localeCompare(b.region));
}

/** `state info --json` shape is a stable contract. */
interface StateInfoJson {
  bucket: string;
  region: string | null;
  regionSource: 'flag' | 'auto-detected' | 'unknown';
  bucketSource: StateBucketSource;
  schemaVersion: number | 'unknown';
  stackCount: number;
  assetStorage: AssetStorageInfo[];
}

async function stateInfoCommand(options: {
  json: boolean;
  stateBucket?: string;
  statePrefix: string;
  region?: string;
  profile?: string;
  roleArn?: string;
  verbose: boolean;
}): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');

  // Reserve stdout before anything can print on it, including the `Assumed role` log in
  // applyRoleArnIfSet.
  if (options.json) {
    reserveStdoutForPayload();
  }

  foldRegionOption(options);
  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  const awsClients = new AwsClients({
    ...(options.region && { region: options.region }),
    ...(options.profile && { profile: options.profile }),
  });
  setAwsClients(awsClients);

  let regionCorrectedS3: S3Client | null = null;

  try {
    const effectiveRegion = await resolveEffectiveRegion(options);
    exportInferredRegionForSdk(effectiveRegion);
    const region = effectiveRegion.region;
    const resolved = await resolveStateBucketWithDefaultAndSource(
      options.stateBucket,
      region,
      legacyStateBucketFallbackRegion(effectiveRegion)
    );
    const bucket = resolved.bucket;
    const prefix = options.statePrefix;

    const stateBackend = new S3StateBackend(awsClients.s3, { bucket, prefix });
    await stateBackend.verifyBucketExists();

    // Raw bucket reads need a region-corrected client, else S3 returns PermanentRedirect for a
    // cross-region bucket.
    regionCorrectedS3 = await rebuildClientForBucketRegion(awsClients.s3, bucket, {
      reuseClientCredentials: true,
      tolerateNonStandardClient: true,
      onRebuild: ({ bucketRegion, currentRegion }) => {
        logger.debug(
          safeMsg`State bucket '${bucket}' is in '${bucketRegion}' (state-info client was '${String(currentRegion)}'); building a region-corrected S3 client for info reads.`
        );
      },
    });
    const infoS3 = regionCorrectedS3 ?? awsClients.s3;

    const detectedRegion = await detectBucketRegion(infoS3, bucket);
    const stateFileKeys = await listStateFileKeys(infoS3, bucket, prefix);
    const schemaVersion = await readSchemaVersion(infoS3, bucket, stateFileKeys);
    const assetStorage = await listAssetStorageMarkers(infoS3, bucket);

    if (options.json) {
      const json: StateInfoJson = {
        bucket,
        region: detectedRegion ?? null,
        regionSource: detectedRegion ? 'auto-detected' : 'unknown',
        bucketSource: resolved.source,
        schemaVersion,
        stackCount: stateFileKeys.length,
        assetStorage,
      };
      process.stdout.write(`${stringifyJsonPayload(json)}\n`);
      return;
    }

    const lines: string[] = [];
    lines.push(`State bucket:    ${bucket}`);
    if (detectedRegion) {
      lines.push(`Region:          ${detectedRegion} (auto-detected via GetBucketLocation)`);
    } else {
      lines.push('Region:          unknown (GetBucketLocation failed or denied)');
    }
    lines.push(`Source:          ${formatBucketSource(resolved.source)}`);
    lines.push(`Schema version:  ${schemaVersion}`);
    lines.push(`Stacks:          ${stateFileKeys.length}`);
    if (assetStorage.length === 0) {
      lines.push(
        `Asset storage:   legacy (CDK bootstrap) — run ${cdkdRemedy('cdkd bootstrap')} to opt in`
      );
    } else {
      lines.push(`Asset storage:   cdkd-assets mode in ${assetStorage.length} region(s)`);
      // Marker keys and bodies are untrusted and go to stdout raw, hence displayIdent.
      for (const entry of assetStorage) {
        lines.push(
          `  ${displayIdent(entry.region)}: ${displayIdent(entry.assetBucket)} / ${displayIdent(entry.containerRepo, { maxCodePoints: STACK_REF_MAX_CODE_POINTS })}`
        );
      }
    }
    writeStdout(`${lines.join('\n')}\n`);
  } finally {
    // The original `awsClients.s3` is shared and owned by `awsClients.destroy()`.
    regionCorrectedS3?.destroy();
    awsClients.destroy();
  }
}

export function createStateInfoCommand(): Command {
  const cmd = new Command('info')
    .description(
      'Show cdkd state bucket info (bucket name, region, source, schema version, stack count)'
    )
    .option('--json', 'Output as JSON', false)
    .action(withErrorHandling(stateInfoCommand));

  [...commonOptions, ...stateOptions].forEach((opt) => cmd.addOption(opt));

  return cmd;
}
