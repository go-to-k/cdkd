/**
 * The cdkd-asset-storage objects and images a deploy found already there and did not upload: a
 * `cdkd gc` that ran in between can delete one before the deploy reads it.
 */
import type { AssetManifest } from '../types/assets.js';
import { publishableFileAssetEntries } from './asset-manifest-loader.js';
import {
  flattenAssetPlaceholders,
  redirectDockerAsset,
  redirectFileAsset,
  type AssetRedirectMap,
} from './asset-redirect.js';

export type ReusedAsset =
  | { kind: 'file'; bucket: string; key: string; region: string }
  | { kind: 'image'; repositoryName: string; imageTag: string; region: string };

export class ReusedAssetLedger {
  /** Local clock, taken before the first asset was looked up. */
  readonly startedAt: number;
  /** Set when `--skip-assets` left every asset unpublished. */
  publishSkipped = false;
  private readonly byKey = new Map<string, ReusedAsset>();
  private readonly storage: { assetBucket: string; containerRepo: string };

  constructor(storage: { assetBucket: string; containerRepo: string }, now: number = Date.now()) {
    this.storage = storage;
    this.startedAt = now;
  }

  noteFile(bucket: string, key: string, region: string): void {
    if (bucket !== this.storage.assetBucket) return;
    this.byKey.set(`s3:${region}:${bucket}/${key}`, { kind: 'file', bucket, key, region });
  }

  noteImage(repositoryName: string, imageTag: string, region: string): void {
    if (repositoryName !== this.storage.containerRepo) return;
    this.byKey.set(`ecr:${region}:${repositoryName}:${imageTag}`, {
      kind: 'image',
      repositoryName,
      imageTag,
      region,
    });
  }

  get assets(): ReusedAsset[] {
    return [...this.byKey.values()];
  }

  get regions(): string[] {
    return [...new Set(this.assets.map((a) => a.region))];
  }
}

const ledgers = new WeakMap<object, ReusedAssetLedger>();

export function reusedAssetLedgerFor(
  stack: object,
  storage: { assetBucket: string; containerRepo: string }
): ReusedAssetLedger {
  let ledger = ledgers.get(stack);
  if (ledger === undefined) {
    ledger = new ReusedAssetLedger(storage);
    ledgers.set(stack, ledger);
  }
  return ledger;
}

export function reusedAssetLedgerOf(stack: object): ReusedAssetLedger | undefined {
  return ledgers.get(stack);
}

/** `--skip-assets`: every destination the manifest names counts as reused. */
export function noteUnpublishedManifest(
  ledger: ReusedAssetLedger,
  manifest: AssetManifest,
  options: {
    accountId: string;
    region: string;
    redirect?: AssetRedirectMap | undefined;
    manifestPath?: string | undefined;
  }
): void {
  const { accountId, region, redirect } = options;
  // The publishers fill placeholders with the deploy region, the destination's own region aside.
  const flat = (value: string, within: string): string =>
    flattenAssetPlaceholders(value, accountId, within);
  ledger.publishSkipped = true;
  for (const [, raw] of publishableFileAssetEntries(manifest, options.manifestPath)) {
    const asset = redirect ? redirectFileAsset(raw, redirect) : raw;
    for (const dest of Object.values(asset.destinations)) {
      const destRegion = dest.region ? flat(dest.region, region) : region;
      ledger.noteFile(flat(dest.bucketName, region), flat(dest.objectKey, region), destRegion);
    }
  }
  for (const raw of Object.values(manifest.dockerImages ?? {})) {
    const asset = redirect ? redirectDockerAsset(raw, redirect) : raw;
    for (const dest of Object.values(asset.destinations)) {
      const destRegion = dest.region ? flat(dest.region, region) : region;
      ledger.noteImage(flat(dest.repositoryName, region), flat(dest.imageTag, region), destRegion);
    }
  }
}
