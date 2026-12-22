import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DescribeImagesCommand, ECRClient } from '@aws-sdk/client-ecr';
import type { DeployEngine } from '../../deploy-engine.js';
import type { ReusedAsset, ReusedAssetLedger } from '../../../assets/reused-assets.js';
import {
  isFreshRunning,
  readGcMarker,
  type GcMarker,
  type GcMarkerBackend,
} from '../../../state/gc-marker.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { s3ClientDefaults } from '../../../utils/s3-client-defaults.js';

/** Absorbs clock skew between this host and S3: a false positive costs only the re-check HEADs. */
export const GC_WINDOW_SLACK_MS = 5 * 60 * 1000;
const POLL_MS = 5_000;
const MAX_WAIT_MS = 30 * 60 * 1000;

type MarkerRead = GcMarker | null | 'unreadable';

export interface GcMarkerReads {
  ledger: ReusedAssetLedger;
  markers: Map<string, MarkerRead>;
}

export interface ReusedAssetCheckDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  exists: (asset: ReusedAsset) => Promise<boolean>;
  readMarker: (region: string) => Promise<GcMarker | null>;
}

type CheckEngine = Pick<DeployEngine, 'options' | 'logger'> & { stateBackend: GcMarkerBackend };

function readOrUnreadable(
  engine: CheckEngine,
  read: (region: string) => Promise<GcMarker | null>,
  region: string
): Promise<MarkerRead> {
  return read(region).catch((error: unknown) => {
    engine.logger.debug(
      safeMsg`gc marker for ${region} is unreadable (${describeAwsFailure(error).summary}); re-checking the reused assets`
    );
    return 'unreadable' as const;
  });
}

/**
 * One HEAD per asset region, and only when the run reused an asset: joined to the post-lock reads
 * so it adds no serial wait. A nested child's assets are its parent's, checked there.
 */
export function readGcMarkersForReuse(
  engine: CheckEngine,
  deps: Partial<ReusedAssetCheckDeps> = {}
): Promise<GcMarkerReads | undefined> {
  const ledger = engine.options.reusedAssets;
  if (ledger === undefined || engine.options.parentStackInfo || engine.options.dryRun) {
    return Promise.resolve(undefined);
  }
  if (ledger.assets.length === 0) return Promise.resolve(undefined);
  const read = deps.readMarker ?? ((region) => readGcMarker(engine.stateBackend, region));
  return Promise.all(
    ledger.regions.map(
      async (region) => [region, await readOrUnreadable(engine, read, region)] as const
    )
  ).then((entries) => ({ ledger, markers: new Map(entries) }));
}

/**
 * A fresh `running` marker is a deletion in progress: wait for it. A window that may have closed
 * after this run looked its assets up (`done` or a dead run's `running`, unreadable included)
 * re-checks them; one gone refuses before anything is provisioned.
 */
export async function settleReusedAssets(
  engine: CheckEngine,
  reads: GcMarkerReads | undefined,
  deps: Partial<ReusedAssetCheckDeps> = {}
): Promise<void> {
  if (reads === undefined) return;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const read = deps.readMarker ?? ((region) => readGcMarker(engine.stateBackend, region));
  const exists = deps.exists ?? assetExists;
  const { ledger } = reads;
  const recheck = new Set<string>();
  for (const [region, first] of reads.markers) {
    let marker = first;
    const waitStart = now();
    let announced = false;
    while (marker !== 'unreadable' && isFreshRunning(marker, now())) {
      if (now() - waitStart >= MAX_WAIT_MS) {
        throw new CdkdError(
          `A 'cdkd gc' or 'cdkd bootstrap --destroy' has been deleting from the asset storage ` +
            `in ${region} for ${MAX_WAIT_MS / 60000} minutes, and this deploy reuses assets ` +
            `there it did not upload. Nothing was provisioned. Re-run the deploy once that ` +
            `run finished.`,
          'ASSET_STORAGE_GC_RUNNING'
        );
      }
      if (!announced) {
        engine.logger.info(
          safeMsg`Waiting for a running cdkd gc in ${region} to finish: this deploy reuses assets it did not upload.`
        );
        announced = true;
      }
      await sleep(POLL_MS);
      marker = await readOrUnreadable(engine, read, region);
    }
    if (
      marker === 'unreadable' ||
      (marker !== null && marker.lastModifiedMs > ledger.startedAt - GC_WINDOW_SLACK_MS)
    ) {
      recheck.add(region);
    }
  }
  if (recheck.size === 0) return;
  const assets = ledger.assets.filter((a) => recheck.has(a.region));
  const gone = (
    await Promise.all(assets.map(async (a) => ((await exists(a)) ? undefined : a)))
  ).filter((a): a is ReusedAsset => a !== undefined);
  if (gone.length === 0) return;
  const remedy = ledger.publishSkipped
    ? 'Re-run the deploy without --skip-assets: it uploads them again.'
    : 'Re-run the deploy: it uploads them again.';
  throw new CdkdError(
    `${gone.length} asset(s) this deploy found already in cdkd asset storage, and so did not ` +
      `upload, were deleted by a 'cdkd gc' or 'cdkd bootstrap --destroy' that ran meanwhile. ` +
      `Nothing was provisioned. ${remedy}\n` +
      gone.map((a) => `  - ${describeReusedAsset(a)}`).join('\n'),
    'ASSET_DELETED_BY_GC'
  );
}

function describeReusedAsset(asset: ReusedAsset): string {
  return asset.kind === 'file'
    ? displaySafe(`s3://${asset.bucket}/${asset.key}`)
    : displaySafe(`${asset.repositoryName}:${asset.imageTag} (${asset.region})`);
}

async function assetExists(asset: ReusedAsset): Promise<boolean> {
  if (asset.kind === 'file') {
    const client = new S3Client({
      ...ambientClientDefaults(),
      ...s3ClientDefaults(),
      region: asset.region,
    });
    try {
      await client.send(new HeadObjectCommand({ Bucket: asset.bucket, Key: asset.key }));
      return true;
    } catch (error) {
      const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404) return false;
      throw error;
    } finally {
      client.destroy();
    }
  }
  const client = new ECRClient({ ...ambientClientDefaults(), region: asset.region });
  try {
    const response = await client.send(
      new DescribeImagesCommand({
        repositoryName: asset.repositoryName,
        imageIds: [{ imageTag: asset.imageTag }],
      })
    );
    return (response.imageDetails?.length ?? 0) > 0;
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === 'ImageNotFoundException' || name === 'RepositoryNotFoundException') return false;
    throw error;
  } finally {
    client.destroy();
  }
}
