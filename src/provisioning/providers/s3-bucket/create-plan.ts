import { configStringRefusal } from '../../config-shape.js';
import type { CreateContext } from '../../../types/resource.js';
import type { S3BucketProvider } from '../s3-bucket-provider.js';
import type { ParsedConfigItem } from './shared.js';
import { type ConfigurationPlan, parseConfiguration } from './apply-configuration.js';
import {
  type LifecycleWarning,
  type ParsedLifecycleConfiguration,
  type ParsedLoggingConfiguration,
  type ParsedWebsiteConfiguration,
  parseLifecycleConfiguration,
  parseLoggingConfiguration,
  parseWebsiteConfiguration,
} from './apply-lifecycle.js';
import {
  type ParsedNotificationConfiguration,
  parseAnalyticsItem,
  parseMetricsItem,
  parseNotificationConfiguration,
} from './apply-notification-analytics.js';
import {
  type ParsedObjectLockConfiguration,
  type ParsedReplicationConfiguration,
  parseIntelligentTieringItem,
  parseInventoryItem,
  parseObjectLockConfiguration,
  parseReplicationConfiguration,
} from './apply-inventory-replication.js';

/**
 * Absent key: property not applied. `null`: whole block skipped on replay. `undefined` array item:
 * item skipped.
 */
export interface SubConfigPlan {
  notification?: ParsedNotificationConfiguration | null;
  lifecycle?: {
    parsed: ParsedLifecycleConfiguration;
    warnings: LifecycleWarning[];
  } | null;
  logging?: ParsedLoggingConfiguration | null;
  metrics?: ParsedConfigItem[];
  analytics?: ParsedConfigItem[];
  intelligentTiering?: ParsedConfigItem[];
  inventory?: ParsedConfigItem[];
  replication?: ParsedReplicationConfiguration | null;
  objectLock?: ParsedObjectLockConfiguration | null;
  website?: ParsedWebsiteConfiguration;
}

export interface CreatePlan {
  configuration: ConfigurationPlan;
  subConfigs: SubConfigPlan;
  /**
   * Replay warnings, printed by create() only after CreateBucket succeeds; refuseCreate never
   * prints them.
   */
  deferredWarnings: string[];
}

function declaredItems(value: unknown): Array<Record<string, unknown>> | undefined {
  return Array.isArray(value) && value.length > 0
    ? (value as Array<Record<string, unknown>>)
    : undefined;
}

/** Must stay call-free: it runs before CreateBucket and in refuseCreate. */
export function parseCreatePlan(
  this: S3BucketProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): CreatePlan {
  const deferredWarnings: string[] = [];
  const replayOnUnusable =
    context?.replayingState === true
      ? (message: string): void => {
          deferredWarnings.push(message);
        }
      : undefined;
  try {
    return {
      configuration: parseConfiguration(properties, false, replayOnUnusable),
      subConfigs: parseSubConfigsForCreate.call(this, properties, replayOnUnusable),
      deferredWarnings,
    };
  } catch (error) {
    throw this.wrapOperationError('create', logicalId, resourceType, undefined, error);
  }
}

export function parseSubConfigsForCreate(
  this: S3BucketProvider,
  properties: Record<string, unknown>,
  replayOnUnusable: ((message: string) => void) | undefined
): SubConfigPlan {
  const plan: SubConfigPlan = {};
  const maskSecrets = this.shownMask;
  const notifConfig = properties['NotificationConfiguration'] as
    | Record<string, unknown>
    | undefined;
  if (notifConfig) {
    plan.notification = parseNotificationConfiguration(notifConfig, replayOnUnusable) ?? null;
  }

  const lifecycleConfig = properties['LifecycleConfiguration'] as
    | { Rules: Array<Record<string, unknown>> }
    | undefined;
  if (
    lifecycleConfig?.Rules &&
    Array.isArray(lifecycleConfig.Rules) &&
    lifecycleConfig.Rules.length > 0
  ) {
    const warnings: LifecycleWarning[] = [];
    const parsed = parseLifecycleConfiguration(lifecycleConfig, replayOnUnusable, (warning) =>
      warnings.push(warning)
    );
    plan.lifecycle = parsed === undefined ? null : { parsed, warnings };
  }

  const loggingConfig = properties['LoggingConfiguration'];
  const loggingRefusal = replayOnUnusable
    ? configStringRefusal(
        loggingConfig,
        'DestinationBucketName',
        '',
        'AWS::S3::Bucket LoggingConfiguration'
      )
    : undefined;
  if (loggingRefusal !== undefined) {
    replayOnUnusable?.(
      `${loggingRefusal}. Skipping the logging configuration; the same value is REFUSED on a ` +
        `template-path create`
    );
    plan.logging = null;
  } else if (loggingConfig != null) {
    const parsed = parseLoggingConfiguration(loggingConfig, replayOnUnusable);
    if (parsed === undefined) plan.logging = null;
    else if (parsed.BucketLoggingStatus?.LoggingEnabled !== undefined) plan.logging = parsed;
  }

  const metricsConfigs = declaredItems(properties['MetricsConfigurations']);
  if (metricsConfigs) {
    plan.metrics = metricsConfigs.map((config) => parseMetricsItem(config, replayOnUnusable));
  }
  const analyticsConfigs = declaredItems(properties['AnalyticsConfigurations']);
  if (analyticsConfigs) {
    plan.analytics = analyticsConfigs.map((config) =>
      parseAnalyticsItem(config, replayOnUnusable, maskSecrets)
    );
  }
  const itConfigs = declaredItems(properties['IntelligentTieringConfigurations']);
  if (itConfigs) {
    plan.intelligentTiering = itConfigs.map((config) =>
      parseIntelligentTieringItem(config, replayOnUnusable)
    );
  }
  const inventoryConfigs = declaredItems(properties['InventoryConfigurations']);
  if (inventoryConfigs) {
    plan.inventory = inventoryConfigs.map((config) =>
      parseInventoryItem(config, replayOnUnusable, maskSecrets)
    );
  }

  const replConfig = properties['ReplicationConfiguration'] as Record<string, unknown> | undefined;
  if (replConfig) {
    plan.replication =
      parseReplicationConfiguration(replConfig, 'template', replayOnUnusable) ?? null;
  }
  const objectLockConfig = properties['ObjectLockConfiguration'] as
    | Record<string, unknown>
    | undefined;
  if (objectLockConfig != null) {
    plan.objectLock = parseObjectLockConfiguration(objectLockConfig, replayOnUnusable) ?? null;
  }
  const websiteConfig = properties['WebsiteConfiguration'] as Record<string, unknown> | undefined;
  if (websiteConfig) {
    plan.website = parseWebsiteConfiguration(websiteConfig, replayOnUnusable);
  }
  return plan;
}
