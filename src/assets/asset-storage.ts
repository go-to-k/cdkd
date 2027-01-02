import { S3Client } from '@aws-sdk/client-s3';
import { ECRClient } from '@aws-sdk/client-ecr';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { getLogger } from '../utils/logger.js';
import { awsClientDefaults } from '../utils/aws-client-defaults.js';
import { CdkdError } from '../utils/error-handler.js';
import { isInterruptedQuestion } from '../utils/interrupt-signals.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import { canonicalizeRegion } from '../utils/aws-partition.js';
import { pasteableCommand } from '../utils/pasteable-command.js';
import { s3ClientDefaults } from '../utils/s3-client-defaults.js';
import {
  getBootstrapMarkerKey,
  readBootstrapMarkerBody,
  type AssetMode,
  quotedIfPlain,
  parseBootstrapMarker,
  type BootstrapMarker,
  type BootstrapMarkerRead,
} from './asset-storage/marker.js';
import { verifyAssetStorageExists } from './asset-storage/verify.js';
import { ensureAssetStorage } from './asset-storage/ensure.js';

export {
  ASSET_SUPPORT_VERSION,
  BOOTSTRAP_MARKER_PREFIX,
  getCdkdAssetBucketName,
  getCdkdContainerRepoName,
} from './asset-storage/names.js';
export { isCrossRegionRedirect, assertAssetBucketRegion } from './asset-storage/bucket-region.js';
export {
  getBootstrapMarkerKey,
  readBootstrapMarkerBody,
  validateAssetBucketName,
  validateContainerRepoName,
  parseBootstrapMarker,
} from './asset-storage/marker.js';
export type { BootstrapMarkerRead, BootstrapMarker, AssetMode } from './asset-storage/marker.js';
export { verifyAssetStorageExists } from './asset-storage/verify.js';
export {
  ensureAssetStorage,
  effectiveAssetBucketName,
  assetKeyOnStateBucketError,
} from './asset-storage/ensure.js';
export type { EnsureAssetStorageOptions } from './asset-storage/ensure.js';
export {
  ADOPT_EXISTING_ASSET_STORAGE_FLAG,
  assertAssetStorageOwned,
  refuseCdkBootstrapName,
} from './asset-storage/ownership.js';

export interface AssetStorageRead {
  marker: Promise<BootstrapMarkerRead>;
  /** Settles once the storage the marker names was checked; nothing to check without a marker. */
  verified: Promise<void>;
}

export class AssetModeResolver {
  private logger = getLogger().child('AssetMode');
  private cache = new Map<string, Promise<AssetMode>>();
  private legacyNoticeShownRegions = new Set<string>();
  private stateBackend: S3StateBackend;
  private accountId: string;
  private profile: string | undefined;
  private useCdkBootstrapAssets: boolean;
  private suppressLegacyNotice: boolean;
  private autoCreate: { confirm: (region: string) => Promise<boolean> } | undefined;
  private storageReads: ReadonlyMap<string, AssetStorageRead> | undefined;

  constructor(
    stateBackend: S3StateBackend,
    accountId: string,
    opts: {
      profile?: string;
      useCdkBootstrapAssets?: boolean;
      suppressLegacyNotice?: boolean;
      /**
       * A declined or failed auto-create falls back to legacy, never fails the deploy. Only
       * `deploy` passes this, not under `--dry-run` or `--skip-assets`.
       */
      autoCreate?: { confirm: (region: string) => Promise<boolean> };
      /** Reads this run already started, by the region as `resolve` receives it. */
      storageReads?: ReadonlyMap<string, AssetStorageRead>;
    } = {}
  ) {
    this.stateBackend = stateBackend;
    this.accountId = accountId;
    this.profile = opts.profile;
    this.useCdkBootstrapAssets = opts.useCdkBootstrapAssets ?? false;
    this.suppressLegacyNotice = opts.suppressLegacyNotice ?? false;
    this.autoCreate = opts.autoCreate;
    this.storageReads = opts.storageReads;
  }

  resolved(rawRegion: string): Promise<AssetMode> | undefined {
    if (this.useCdkBootstrapAssets) return undefined;
    return this.cache.get(canonicalizeRegion(rawRegion));
  }

  /**
   * The region arrives unfolded (e.g. `US-EAST-1`); canonicalize for both the cache key and marker
   * read. `onMarker` hears an existing marker BEFORE its storage is verified: read only until then.
   */
  resolve(rawRegion: string, onMarker?: (marker: BootstrapMarker) => void): Promise<AssetMode> {
    if (this.useCdkBootstrapAssets) {
      return Promise.resolve({ mode: 'legacy' });
    }
    const region = canonicalizeRegion(rawRegion);
    const cached = this.cache.get(region);
    if (cached) return cached;
    // The raw region spelling is still needed for the marker's second probe; use the canonical one
    // everywhere else.
    const inFlight = this.doResolve(region, rawRegion, onMarker).catch((error: unknown) => {
      this.cache.delete(region);
      throw error;
    });
    this.cache.set(region, inFlight);
    return inFlight;
  }

  private async doResolve(
    region: string,
    rawRegion: string,
    onMarker?: (marker: BootstrapMarker) => void
  ): Promise<AssetMode> {
    const ahead = this.storageReads?.get(rawRegion);
    const { body, resolvedKey } = await (ahead?.marker ??
      readBootstrapMarkerBody(this.stateBackend, rawRegion));

    if (body === null) {
      if (this.autoCreate) {
        const created = await this.tryAutoCreate(region, getBootstrapMarkerKey(region));
        if (created) return created;
      }
      if (!this.legacyNoticeShownRegions.has(region) && !this.suppressLegacyNotice) {
        this.legacyNoticeShownRegions.add(region);
        this.logger.info(
          `Assets for region ${quotedIfPlain(region, 'that is not a plain identifier')} are published to the CDK bootstrap bucket/repo, which 'cdk gc' may ` +
            `garbage-collect (cdkd-deployed stacks have no CloudFormation stack for gc to scan). ` +
            `Create cdkd-owned asset storage that 'cdk gc' never touches:` +
            `\nBootstrap with: ${
              pasteableCommand('cdkd bootstrap', [
                { flag: '--region', value: region, hole: 'region' },
              ]).command
            }`
        );
      }
      return { mode: 'legacy' };
    }

    const marker = parseBootstrapMarker(body, resolvedKey);
    onMarker?.(marker);
    await (ahead?.verified ??
      verifyAssetStorageExists(marker, this.accountId, region, {
        ...(this.profile && { profile: this.profile }),
      }));
    this.logger.debug(
      `cdkd asset storage active for region '${region}': ` +
        `${marker.assetBucket} / ${marker.containerRepo}`
    );
    return { mode: 'cdkd-assets', marker, markerKey: resolvedKey };
  }

  private async tryAutoCreate(region: string, markerKey: string): Promise<AssetMode | null> {
    let confirmed: boolean;
    try {
      confirmed = await this.autoCreate!.confirm(region);
    } catch (error) {
      if (isInterruptedQuestion(error)) throw error;
      confirmed = false;
    }
    if (!confirmed) {
      return null;
    }
    let s3Client: S3Client | undefined;
    let ecrClient: ECRClient | undefined;
    try {
      s3Client = new S3Client({
        ...awsClientDefaults({ profile: this.profile }),
        ...s3ClientDefaults(),
        region,
        ...(this.profile && { profile: this.profile }),
      });
      ecrClient = new ECRClient({
        ...awsClientDefaults({ profile: this.profile }),
        region,
        ...(this.profile && { profile: this.profile }),
      });
      await ensureAssetStorage({
        s3Client,
        ecrClient,
        stateBackend: this.stateBackend,
        accountId: this.accountId,
        region,
        force: false,
        // Reached only if another run wrote a marker meanwhile; built lazily, never on a deploy
        // that finds a marker.
        cloudFormation: () =>
          new CloudFormationClient({
            ...awsClientDefaults({ profile: this.profile }),
            region,
            ...(this.profile && { profile: this.profile }),
          }),
      });
      const body = await this.stateBackend.getRawObject(markerKey);
      if (body === null) {
        throw new CdkdError(
          `bootstrap marker missing at '${markerKey}' right after creation`,
          'ASSET_STORAGE_MARKER_MISSING'
        );
      }
      const marker = parseBootstrapMarker(body, markerKey);
      this.logger.debug(
        `cdkd asset storage auto-created for region '${region}': ` +
          `${marker.assetBucket} / ${marker.containerRepo}`
      );
      return { mode: 'cdkd-assets', marker };
    } catch (error) {
      const message = describeAwsFailure(error).detail;
      this.logger.warn(
        `Failed to auto-create cdkd asset storage for region ${quotedIfPlain(region, 'that is not a plain identifier')}: ${message} ` +
          `Falling back to the CDK bootstrap destinations for this run — opt the region ` +
          `in with S3/ECR create permissions.` +
          `\nBootstrap with: ${
            pasteableCommand('cdkd bootstrap', [
              { flag: '--region', value: region, hole: 'region' },
            ]).command
          }`
      );
      return null;
    } finally {
      s3Client?.destroy();
      ecrClient?.destroy();
    }
  }
}
