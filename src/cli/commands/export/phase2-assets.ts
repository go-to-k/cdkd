import { AssetPublisher } from '../../../assets/asset-publisher.js';
import { publishableFileAssetEntries } from '../../../assets/asset-manifest-loader.js';
import {
  flattenAssetPlaceholders,
  loadPublishableAssetManifest,
} from '../../../assets/asset-redirect.js';
import { WorkGraph } from '../../../deployment/work-graph.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import type { AssetManifest } from '../../../types/assets.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displayAwsMessage, safeMsg } from '../../../utils/display-safe.js';
import { s3ClientDefaults } from '../../../utils/s3-client-defaults.js';
import { getLogger } from '../../../utils/logger.js';
import { quotedOrNotShown, quotedRegion } from './render.js';

/**
 * Publishes to the manifest's destinations because `cdkd deploy` may use cdkd-owned storage;
 * phase-2 custom resources read them at create.
 */
export async function publishAssetsForExport(
  stack: StackInfo | undefined,
  opts: {
    region: string;
    profile?: string | undefined;
    accountId?: () => Promise<string>;
    publisher?: Pick<AssetPublisher, 'addAssetsToGraph' | 'executeNode'>;
    assertBucketOwner?: (bucket: string, accountId: string, region: string) => Promise<void>;
  }
): Promise<number> {
  if (!stack || stack.legacyAssets || !stack.assetManifestPath) return 0;
  const manifest = loadPublishableAssetManifest(stack.assetManifestPath);
  if (!manifest) return 0;
  const logger = getLogger();
  let assets = describeManifestAssets(manifest, stack.assetManifestPath, undefined, opts.region);
  const publisher = opts.publisher ?? new AssetPublisher();
  try {
    const accountId = await (opts.accountId ?? callerAccountId)(opts.region);
    assets = describeManifestAssets(manifest, stack.assetManifestPath, accountId, opts.region);
    logger.info(
      safeMsg`Publishing ${assets.length} asset(s) of ${quotedOrNotShown(stack.stackName)} to the ` +
        'locations its template references, which phase 2 reads...'
    );
    for (const [bucket, region] of fileDestinationBuckets(
      manifest,
      stack.assetManifestPath,
      accountId,
      opts.region
    )) {
      await (opts.assertBucketOwner ?? assertBucketOwnedBy)(bucket, accountId, region);
    }
    const graph = new WorkGraph();
    publisher.addAssetsToGraph(graph, stack.assetManifestPath, {
      accountId,
      region: opts.region,
      ...(opts.profile && { profile: opts.profile }),
      nodePrefix: stack.stackName + ':',
      ...(stack.assetOutdir !== undefined && { assetOutdir: stack.assetOutdir }),
    });
    await graph.execute({ 'asset-build': 4, 'asset-publish': 8, stack: 0 }, (node) =>
      publisher.executeNode(node)
    );
  } catch (err) {
    const failure = describeAwsFailure(err);
    if (failure.redacted) logger.debug(safeMsg`Asset publish failed: ${failure.detail}`);
    throw new Error(
      `Refusing to export ${quotedOrNotShown(stack.stackName)}: phase 2 creates resources from ` +
        `the synthesized template, which reads the stack's assets at the locations below, and ` +
        `publishing them there failed: ${displayAwsMessage(failure.summary)}\n` +
        assets.map((a) => `  - ${a}\n`).join('') +
        `No CloudFormation stack was created and no AWS resource was deleted (an asset ` +
        `already uploaded stays where 'cdk deploy' would put it). These are the CDK bootstrap ` +
        `locations 'cdk deploy' publishes to: bootstrap ` +
        `${quotedRegion(opts.region)} for the CDK ('cdk bootstrap') or fix the cause, then re-run.`,
      { cause: err instanceof Error ? err : undefined }
    );
  }
  logger.info(safeMsg`  ✓ ${assets.length} asset(s) in place`);
  return assets.length;
}

export function describeManifestAssets(
  manifest: AssetManifest,
  manifestPath: string,
  accountId: string | undefined,
  region: string
): string[] {
  const flat = (v: string): string =>
    accountId === undefined ? v : flattenAssetPlaceholders(v, accountId, region);
  const lines: string[] = [];
  for (const [hash, asset] of publishableFileAssetEntries(manifest, manifestPath)) {
    const where = Object.values(asset.destinations).map(
      (d) => 's3://' + flat(d.bucketName) + '/' + flat(d.objectKey)
    );
    lines.push(
      `${quotedOrNotShown(asset.displayName || hash)} → ${where.map(quotedOrNotShown).join(', ')}`
    );
  }
  for (const [hash, asset] of Object.entries(manifest.dockerImages ?? {})) {
    const where = Object.values(asset.destinations).map(
      (d) => flat(d.repositoryName) + ':' + d.imageTag
    );
    lines.push(
      `${quotedOrNotShown(asset.displayName || hash)} → ${where.map(quotedOrNotShown).join(', ')}`
    );
  }
  return lines;
}

export function fileDestinationBuckets(
  manifest: AssetManifest,
  manifestPath: string,
  accountId: string,
  region: string
): Map<string, string> {
  const out = new Map<string, string>();
  for (const [, asset] of publishableFileAssetEntries(manifest, manifestPath)) {
    for (const d of Object.values(asset.destinations)) {
      // Placeholders in the bucket name take the STACK region; the destination region is only
      // where the bucket is queried.
      const r = d.region ? flattenAssetPlaceholders(d.region, accountId, region) : region;
      out.set(flattenAssetPlaceholders(d.bucketName, accountId, region), r);
    }
  }
  return out;
}

async function assertBucketOwnedBy(
  bucket: string,
  accountId: string,
  region: string
): Promise<void> {
  const { S3Client, HeadBucketCommand } = await import('@aws-sdk/client-s3');
  const s3 = new S3Client({ ...ambientClientDefaults(), ...s3ClientDefaults(), region });
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket, ExpectedBucketOwner: accountId }));
  } catch (err) {
    throw new Error(
      `bucket ${quotedOrNotShown(bucket)} is missing or not owned by this account ` +
        `(${describeAwsFailure(err).summary})`,
      { cause: err instanceof Error ? err : undefined }
    );
  } finally {
    s3.destroy();
  }
}

async function callerAccountId(region: string): Promise<string> {
  const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
  const sts = new STSClient({ ...ambientClientDefaults(), region });
  try {
    const out = await sts.send(new GetCallerIdentityCommand({}));
    if (!out.Account) throw new Error('STS GetCallerIdentity returned no account id');
    return out.Account;
  } finally {
    sts.destroy();
  }
}
