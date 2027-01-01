/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import {
  DeleteBucketAnalyticsConfigurationCommand,
  DeleteBucketCorsCommand,
  DeleteBucketEncryptionCommand,
  DeleteBucketIntelligentTieringConfigurationCommand,
  DeleteBucketInventoryConfigurationCommand,
  DeleteBucketLifecycleCommand,
  DeleteBucketMetricsConfigurationCommand,
  DeleteBucketOwnershipControlsCommand,
  DeleteBucketReplicationCommand,
  DeleteBucketWebsiteCommand,
  PutObjectLockConfigurationCommand,
} from '@aws-sdk/client-s3';
import {
  type PerItemApplyOutcome,
  configItemId,
  declaresBucketObjectLock,
  declaresNestedObjectLock,
} from './shared.js';
import { S3BucketProvider } from '../s3-bucket-provider.js';
import type { UpdateContext } from '../../../types/resource.js';
import { configStringRefusal, readConfigString } from '../../config-shape.js';
import { effectiveLifecycleConfiguration } from './lifecycle-fold.js';
import { effectiveNotificationConfiguration } from './effective-items.js';
import { metadataConfigurationRefusal } from './metadata.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { isCapturedEmpty } from '../../cc-unset-at-capture.js';
import { recordLifecycleWrite } from './lifecycle-baseline.js';
import { restoredAccelerateConfiguration } from './accelerate-restore.js';
import { effectiveBucketEncryption } from './apply-lifecycle.js';

/**
 * PublicAccessBlock is deliberately not diffed: CloudFormation keeps it when the property is
 * removed.
 */
export async function applySubConfigDiffs(
  this: S3BucketProvider,
  bucketName: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext,
  refuseUnusable = false
): Promise<Map<string, unknown>> {
  const overrides = new Map<string, unknown>();
  const applierWarn: ((message: string) => void) | undefined = refuseUnusable
    ? undefined
    : (m) => this.logger.warn(m);
  const maskSecrets = this.shownMask;
  const retainPrevious = (key: string): void => {
    overrides.set(key, previousProperties[key]);
  };
  const recordEffectiveFold = (key: string, sent: unknown): void => {
    if (sent !== properties[key]) overrides.set(key, sent);
  };
  /** Keyed by Id, not index: the diff loop passes one item per call. */
  const itemOutcomes = (): {
    skipped: Set<string>;
    sentItems: Map<string, Record<string, unknown>>;
    record: (id: string, outcome: PerItemApplyOutcome) => void;
  } => {
    const skipped = new Set<string>();
    const sentItems = new Map<string, Record<string, unknown>>();
    return {
      skipped,
      sentItems,
      record: (id, outcome) => {
        if (outcome.skipped.length > 0) skipped.add(id);
        const sent = outcome.substituted.get(0);
        if (sent !== undefined) sentItems.set(id, sent);
      },
    };
  };
  const retainPreviousItems = (
    key: string,
    collected: {
      skipped: ReadonlySet<string>;
      sentItems: ReadonlyMap<string, Record<string, unknown>>;
    }
  ): void => {
    const { skipped: skippedIds, sentItems } = collected;
    if (skippedIds.size === 0 && sentItems.size === 0) return;
    const desired = properties[key];
    if (!Array.isArray(desired)) {
      this.logger.debug(
        `Bucket ${this.shown(bucketName)}: ${skippedIds.size + sentItems.size} skipped or substituted ` +
          `${key} item(s) could not be recorded — the desired value is not an array`
      );
      return;
    }
    const previous = previousProperties[key];
    overrides.set(
      key,
      S3BucketProvider.buildEffectiveItemArray(
        desired as Array<Record<string, unknown>>,
        Array.isArray(previous) ? (previous as Array<Record<string, unknown>>) : undefined,
        (item) => {
          const id = configItemId(item);
          return id !== undefined && skippedIds.has(id);
        },
        (item) => {
          const id = configItemId(item);
          return id !== undefined ? sentItems.get(id) : undefined;
        }
      )
    );
  };
  // S3 rejects suspending versioning while replication is active: suspend after the replication
  // diff, enable before it.
  const previousVersioning = previousProperties['VersioningConfiguration'] as
    | Record<string, unknown>
    | undefined;
  const nextVersioning = properties['VersioningConfiguration'] as
    | Record<string, unknown>
    | undefined;
  const versioningChanged =
    JSON.stringify(previousVersioning ?? null) !== JSON.stringify(nextVersioning ?? null);
  // Compute before applyVersioning: a malformed value must SKIP both arms, never fall back to
  // Suspended.
  const versioningRefusal = configStringRefusal(
    nextVersioning,
    'Status',
    'Suspended',
    'AWS::S3::Bucket VersioningConfiguration'
  );
  if (versioningRefusal !== undefined && versioningChanged) {
    this.logger.warn(
      `Bucket ${this.shown(bucketName)}: ${versioningRefusal}. Leaving the bucket's LIVE versioning state ` +
        `unchanged — neither enabling nor suspending it; the same value is REFUSED on a ` +
        `template-path create`
    );
    retainPrevious('VersioningConfiguration');
  }
  const desiredVersioningStatus =
    versioningRefusal === undefined
      ? readConfigString(
          nextVersioning,
          'Status',
          'Suspended',
          'AWS::S3::Bucket VersioningConfiguration'
        )
      : undefined;

  // Keep the refusal check: applyVersioning would throw on a refused value. `!== 'Suspended'` lets
  // unknown statuses reach AWS.
  if (
    versioningRefusal === undefined &&
    versioningChanged &&
    nextVersioning != null &&
    desiredVersioningStatus !== 'Suspended'
  ) {
    const applied = await this.applyVersioning(bucketName, nextVersioning, (m) =>
      this.logger.warn(m)
    );
    if (!applied) retainPrevious('VersioningConfiguration');
  }

  const ownershipEmptyDesired = S3BucketProvider.declaresEmptyCollection(
    properties['OwnershipControls'],
    'Rules'
  );
  await this.diffSubConfig(
    bucketName,
    S3BucketProvider.emptyListConfigToUndefined(
      previousProperties['OwnershipControls'] as
        | { Rules: Array<{ ObjectOwnership: string }> }
        | undefined,
      'Rules'
    ),
    S3BucketProvider.emptyListConfigToUndefined(
      properties['OwnershipControls'] as { Rules: Array<{ ObjectOwnership: string }> } | undefined,
      'Rules'
    ),
    async (cfg) => this.applyOwnershipControls(bucketName, cfg),
    async () => {
      // An empty declared collection is not a removal from a template, but is one in a `drift
      // --revert` AWS readback.
      if (ownershipEmptyDesired && context?.desiredFromAwsReadback !== true) {
        this.emptyCollectionSkip(
          'OwnershipControls',
          'OwnershipControls.Rules',
          previousProperties,
          retainPrevious
        );
        return;
      }
      await this.s3Client.send(new DeleteBucketOwnershipControlsCommand({ Bucket: bucketName }));
      this.logger.debug(`Deleted ownership controls on bucket ${this.shown(bucketName)}`);
    }
  );

  const encryptionEmptyDesired = S3BucketProvider.declaresEmptyCollection(
    properties['BucketEncryption'],
    'ServerSideEncryptionConfiguration'
  );
  await this.diffSubConfig(
    bucketName,
    S3BucketProvider.emptyListConfigToUndefined(
      previousProperties['BucketEncryption'] as
        | { ServerSideEncryptionConfiguration: Array<Record<string, unknown>> }
        | undefined,
      'ServerSideEncryptionConfiguration'
    ),
    S3BucketProvider.emptyListConfigToUndefined(
      properties['BucketEncryption'] as
        | { ServerSideEncryptionConfiguration: Array<Record<string, unknown>> }
        | undefined,
      'ServerSideEncryptionConfiguration'
    ),
    async (cfg) => {
      await this.applyBucketEncryption(bucketName, cfg, applierWarn);
      const kept = await effectiveBucketEncryption(
        cfg,
        () => this.readEncryption(bucketName),
        (m) => this.logger.warn(m)
      );
      if (kept !== undefined) overrides.set('BucketEncryption', kept);
    },
    async () => {
      if (encryptionEmptyDesired && context?.desiredFromAwsReadback !== true) {
        this.emptyCollectionSkip(
          'BucketEncryption',
          'BucketEncryption.ServerSideEncryptionConfiguration',
          previousProperties,
          retainPrevious
        );
        return;
      }
      await this.s3Client.send(new DeleteBucketEncryptionCommand({ Bucket: bucketName }));
      this.logger.debug(`Deleted bucket encryption on bucket ${this.shown(bucketName)}`);
    }
  );

  await this.diffSubConfig(
    bucketName,
    previousProperties['LifecycleConfiguration'] as
      | { Rules: Array<Record<string, unknown>> }
      | undefined,
    properties['LifecycleConfiguration'] as { Rules: Array<Record<string, unknown>> } | undefined,
    async (cfg) => {
      if (!cfg.Rules || !Array.isArray(cfg.Rules) || cfg.Rules.length === 0) {
        if (context?.desiredFromAwsReadback === true) {
          await this.s3Client.send(new DeleteBucketLifecycleCommand({ Bucket: bucketName }));
          recordLifecycleWrite(this, bucketName, 'delete');
          this.logger.debug(
            `Deleted lifecycle configuration on bucket ${this.shown(bucketName)} (reverting to an unset baseline)`
          );
          return;
        }
        this.emptyCollectionSkip(
          'LifecycleConfiguration',
          'LifecycleConfiguration.Rules',
          previousProperties,
          retainPrevious
        );
        return;
      }
      const applied = await this.applyLifecycleConfiguration(bucketName, cfg, applierWarn);
      if (!applied) retainPrevious('LifecycleConfiguration');
      else recordEffectiveFold('LifecycleConfiguration', effectiveLifecycleConfiguration(cfg));
    },
    async () => {
      await this.s3Client.send(new DeleteBucketLifecycleCommand({ Bucket: bucketName }));
      recordLifecycleWrite(this, bucketName, 'delete');
      this.logger.debug(`Deleted lifecycle configuration on bucket ${this.shown(bucketName)}`);
    }
  );

  await this.diffSubConfig(
    bucketName,
    previousProperties['CorsConfiguration'] as
      | { CorsRules: Array<Record<string, unknown>> }
      | undefined,
    properties['CorsConfiguration'] as { CorsRules: Array<Record<string, unknown>> } | undefined,
    async (cfg) => {
      if (!cfg.CorsRules || !Array.isArray(cfg.CorsRules) || cfg.CorsRules.length === 0) {
        if (context?.desiredFromAwsReadback === true) {
          await this.s3Client.send(new DeleteBucketCorsCommand({ Bucket: bucketName }));
          this.logger.debug(
            `Deleted CORS configuration on bucket ${this.shown(bucketName)} (reverting to an unset baseline)`
          );
          return;
        }
        this.emptyCollectionSkip(
          'CorsConfiguration',
          'CorsConfiguration.CorsRules',
          previousProperties,
          retainPrevious
        );
        return;
      }
      await this.applyCorsConfiguration(bucketName, cfg);
    },
    async () => {
      await this.s3Client.send(new DeleteBucketCorsCommand({ Bucket: bucketName }));
      this.logger.debug(`Deleted CORS configuration on bucket ${this.shown(bucketName)}`);
    }
  );

  await this.diffSubConfig(
    bucketName,
    previousProperties['WebsiteConfiguration'] as Record<string, unknown> | undefined,
    properties['WebsiteConfiguration'] as Record<string, unknown> | undefined,
    async (cfg) => {
      // `readWebsite` returns `{}` for no website, so on a readback it means delete; AWS refuses a
      // Put of it.
      if (context?.desiredFromAwsReadback === true && isCapturedEmpty(cfg)) {
        await this.s3Client.send(new DeleteBucketWebsiteCommand({ Bucket: bucketName }));
        this.logger.debug(
          safeMsg`Deleted website configuration on bucket ${this.shown(bucketName)} (reverting to an unset baseline)`
        );
        return;
      }
      await this.applyWebsiteConfiguration(bucketName, cfg, applierWarn);
    },
    async () => {
      await this.s3Client.send(new DeleteBucketWebsiteCommand({ Bucket: bucketName }));
      this.logger.debug(`Deleted website configuration on bucket ${this.shown(bucketName)}`);
    }
  );

  await this.diffSubConfig(
    bucketName,
    previousProperties['LoggingConfiguration'] as Record<string, unknown> | undefined,
    properties['LoggingConfiguration'] as Record<string, unknown> | undefined,
    async (cfg) => {
      // In a readback `{}` means logging off; in a template it means log to the bucket itself.
      const applied = await this.applyLoggingConfiguration(
        bucketName,
        cfg,
        (m) => this.logger.warn(m),
        { fromAwsReadback: context?.desiredFromAwsReadback === true }
      );
      if (!applied) retainPrevious('LoggingConfiguration');
    },
    async () => {
      await this.applyLoggingConfiguration(bucketName, undefined);
    }
  );

  await this.diffSubConfig(
    bucketName,
    previousProperties['NotificationConfiguration'] as Record<string, unknown> | undefined,
    properties['NotificationConfiguration'] as Record<string, unknown> | undefined,
    async (cfg) => {
      const applied = await this.applyNotificationConfiguration(bucketName, cfg, applierWarn);
      if (!applied) retainPrevious('NotificationConfiguration');
      else
        recordEffectiveFold('NotificationConfiguration', effectiveNotificationConfiguration(cfg));
    },
    async () => {
      await this.applyNotificationConfiguration(bucketName, undefined);
    }
  );

  await this.diffSubConfig(
    bucketName,
    previousProperties['ReplicationConfiguration'] as Record<string, unknown> | undefined,
    properties['ReplicationConfiguration'] as Record<string, unknown> | undefined,
    async (cfg) => {
      if (context?.desiredFromAwsReadback === true && isCapturedEmpty(cfg)) {
        await this.s3Client.send(new DeleteBucketReplicationCommand({ Bucket: bucketName }));
        this.logger.debug(
          safeMsg`Deleted replication configuration on bucket ${this.shown(bucketName)} (reverting to an unset baseline)`
        );
        return;
      }
      const applied = await this.applyReplicationConfiguration(
        bucketName,
        cfg,
        context?.desiredFromAwsReadback === true ? 'readback' : 'template',
        applierWarn
      );
      if (!applied) retainPrevious('ReplicationConfiguration');
    },
    async () => {
      await this.s3Client.send(new DeleteBucketReplicationCommand({ Bucket: bucketName }));
      this.logger.debug(`Deleted replication configuration on bucket ${this.shown(bucketName)}`);
    }
  );

  await this.diffSubConfig(
    bucketName,
    previousProperties['ObjectLockConfiguration'] as Record<string, unknown> | undefined,
    properties['ObjectLockConfiguration'] as Record<string, unknown> | undefined,
    async (cfg) => {
      const applied = await this.applyObjectLockConfiguration(bucketName, cfg, applierWarn);
      if (!applied) retainPrevious('ObjectLockConfiguration');
    },
    async () => {
      // A captured `{}` is a bucket without Object Lock: this call would turn it on for good.
      if (isCapturedEmpty(previousProperties['ObjectLockConfiguration'])) return;
      await this.s3Client.send(
        new PutObjectLockConfigurationCommand({
          Bucket: bucketName,
          ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled' },
        })
      );
      this.logger.debug(`Cleared object lock rule on bucket ${this.shown(bucketName)}`);
    }
  );

  const accelerateKeptOnRemoval =
    context?.replayingState !== true && properties['AccelerateConfiguration'] == null;
  if (!accelerateKeptOnRemoval) {
    await this.diffSubConfig(
      bucketName,
      previousProperties['AccelerateConfiguration'] as Record<string, unknown> | undefined,
      properties['AccelerateConfiguration'] as Record<string, unknown> | undefined,
      async (cfg) => this.applyAccelerateConfiguration(bucketName, cfg),
      async () => {
        const restored = restoredAccelerateConfiguration(
          context?.restoredObservedProperties,
          (m) => this.logger.warn(m),
          this.shown(bucketName)
        );
        if (restored !== undefined) await this.applyAccelerateConfiguration(bucketName, restored);
      }
    );
  }

  const metricsOutcomes = itemOutcomes();
  await this.diffArrayConfigById(
    bucketName,
    previousProperties['MetricsConfigurations'] as Array<Record<string, unknown>> | undefined,
    properties['MetricsConfigurations'] as Array<Record<string, unknown>> | undefined,
    async (id, cfg) => {
      const outcome = await this.applyMetricsConfigurations(bucketName, [cfg], applierWarn);
      metricsOutcomes.record(String(id), outcome);
    },
    async (id) => {
      await this.s3Client.send(
        new DeleteBucketMetricsConfigurationCommand({ Bucket: bucketName, Id: id })
      );
      this.logger.debug(
        `Deleted metrics configuration ${this.shown(id)} on bucket ${this.shown(bucketName)}`
      );
    }
  );
  retainPreviousItems('MetricsConfigurations', metricsOutcomes);

  const analyticsOutcomes = itemOutcomes();
  await this.diffArrayConfigById(
    bucketName,
    previousProperties['AnalyticsConfigurations'] as Array<Record<string, unknown>> | undefined,
    properties['AnalyticsConfigurations'] as Array<Record<string, unknown>> | undefined,
    async (id, cfg) => {
      const outcome = await this.applyAnalyticsConfigurations(
        bucketName,
        [cfg],
        applierWarn,
        maskSecrets
      );
      analyticsOutcomes.record(String(id), outcome);
    },
    async (id) => {
      await this.s3Client.send(
        new DeleteBucketAnalyticsConfigurationCommand({ Bucket: bucketName, Id: id })
      );
      this.logger.debug(
        `Deleted analytics configuration ${this.shown(id)} on bucket ${this.shown(bucketName)}`
      );
    }
  );
  retainPreviousItems('AnalyticsConfigurations', analyticsOutcomes);

  const intelligentTieringOutcomes = itemOutcomes();
  await this.diffArrayConfigById(
    bucketName,
    previousProperties['IntelligentTieringConfigurations'] as
      | Array<Record<string, unknown>>
      | undefined,
    properties['IntelligentTieringConfigurations'] as Array<Record<string, unknown>> | undefined,
    async (id, cfg) => {
      const outcome = await this.applyIntelligentTieringConfigurations(
        bucketName,
        [cfg],
        applierWarn
      );
      intelligentTieringOutcomes.record(String(id), outcome);
    },
    async (id) => {
      await this.s3Client.send(
        new DeleteBucketIntelligentTieringConfigurationCommand({
          Bucket: bucketName,
          Id: id,
        })
      );
      this.logger.debug(
        `Deleted intelligent tiering configuration ${this.shown(id)} on bucket ${this.shown(bucketName)}`
      );
    }
  );
  retainPreviousItems('IntelligentTieringConfigurations', intelligentTieringOutcomes);

  const inventoryOutcomes = itemOutcomes();
  await this.diffArrayConfigById(
    bucketName,
    previousProperties['InventoryConfigurations'] as Array<Record<string, unknown>> | undefined,
    properties['InventoryConfigurations'] as Array<Record<string, unknown>> | undefined,
    async (id, cfg) => {
      const outcome = await this.applyInventoryConfigurations(
        bucketName,
        [cfg],
        applierWarn,
        maskSecrets
      );
      inventoryOutcomes.record(String(id), outcome);
    },
    async (id) => {
      await this.s3Client.send(
        new DeleteBucketInventoryConfigurationCommand({ Bucket: bucketName, Id: id })
      );
      this.logger.debug(
        `Deleted inventory configuration ${this.shown(id)} on bucket ${this.shown(bucketName)}`
      );
    }
  );
  retainPreviousItems('InventoryConfigurations', inventoryOutcomes);

  if (versioningChanged && desiredVersioningStatus === 'Suspended') {
    // Object Lock forbids suspend. Check both sides for nested ObjectLockEnabled; the top-level
    // flag only applies at CreateBucket.
    let hasObjectLock =
      declaresNestedObjectLock(properties) || declaresNestedObjectLock(previousProperties);
    let lockUnconfirmed = false;
    if (
      !hasObjectLock &&
      (declaresBucketObjectLock(properties) || declaresBucketObjectLock(previousProperties))
    ) {
      const live = await this.isLiveObjectLocked(bucketName, '; treating it as locked');
      hasObjectLock = live ?? true;
      lockUnconfirmed = live === undefined;
    }
    if (hasObjectLock && lockUnconfirmed) {
      this.logger.warn(
        safeMsg`Bucket ${this.shown(bucketName)}: versioning would be suspended (VersioningConfiguration removed or set to Suspended), but ObjectLockEnabled is declared and the bucket's Object Lock configuration could not be read back to confirm it. ` +
          'S3 does not allow suspending versioning on an Object Lock bucket, so versioning is ' +
          'left enabled.'
      );
      retainPrevious('VersioningConfiguration');
    } else if (hasObjectLock) {
      this.logger.warn(
        `Bucket ${this.shown(bucketName)}: versioning would be suspended (VersioningConfiguration removed ` +
          `or set to Suspended), but the bucket has Object Lock enabled and S3 does not allow ` +
          `suspending versioning on it. Leaving versioning enabled.`
      );
      retainPrevious('VersioningConfiguration');
    } else {
      await this.applyVersioning(bucketName, { Status: 'Suspended' });
    }
  }
  const desiredMetadata = properties['MetadataConfiguration'];
  const previousMetadata = previousProperties['MetadataConfiguration'];
  const metadataStateBorne =
    context?.replayingState === true || context?.desiredFromAwsReadback === true;
  const metadataRefusal = metadataConfigurationRefusal(desiredMetadata);
  if (
    metadataRefusal !== undefined &&
    JSON.stringify(desiredMetadata) !== JSON.stringify(previousMetadata)
  ) {
    if (!metadataStateBorne) throw new Error(metadataRefusal);
    this.logger.warn(
      safeMsg`Bucket ${this.shown(bucketName)}: ${metadataRefusal}; its S3 Metadata configuration was left as it is`
    );
    retainPrevious('MetadataConfiguration');
  } else if (metadataRefusal === undefined) {
    const madeTable = await this.applyMetadataConfigurationDiff(
      bucketName,
      desiredMetadata,
      previousMetadata,
      metadataStateBorne,
      refuseUnusable
    );
    if (madeTable && context?.desiredFromAwsReadback === true) {
      this.logger.warn(
        safeMsg`Bucket ${this.shown(bucketName)}: S3 never returns a table's EncryptionConfiguration, so a table this revert turned on took S3's default encryption, whatever the template declares`
      );
    }
  }
  return overrides;
}
