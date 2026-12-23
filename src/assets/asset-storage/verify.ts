import { S3Client, HeadBucketCommand } from '@aws-sdk/client-s3';
import { ECRClient, DescribeRepositoriesCommand } from '@aws-sdk/client-ecr';
import { awsClientDefaults } from '../../utils/aws-client-defaults.js';
import { CdkdError, normalizeAwsError } from '../../utils/error-handler.js';
import { pasteableCommand } from '../../utils/pasteable-command.js';
import { s3ClientDefaults } from '../../utils/s3-client-defaults.js';
import { isCrossRegionRedirect, assertAssetBucketRegion } from './bucket-region.js';
import { type BootstrapMarker, quotedIfPlain, isPlainName } from './marker.js';

export async function verifyAssetStorageExists(
  marker: BootstrapMarker,
  accountId: string,
  region: string,
  opts: { profile?: string } = {}
): Promise<void> {
  // The command must stay the final line of each refusal message.
  const rebootstrap = pasteableCommand('cdkd bootstrap', [
    { flag: '--region', value: region, hole: 'region' },
  ]);
  const rebootstrapHint =
    `cdkd never silently falls back to CDK bootstrap asset storage once a region is opted in.` +
    `\nRecreate it with: ${rebootstrap.command}`;

  // `--profile` must reach these probes, or another account's 403 misreports a foreign bucket.
  const clientOpts = { region, ...(opts.profile && { profile: opts.profile }) };
  // Call awsClientDefaults() once per client: a shared requestHandler lets destroying one client
  // kill the other's sockets.
  const s3Client = new S3Client({
    ...awsClientDefaults({ profile: opts.profile }),
    ...s3ClientDefaults(),
    ...clientOpts,
  });
  const ecrClient = new ECRClient({
    ...awsClientDefaults({ profile: opts.profile }),
    ...clientOpts,
  });
  // Beside the bucket check, not after it; the bucket's refusal still wins.
  const abort = new AbortController();
  const repository = ecrClient.send(
    new DescribeRepositoriesCommand({ repositoryNames: [marker.containerRepo] }),
    { abortSignal: abort.signal }
  );
  repository.catch(() => undefined);
  try {
    try {
      await s3Client.send(
        new HeadBucketCommand({ Bucket: marker.assetBucket, ExpectedBucketOwner: accountId })
      );
    } catch (error) {
      const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (err.name === 'NotFound' || err.name === 'NoSuchBucket') {
        throw new CdkdError(
          `cdkd asset storage is bootstrapped for region '${region}' but the asset bucket ` +
            `${quotedIfPlain(marker.assetBucket, 'named by its marker')} is missing. ${rebootstrapHint}`,
          'ASSET_STORAGE_MISSING'
        );
      }
      if (err.$metadata?.httpStatusCode === 403) {
        throw new CdkdError(
          `${isPlainName(marker.assetBucket) ? `Asset bucket '${marker.assetBucket}'` : 'The asset bucket named by the marker'} exists but is not owned by account ` +
            `${accountId} (or access is denied). Refusing to use it. ${rebootstrapHint}`,
          'ASSET_STORAGE_FOREIGN_BUCKET',
          error as Error
        );
      }
      if (isCrossRegionRedirect(error)) {
        await assertAssetBucketRegion(
          s3Client,
          marker.assetBucket,
          region,
          accountId,
          error as Error
        );
        throw normalizeAwsError(error, { bucket: marker.assetBucket, operation: 'HeadBucket' });
      }
      throw error;
    }

    try {
      await repository;
    } catch (error) {
      const err = error as { name?: string };
      if (err.name === 'RepositoryNotFoundException') {
        throw new CdkdError(
          `cdkd asset storage is bootstrapped for region '${region}' but the container-asset ` +
            `ECR repository ${quotedIfPlain(marker.containerRepo, 'named by its marker')} is missing. ${rebootstrapHint}`,
          'ASSET_STORAGE_MISSING'
        );
      }
      throw error;
    }
  } finally {
    // A destroyed client reconnects and retries; only the signal ends an unanswered request.
    abort.abort();
    s3Client.destroy();
    ecrClient.destroy();
  }
}
