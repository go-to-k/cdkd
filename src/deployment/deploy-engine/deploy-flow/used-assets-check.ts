import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DescribeImagesCommand, ECRClient } from '@aws-sdk/client-ecr';
import { InterruptedError, type DeployEngine } from '../../deploy-engine.js';
import type { UsedAsset, UsedAssetLedger } from '../../../assets/used-assets.js';
import {
  GC_MARKER_ROOT,
  gcMarkerKey,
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

/** Absorbs the `Date` header's one-second resolution and S3's own skew; costs only re-checks. */
export const GC_WINDOW_SLACK_MS = 5 * 60 * 1000;
const POLL_MS = 5_000;
const POLL_SLICE_MS = 1_000;
const MAX_WAIT_MS = 30 * 60 * 1000;
/** Reads of a marker no window is known for, before refusing. */
const UNKNOWN_READ_ATTEMPTS = 3;

type MarkerRead = GcMarker | null | { unreadable: unknown };

export interface GcMarkerReads {
  ledger: UsedAssetLedger;
  markers: Map<string, MarkerRead>;
}

export interface UsedAssetCheckDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  exists: (asset: UsedAsset, abortSignal: AbortSignal) => Promise<boolean>;
  readMarker: (region: string, abortSignal?: AbortSignal) => Promise<GcMarker | null>;
}

type CheckEngine = Pick<DeployEngine, 'options' | 'logger' | 'interrupted' | 'interruptCause'> & {
  stateBackend: GcMarkerBackend;
};

const isUnreadable = (read: MarkerRead): read is { unreadable: unknown } =>
  read !== null && 'unreadable' in read;

function readOrUnreadable(
  read: UsedAssetCheckDeps['readMarker'],
  region: string,
  abortSignal?: AbortSignal
): Promise<MarkerRead> {
  return read(region, abortSignal).catch((error: unknown) => ({ unreadable: error }));
}

/** Per process, so a multi-stack deploy warns once per region. */
const deniedWarned = new Set<string>();

export function resetGcMarkerWarningsForTest(): void {
  deniedWarned.clear();
}

function isAccessDenied(error: unknown): boolean {
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e.name === 'AccessDenied' || e.$metadata?.httpStatusCode === 403;
}

/**
 * One HEAD per asset region, and only when the run uses cdkd asset storage: joined to the
 * post-lock reads so it adds no serial wait. A nested child's assets are its parent's.
 */
export function readGcMarkersForUsedAssets(
  engine: CheckEngine,
  deps: Partial<UsedAssetCheckDeps> = {}
): Promise<GcMarkerReads | undefined> {
  const ledger = engine.options.usedAssets;
  if (ledger === undefined || engine.options.parentStackInfo || engine.options.dryRun) {
    return Promise.resolve(undefined);
  }
  if (ledger.assets.length === 0) return Promise.resolve(undefined);
  const read: UsedAssetCheckDeps['readMarker'] =
    deps.readMarker ??
    ((region, abortSignal) =>
      readGcMarker(engine.stateBackend, region, abortSignal ? { abortSignal } : {}));
  const watch = watchInterrupt(engine);
  return Promise.all(
    ledger.regions.map(
      async (region) => [region, await readOrUnreadable(read, region, watch.signal)] as const
    )
  )
    .then((entries) => ({ ledger, markers: new Map(entries) }))
    .finally(watch.stop);
}

/** Aborts with the deploy's Ctrl-C, so a stalled S3 call does not hold the stack lock. */
function watchInterrupt(engine: CheckEngine): { signal: AbortSignal; stop: () => void } {
  const controller = new AbortController();
  const timer = setInterval(() => {
    if (engine.interrupted) controller.abort();
  }, POLL_SLICE_MS / 4);
  timer.unref();
  return { signal: controller.signal, stop: () => clearInterval(timer) };
}

function unreadableRefusal(region: string, error: unknown): CdkdError {
  return new CdkdError(
    `Could not read the gc marker ${gcMarkerKey(region)} in the state bucket ` +
      `(${describeAwsFailure(error).summary}). This deploy uses cdkd asset storage in ${region}, ` +
      `and without the marker it cannot tell whether a gc or asset storage teardown deleted an ` +
      `asset meanwhile. Nothing was provisioned. Re-run the deploy once S3 answers.`,
    'ASSET_STORAGE_GC_MARKER_UNREADABLE'
  );
}

function accessDeniedWarning(region: string): string {
  return safeMsg`Access denied reading the gc marker ${gcMarkerKey(region)} in the state bucket: this deploy is not protected against a gc or asset storage teardown deleting its assets in ${region} meanwhile. Allow s3:GetObject on the state bucket's ${GC_MARKER_ROOT}/* keys, and s3:ListBucket on the bucket (without it a missing marker also reads as access denied), to restore the check.`;
}

/**
 * A `running` marker renewed recently is a deletion in progress: wait for it, an unreadable read
 * included. A window that may have closed after this run started (`done`, or a dead run's
 * `running`) re-checks every asset; one gone refuses before anything is provisioned.
 */
export async function settleUsedAssets(
  engine: CheckEngine,
  reads: GcMarkerReads,
  deps: Partial<UsedAssetCheckDeps> = {}
): Promise<void> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const read: UsedAssetCheckDeps['readMarker'] =
    deps.readMarker ??
    ((region, abortSignal) =>
      readGcMarker(engine.stateBackend, region, abortSignal ? { abortSignal } : {}));
  const { ledger } = reads;
  // Ctrl-C aborts an S3 call in flight too, so the wait ends within a poll slice.
  const interrupt = watchInterrupt(engine);
  const throwIfInterrupted = (): void => {
    if (engine.interrupted) throw new InterruptedError(engine.interruptCause ?? 'user');
  };
  const interruptible = async (): Promise<void> => {
    for (let waited = 0; waited < POLL_MS; waited += POLL_SLICE_MS) {
      throwIfInterrupted();
      await sleep(POLL_SLICE_MS);
    }
    throwIfInterrupted();
  };
  try {
    const gone = await settleRegions().catch((error: unknown) => {
      // An aborted call surfaces as its own error; the interrupt is what ended it.
      throwIfInterrupted();
      throw error;
    });
    if (gone.length === 0) return;
    const remedy = ledger.publishSkipped
      ? 'Re-run the deploy without --skip-assets: it uploads them again.'
      : 'Re-run the deploy: it uploads them again.';
    throw new CdkdError(
      `${gone.length} asset(s) this deploy uses in cdkd asset storage were deleted by a gc or ` +
        `asset storage teardown that ran meanwhile. Nothing was provisioned. ${remedy}\n` +
        gone.map((a) => `  - ${describeUsedAsset(a)}`).join('\n'),
      'ASSET_DELETED_BY_GC'
    );
  } finally {
    interrupt.stop();
  }

  async function settleRegions(): Promise<UsedAsset[]> {
    const recheck = new Set<string>();
    for (const [region, first] of reads.markers) {
      let marker = first;
      const waitStart = now();
      let windowSeen = false;
      let unknownReads = 0;
      let announced = false;
      for (;;) {
        throwIfInterrupted();
        if (isUnreadable(marker)) {
          // Maintainer's choice: a policy without the grant keeps deploying, unprotected, warned.
          if (isAccessDenied(marker.unreadable)) {
            const key = gcMarkerKey(region);
            if (!deniedWarned.has(key)) {
              deniedWarned.add(key);
              engine.logger.warn(accessDeniedWarning(region));
            }
            break;
          }
          unknownReads++;
          if (!windowSeen && unknownReads >= UNKNOWN_READ_ATTEMPTS) {
            throw unreadableRefusal(region, marker.unreadable);
          }
        } else if (isFreshRunning(marker)) {
          windowSeen = true;
          unknownReads = 0;
          if (!announced) {
            engine.logger.info(
              safeMsg`Waiting for a gc deleting from the asset storage in ${region} to finish: this deploy uses assets there.`
            );
            announced = true;
          }
        } else {
          break;
        }
        if (now() - waitStart >= MAX_WAIT_MS) {
          if (isUnreadable(marker)) throw unreadableRefusal(region, marker.unreadable);
          throw new CdkdError(
            `A gc or asset storage teardown has been deleting from the asset storage in ${region} ` +
              `for ${MAX_WAIT_MS / 60000} minutes, and this deploy uses assets there. Nothing was ` +
              `provisioned. Re-run the deploy once that run finished.`,
            'ASSET_STORAGE_GC_RUNNING'
          );
        }
        await interruptible();
        marker = await readOrUnreadable(read, region, interrupt.signal);
      }
      // The run's start on S3's clock, through the offset this same read measured.
      if (
        !isUnreadable(marker) &&
        marker !== null &&
        marker.lastModifiedMs > ledger.startedAt + marker.clockOffsetMs - GC_WINDOW_SLACK_MS
      ) {
        recheck.add(region);
      }
    }
    if (recheck.size === 0) return [];
    const assets = ledger.assets.filter((a) => recheck.has(a.region));
    const exists = deps.exists;
    const gone =
      exists === undefined
        ? await goneAssets(assets, interrupt.signal)
        : (
            await Promise.all(
              assets.map(async (a) => ((await exists(a, interrupt.signal)) ? undefined : a))
            )
          ).filter((a): a is UsedAsset => a !== undefined);
    throwIfInterrupted();
    return gone;
  }
}

function describeUsedAsset(asset: UsedAsset): string {
  return asset.kind === 'file'
    ? displaySafe(`s3://${asset.bucket}/${asset.key}`)
    : displaySafe(`${asset.repositoryName}:${asset.imageTag} (${asset.region})`);
}

/**
 * One S3 and one ECR client per region. An image is looked up by the TAG the deploy uses: gc deletes
 * by digest, every tag with it.
 */
async function goneAssets(assets: UsedAsset[], abortSignal: AbortSignal): Promise<UsedAsset[]> {
  const s3 = new Map<string, S3Client>();
  const ecr = new Map<string, ECRClient>();
  const s3For = (region: string): S3Client => {
    let client = s3.get(region);
    if (client === undefined) {
      client = new S3Client({ ...ambientClientDefaults(), ...s3ClientDefaults(), region });
      s3.set(region, client);
    }
    return client;
  };
  const ecrFor = (region: string): ECRClient => {
    let client = ecr.get(region);
    if (client === undefined) {
      client = new ECRClient({ ...ambientClientDefaults(), region });
      ecr.set(region, client);
    }
    return client;
  };
  const exists = async (asset: UsedAsset): Promise<boolean> => {
    if (asset.kind === 'file') {
      try {
        await s3For(asset.region).send(
          new HeadObjectCommand({ Bucket: asset.bucket, Key: asset.key }),
          { abortSignal }
        );
        return true;
      } catch (error) {
        const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
        if (err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404) return false;
        throw error;
      }
    }
    try {
      const response = await ecrFor(asset.region).send(
        new DescribeImagesCommand({
          repositoryName: asset.repositoryName,
          imageIds: [{ imageTag: asset.imageTag }],
        }),
        { abortSignal }
      );
      return (response.imageDetails?.length ?? 0) > 0;
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === 'ImageNotFoundException' || name === 'RepositoryNotFoundException') return false;
      throw error;
    }
  };
  try {
    const results = await Promise.all(assets.map(async (a) => ((await exists(a)) ? undefined : a)));
    return results.filter((a): a is UsedAsset => a !== undefined);
  } finally {
    for (const client of [...s3.values(), ...ecr.values()]) client.destroy();
  }
}
