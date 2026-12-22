/**
 * Every cdkd-asset-storage object and image a deploy's stack uses, uploaded or found there: a
 * `cdkd gc` or `cdkd bootstrap --destroy` that ran meanwhile can delete either before the deploy
 * reads it.
 */
import type { AssetManifest } from '../types/assets.js';
import { publishableFileAssetEntries } from './asset-manifest-loader.js';
import {
  flattenAssetPlaceholders,
  redirectDockerAsset,
  redirectFileAsset,
  type AssetRedirectMap,
} from './asset-redirect.js';

export type UsedAsset =
  | { kind: 'file'; bucket: string; key: string; region: string }
  | { kind: 'image'; repositoryName: string; imageTag: string; region: string };

export class UsedAssetLedger {
  /** Local clock, taken before the first asset was looked up or uploaded. */
  readonly startedAt: number;
  /** Set when `--skip-assets` left every asset unpublished. */
  publishSkipped = false;
  private readonly byKey = new Map<string, UsedAsset>();
  private readonly storage: { assetBucket: string; containerRepo: string };

  constructor(storage: { assetBucket: string; containerRepo: string }, now: number = Date.now()) {
    this.storage = storage;
    this.startedAt = now;
  }

  noteFile(bucket: string, key: string, region: string): void {
    if (bucket !== this.storage.assetBucket) return;
    this.byKey.set(JSON.stringify(['s3', region, bucket, key]), {
      kind: 'file',
      bucket,
      key,
      region,
    });
  }

  noteImage(repositoryName: string, imageTag: string, region: string): void {
    if (repositoryName !== this.storage.containerRepo) return;
    this.byKey.set(JSON.stringify(['ecr', region, repositoryName, imageTag]), {
      kind: 'image',
      repositoryName,
      imageTag,
      region,
    });
  }

  get assets(): UsedAsset[] {
    return [...this.byKey.values()];
  }

  get regions(): string[] {
    return [...new Set(this.assets.map((a) => a.region))];
  }
}

const ledgers = new WeakMap<object, UsedAssetLedger>();

export function usedAssetLedgerFor(
  stack: object,
  storage: { assetBucket: string; containerRepo: string }
): UsedAssetLedger {
  let ledger = ledgers.get(stack);
  if (ledger === undefined) {
    ledger = new UsedAssetLedger(storage);
    ledgers.set(stack, ledger);
  }
  return ledger;
}

export function usedAssetLedgerOf(stack: object): UsedAssetLedger | undefined {
  return ledgers.get(stack);
}

/** Every destination the manifest names; only those in the ledger's storage are kept. */
export function noteManifestAssets(
  ledger: UsedAssetLedger,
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
