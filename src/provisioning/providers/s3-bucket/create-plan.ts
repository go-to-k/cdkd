import { configStringRefusal, readConfigString } from '../../config-shape.js';
import type { CreateContext } from '../../../types/resource.js';
import type { S3BucketProvider } from '../s3-bucket-provider.js';
import type { ParsedConfigItem } from './shared.js';
import { refuseEmptyStruct } from './empty-structs.js';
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
 * What `applyAllSubConfigsForCreate` parsed before its first call
 * (go-to-k/cdkd#7643). A key is absent when its property is not applied;
 * `null` is a whole-block replay SKIP, and an item array holds `undefined`
 * for a skipped item.
 */
export interface SubConfigPlan {
  notification?: ParsedNotificationConfiguration | null;
  /** `warnings`: the rule warnings, printed with the bucket's name at the Put. */
  lifecycle?: {
    parsed: ParsedLifecycleConfiguration;
    warnings: LifecycleWarning[];
  } | null;
  /** Never the clearing status: the create gates logging on a destination. */
  logging?: ParsedLoggingConfiguration | null;
  metrics?: ParsedConfigItem[];
  analytics?: ParsedConfigItem[];
  intelligentTiering?: ParsedConfigItem[];
  inventory?: ParsedConfigItem[];
  replication?: ParsedReplicationConfiguration | null;
  objectLock?: ParsedObjectLockConfiguration | null;
  website?: ParsedWebsiteConfiguration;
}

/** Every sub-configuration `create()` applies after `CreateBucket`, parsed. */
export interface CreatePlan {
  configuration: ConfigurationPlan;
  subConfigs: SubConfigPlan;
  /**
   * A state replay's downgrade warnings, in parse order, NOT yet printed:
   * `create()` prints each once through its (masking) logger right after
   * `CreateBucket` succeeds, where the old post-`CreateBucket` appliers
   * printed them, so a replay whose `CreateBucket` fails warns about no
   * bucket. `refuseCreate` never prints them. Empty off the replay path.
   */
  deferredWarnings: string[];
}

/** A non-empty item array, or `undefined`: the gate each per-item applier takes. */
function declaredItems(value: unknown): Array<Record<string, unknown>> | undefined {
  return Array.isArray(value) && value.length > 0
    ? (value as Array<Record<string, unknown>>)
    : undefined;
}

/**
 * `create()`'s sub-configuration refusals, run in its pre-flight before
 * `CreateBucket` (go-to-k/cdkd#7643) and therefore by `refuseCreate` too: a
 * template `create()` refuses no longer leaves a half-configured bucket, nor,
 * on a destroy-then-create replacement, the old one deleted. The members are
 * parsed in the order `create()` used to reach them after `CreateBucket`, each
 * refusal wrapped as that `create()` wrapped it, and a state replay's
 * downgrades are collected into `deferredWarnings` for `create()` to print once
 * after `CreateBucket`.
 */
export function parseCreatePlan(
  this: S3BucketProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): CreatePlan {
  // `create()` is NOT always template-borne: the rollback replay's
  // reverse-replacement arm (`rollback-executor/replay-reverse-replacement.ts`)
  // revives the OLD resource by calling
  // `create(..., previousState.properties, REPLAYING_STATE_CREATE_CONTEXT)`,
  // and a state record written by a pre-fix binary must stay restorable
  // (issues #1463 / #1605), so the replay downgrades warn and skip. The
  // warnings wait for `CreateBucket` (see `CreatePlan.deferredWarnings`).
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

/** `applyAllSubConfigsForCreate`'s call-free half, in the order it applies them. */
export function parseSubConfigsForCreate(
  this: S3BucketProvider,
  properties: Record<string, unknown>,
  replayOnUnusable: ((message: string) => void) | undefined
): SubConfigPlan {
  const plan: SubConfigPlan = {};
  // The REAL masker for this call: the destination-shape refusals quote
  // values read straight off the desired `properties` bag, which arrives
  // RESOLVED (issue #2178).
  const maskSecrets = this.shownMask;
  // Notification (with EventBridge gate kept for backwards-compat with the
  // pre-existing single-EventBridge create path)
  const notifConfig = properties['NotificationConfiguration'] as
    | Record<string, unknown>
    | undefined;
  if (notifConfig) {
    plan.notification = parseNotificationConfiguration(notifConfig, replayOnUnusable) ?? null;
  }

  // Lifecycle — skip empty-rules placeholder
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

  // Logging
  const loggingConfig = properties['LoggingConfiguration'];
  // Shape-check the container BEFORE the has-a-destination gate (issue
  // #1471): the old `loggingConfig?.['DestinationBucketName']` test indexed a
  // malformed value to `undefined` and silently skipped the whole block, so
  // a bucket whose template declares logging came up with none. Absent /
  // `{}` still resolve to '' and skip, which is the legitimate no-logging
  // path — this adds a refusal, not an extra API call.
  //
  // The GATE has to take the replay downgrade too (issue #1605), not just
  // the applier: it reads the same field to decide whether to call at all,
  // so leaving it strict would throw before the applier's skip could run.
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
  } else {
    const loggingDestination = readConfigString(
      loggingConfig,
      'DestinationBucketName',
      '',
      'AWS::S3::Bucket LoggingConfiguration'
    );
    if (loggingDestination !== '') {
      plan.logging = parseLoggingConfiguration(loggingConfig, replayOnUnusable) ?? null;
    } else if (typeof loggingConfig === 'object' && loggingConfig !== null) {
      // No destination, so no Put; an empty `TargetObjectKeyFormat` is still
      // refused, as `parseLoggingConfiguration` refuses it on update
      // (go-to-k/cdkd#7868).
      refuseEmptyStruct(
        'LoggingConfiguration.TargetObjectKeyFormat',
        (loggingConfig as Record<string, unknown>)['TargetObjectKeyFormat'],
        'LoggingConfiguration.TargetObjectKeyFormat',
        replayOnUnusable
      );
    }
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
    plan.replication = parseReplicationConfiguration(replConfig, replayOnUnusable) ?? null;
  }
  // Object Lock Configuration (rule/retention, not the ObjectLockEnabled flag)
  const objectLockConfig = properties['ObjectLockConfiguration'] as
    | Record<string, unknown>
    | undefined;
  // `!= null`: a falsy non-object (`0`, `false`) is refused like any other
  // (go-to-k/cdkd#7868), not skipped.
  if (objectLockConfig != null) {
    plan.objectLock = parseObjectLockConfiguration(objectLockConfig, replayOnUnusable) ?? null;
  }
  const websiteConfig = properties['WebsiteConfiguration'] as Record<string, unknown> | undefined;
  if (websiteConfig) {
    plan.website = parseWebsiteConfiguration(websiteConfig, replayOnUnusable);
  }
  return plan;
}
