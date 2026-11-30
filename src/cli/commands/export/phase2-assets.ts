import { AssetPublisher } from '../../../assets/asset-publisher.js';
import { isCfnTemplateAssetPath } from '../../../assets/asset-manifest-loader.js';
import {
  flattenAssetPlaceholders,
  loadPublishableAssetManifest,
} from '../../../assets/asset-redirect.js';
import { WorkGraph } from '../../../deployment/work-graph.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import type { AssetManifest } from '../../../types/assets.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displayAwsMessage } from '../../../utils/display-safe.js';
import { getLogger } from '../../../utils/logger.js';
import { quotedOrNotShown, quotedRegion } from './render.js';

/**
 * Make every asset the stack's template references exist where the template
 * points, before the export changes anything (go-to-k/cdkd#7435).
 *
 * The synthesized template names the asset manifest's destinations — the CDK
 * bootstrap bucket and repository — while `cdkd deploy` may have published
 * the assets to cdkd-owned asset storage instead. Phase 2 CREATEs resources
 * from that template, and a custom resource such as `BucketDeployment` reads
 * its asset at create time, so phase 2 failed after the IAM policies were
 * already removed. This publishes the stack's file and image assets to the
 * manifest's destinations verbatim, as `cdk deploy` does; an object already
 * there is skipped by its HeadObject.
 *
 * Called only when the export has phase-2 work: a phase-1-only export
 * CREATEs nothing, so nothing reads an asset (the imported resources keep the
 * code they run, and the next `cdk deploy` publishes before it changes them).
 * Zero calls for a stack with no publishable asset. A `LegacyStackSynthesizer`
 * stack is skipped: its template's asset parameters are bound to the bucket
 * cdkd published to. A `--template` export has no assembly, so no manifest.
 *
 * A failed publish THROWS naming every asset, before anything is changed.
 * Returns the number of assets in the manifest it published (0 when skipped).
 */
export async function publishAssetsForExport(
  stack: StackInfo | undefined,
  opts: {
    region: string;
    profile?: string | undefined;
    accountId?: () => Promise<string>;
    publisher?: Pick<AssetPublisher, 'addAssetsToGraph' | 'executeNode'>;
  }
): Promise<number> {
  if (!stack || stack.legacyAssets || !stack.assetManifestPath) return 0;
  const manifest = loadPublishableAssetManifest(stack.assetManifestPath);
  if (!manifest) return 0;
  const logger = getLogger();
  const accountId = await (opts.accountId ?? callerAccountId)(opts.region);
  const assets = describeManifestAssets(manifest, accountId, opts.region);
  logger.info(
    `Publishing ${assets.length} asset(s) of ${quotedOrNotShown(stack.stackName)} to the ` +
      `locations its template references, which phase 2 reads...`
  );
  const publisher = opts.publisher ?? new AssetPublisher();
  try {
    const graph = new WorkGraph();
    publisher.addAssetsToGraph(graph, stack.assetManifestPath, {
      accountId,
      region: opts.region,
      ...(opts.profile && { profile: opts.profile }),
      // A graph-node id prefix, never printed.
      nodePrefix: stack.stackName + ':',
      ...(stack.assetOutdir !== undefined && { assetOutdir: stack.assetOutdir }),
    });
    await graph.execute({ 'asset-build': 4, 'asset-publish': 8, stack: 0 }, (node) =>
      publisher.executeNode(node)
    );
  } catch (err) {
    throw new Error(
      `Refusing to export ${quotedOrNotShown(stack.stackName)}: phase 2 creates resources from ` +
        `the synthesized template, which reads the stack's assets at the locations below, and ` +
        `publishing them there failed: ${displayAwsMessage(describeAwsFailure(err).detail)}\n` +
        assets.map((a) => `  - ${a}\n`).join('') +
        `Nothing was changed: no CloudFormation stack was created and no AWS resource was ` +
        `deleted. These are the CDK bootstrap locations 'cdk deploy' publishes to: bootstrap ` +
        `${quotedRegion(opts.region)} for the CDK ('cdk bootstrap') or fix the cause, then re-run.`,
      { cause: err instanceof Error ? err : undefined }
    );
  }
  logger.info(`  ✓ ${assets.length} asset(s) in place`);
  return assets.length;
}

/** One line per publishable asset: its name and every destination the template references. */
export function describeManifestAssets(
  manifest: AssetManifest,
  accountId: string,
  region: string
): string[] {
  const lines: string[] = [];
  for (const [hash, asset] of Object.entries(manifest.files ?? {})) {
    if (isCfnTemplateAssetPath(asset.source.path)) continue;
    const where = Object.values(asset.destinations).map(
      (d) =>
        's3://' +
        flattenAssetPlaceholders(d.bucketName, accountId, d.region ?? region) +
        '/' +
        flattenAssetPlaceholders(d.objectKey, accountId, d.region ?? region)
    );
    lines.push(
      `${quotedOrNotShown(asset.displayName || hash)} → ${where.map(quotedOrNotShown).join(', ')}`
    );
  }
  for (const [hash, asset] of Object.entries(manifest.dockerImages ?? {})) {
    const where = Object.values(asset.destinations).map(
      (d) =>
        flattenAssetPlaceholders(d.repositoryName, accountId, d.region ?? region) + ':' + d.imageTag
    );
    lines.push(
      `${quotedOrNotShown(asset.displayName || hash)} → ${where.map(quotedOrNotShown).join(', ')}`
    );
  }
  return lines;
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
