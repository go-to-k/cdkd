/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import { type MaskedLogSinks, maskDeep, maskerOrIdentity } from '../../masked-retry-logger.js';
import {
  type ParsedConfigItem,
  type PerItemApplyOutcome,
  configItemId,
  declaresBucketObjectLock,
} from './shared.js';
import { S3BucketProvider } from '../s3-bucket-provider.js';
import { S3Client } from '@aws-sdk/client-s3';
import { configStringRefusal } from '../../config-shape.js';
import { displaySafe } from '../../../utils/display-safe.js';
import { effectiveLifecycleConfiguration } from './lifecycle-fold.js';
import { effectiveNotificationConfiguration } from './effective-items.js';
import type { SubConfigPlan } from './create-plan.js';
import {
  putAnalyticsConfigurations,
  putMetricsConfigurations,
  sendNotificationConfiguration,
} from './apply-notification-analytics.js';
import {
  sendLifecycleConfiguration,
  sendLoggingConfiguration,
  sendWebsiteConfiguration,
} from './apply-lifecycle.js';
import { emptyStructRefusal } from './empty-structs.js';
import { blankLoggingDestinationRefusal } from './logging-destination.js';
import {
  putIntelligentTieringConfigurations,
  putInventoryConfigurations,
  sendObjectLockConfiguration,
  sendReplicationConfiguration,
} from './apply-inventory-replication.js';

/**
 * Only `{}` or an empty list counts as empty; a malformed block must pass through, or a Delete
 * would downgrade the live bucket.
 */
export function emptyListConfigToUndefined<T extends Record<string, unknown>>(
  config: T | undefined,
  listKey: string
): T | undefined {
  if (config === undefined || config === null) return undefined;
  if (typeof config !== 'object' || Array.isArray(config)) return config;

  const list = config[listKey];
  if (list === undefined || list === null) {
    return Object.keys(config).length === 0 ? undefined : config;
  }
  if (Array.isArray(list) && list.length === 0) return undefined;
  return config;
}

/**
 * A present-but-empty list SKIPS (CloudFormation rejects it); an absent property or bare `{}`
 * DELETES, so don't reuse the fold here.
 */
export function declaresEmptyCollection(config: unknown, listKey: string): boolean {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return false;
  const list = (config as Record<string, unknown>)[listKey];
  return Array.isArray(list) && list.length === 0;
}

/**
 * Any new client, or applier that reads a response, must be stubbed here too: this probe must
 * write nothing.
 */
export function noWriteProbe(this: S3BucketProvider): S3BucketProvider {
  const probe = Object.create(this) as S3BucketProvider;
  probe.s3Client = { send: async () => ({}) } as unknown as S3Client;
  Object.defineProperty(probe, 'createClientHolder', {
    value: { client: Promise.resolve(probe.s3Client) },
  });
  const silent = (): void => {};
  probe.logger = Object.assign(Object.create(this.logger) as typeof this.logger, {
    debug: silent,
    info: silent,
    warn: silent,
    error: silent,
  });
  return probe;
}

/**
 * Fresh view per call so concurrent resources never share a masker; keep calls spelled
 * `this.<method>` for gen:update-wrap-coverage.
 */
export function maskedView(this: S3BucketProvider, sinks: MaskedLogSinks): S3BucketProvider {
  const view = Object.create(this) as S3BucketProvider;
  const base = this.logger;
  const route =
    (level: 'debug' | 'info' | 'warn' | 'error') =>
    (message: string, ...args: unknown[]): void =>
      base[level](
        sinks.mask(message),
        // Log only an Error's class: substring masking misses short secrets in its message.
        ...args.map((arg) =>
          arg instanceof Error ? sinks.mask(arg.name) : maskDeep(arg, sinks.mask)
        )
      );
  view.logger = Object.assign(Object.create(base) as typeof base, {
    debug: route('debug'),
    info: route('info'),
    warn: route('warn'),
    error: route('error'),
  });
  view.opMask = sinks.mask;
  return view;
}

export function shown(this: S3BucketProvider, value: unknown): string {
  return displaySafe(maskDeep(value, this.shownMask));
}

/** Don't call the shownMask getter here: gen:update-wrap-coverage cannot resolve it. */
export function maskRaw(this: S3BucketProvider, text: string): string {
  return maskerOrIdentity(this.opMask)(text);
}

export function versioningOrLoggingRefusal(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): string | undefined {
  const changed = (key: string): boolean =>
    JSON.stringify(previousProperties[key] ?? null) !== JSON.stringify(properties[key] ?? null);
  if (changed('VersioningConfiguration')) {
    const refusal = configStringRefusal(
      properties['VersioningConfiguration'],
      'Status',
      'Suspended',
      'AWS::S3::Bucket VersioningConfiguration'
    );
    if (refusal !== undefined) return refusal;
  }
  const logging = properties['LoggingConfiguration'];
  if (changed('LoggingConfiguration')) {
    return (
      configStringRefusal(
        logging,
        'DestinationBucketName',
        '',
        'AWS::S3::Bucket LoggingConfiguration'
      ) ??
      configStringRefusal(logging, 'LogFilePrefix', '', 'AWS::S3::Bucket LoggingConfiguration') ??
      blankLoggingDestinationRefusal(logging) ??
      (typeof logging === 'object' && logging !== null
        ? emptyStructRefusal(
            'LoggingConfiguration.TargetObjectKeyFormat',
            (logging as Record<string, unknown>)['TargetObjectKeyFormat'],
            'LoggingConfiguration.TargetObjectKeyFormat'
          )
        : undefined)
    );
  }
  return undefined;
}

export function applyEffectiveOverrides(
  properties: Record<string, unknown>,
  overrides: Map<string, unknown>
): Record<string, unknown> | undefined {
  if (overrides.size === 0) return undefined;
  const effective: Record<string, unknown> = { ...properties };
  for (const [key, value] of overrides) {
    if (value === undefined) delete effective[key];
    else effective[key] = value;
  }
  return effective;
}

/** Keep the desired order: DiffCalculator compares arrays positionally. */
export function buildEffectiveItemArray(
  desired: Array<Record<string, unknown>>,
  previous: Array<Record<string, unknown>> | undefined,
  isSkipped: (item: Record<string, unknown>, index: number) => boolean,
  sentItemOf?: (item: Record<string, unknown>, index: number) => Record<string, unknown> | undefined
): Array<Record<string, unknown>> | undefined {
  const previousById = new Map<string, Record<string, unknown>>();
  for (const item of previous ?? []) {
    const id = configItemId(item);
    if (id !== undefined) previousById.set(id, item);
  }
  const effective: Array<Record<string, unknown>> = [];
  desired.forEach((item, index) => {
    if (!isSkipped(item, index)) {
      effective.push(sentItemOf?.(item, index) ?? item);
      return;
    }
    const id = configItemId(item);
    const retained = id !== undefined ? previousById.get(id) : undefined;
    if (retained !== undefined) effective.push(retained);
  });
  if (effective.length === 0 && previous === undefined) return undefined;
  return effective;
}

/**
 * Skip, don't delete, and record the previous value: CloudFormation rejects an empty collection
 * and keeps the live configuration.
 */
export function emptyCollectionSkip(
  this: S3BucketProvider,
  key: string,
  collectionPath: string,
  previousProperties: Record<string, unknown>,
  retainPrevious: (key: string) => void
): void {
  const hadPrevious = previousProperties[key] !== undefined;
  this.logger.warn(
    `AWS::S3::Bucket ${collectionPath} declares no rules, which CloudFormation rejects ` +
      `outright (the collection is a required property, and an empty one is not a removal ` +
      `intent). Leaving the live ${key} untouched and ` +
      (hadPrevious
        ? `recording the previously-applied value`
        : `recording no ${key} (nothing was applied before)`) +
      `; remove the whole ${key} property to delete the configuration.`
  );
  retainPrevious(key);
}

/**
 * Record no override on create: readback already returns the empty placeholder, and dropping the
 * key would churn an UPDATE every deploy.
 */
export function announceCreateEmptyCollectionSkip(
  this: S3BucketProvider,
  key: string,
  collectionPath: string
): void {
  this.logger.warn(
    `AWS::S3::Bucket ${collectionPath} declares no rules, which CloudFormation rejects ` +
      `outright (the collection is a required property, and an empty one is not a removal ` +
      `intent). Creating the bucket WITHOUT the declared ${key}; remove the whole ${key} ` +
      `property if that is what you meant, or check for a condition-pruned or ` +
      `intrinsic-collapsed rules array.`
  );
}

export async function diffSubConfig<T>(
  this: S3BucketProvider,
  _bucketName: string,
  oldVal: T | undefined,
  newVal: T | undefined,
  onPut: (newVal: T) => Promise<void>,
  onDelete: () => Promise<void>
): Promise<void> {
  const same = JSON.stringify(oldVal ?? null) === JSON.stringify(newVal ?? null);
  if (same) return;
  if (newVal === undefined || newVal === null) {
    await onDelete();
    return;
  }
  await onPut(newVal);
}

export async function diffArrayConfigById(
  this: S3BucketProvider,
  _bucketName: string,
  oldArr: Array<Record<string, unknown>> | undefined,
  newArr: Array<Record<string, unknown>> | undefined,
  onPut: (id: string, config: Record<string, unknown>) => Promise<void>,
  onDelete: (id: string) => Promise<void>
): Promise<void> {
  const oldById = new Map<string, Record<string, unknown>>();
  for (const c of oldArr ?? []) {
    const id = c['Id'] as string | undefined;
    if (id) oldById.set(id, c);
  }
  const newById = new Map<string, Record<string, unknown>>();
  for (const c of newArr ?? []) {
    const id = c['Id'] as string | undefined;
    if (id) newById.set(id, c);
  }

  for (const [id, cfg] of newById) {
    const old = oldById.get(id);
    if (!old || JSON.stringify(old) !== JSON.stringify(cfg)) {
      await onPut(id, cfg);
    }
  }
  for (const id of oldById.keys()) {
    if (!newById.has(id)) {
      await onDelete(id);
    }
  }
}

export async function applyAllSubConfigsForCreate(
  this: S3BucketProvider,
  bucketName: string,
  properties: Record<string, unknown>,
  plan: SubConfigPlan
): Promise<Map<string, unknown>> {
  const overrides = new Map<string, unknown>();
  const recordEffectiveFold = (key: string, sent: unknown): void => {
    if (sent !== properties[key]) overrides.set(key, sent);
  };
  const recordItemOutcome = (
    key: string,
    configs: Array<Record<string, unknown>>,
    outcome: PerItemApplyOutcome
  ): void => {
    if (outcome.skipped.length === 0 && outcome.substituted.size === 0) return;
    const skipped = new Set(outcome.skipped);
    overrides.set(
      key,
      S3BucketProvider.buildEffectiveItemArray(
        configs,
        undefined,
        (_item, index) => skipped.has(index),
        (_item, index) => outcome.substituted.get(index)
      )
    );
  };
  const itemsOf = (key: string): Array<Record<string, unknown>> =>
    properties[key] as Array<Record<string, unknown>>;
  if (plan.notification === null) overrides.set('NotificationConfiguration', undefined);
  else if (plan.notification !== undefined) {
    await sendNotificationConfiguration.call(this, bucketName, plan.notification);
    recordEffectiveFold(
      'NotificationConfiguration',
      effectiveNotificationConfiguration(
        properties['NotificationConfiguration'] as Record<string, unknown>
      )
    );
  }

  const corsConfig = properties['CorsConfiguration'] as
    | { CorsRules: Array<Record<string, unknown>> }
    | undefined;
  if (
    corsConfig?.CorsRules &&
    Array.isArray(corsConfig.CorsRules) &&
    corsConfig.CorsRules.length > 0
  ) {
    await this.applyCorsConfiguration(bucketName, corsConfig);
  } else if (corsConfig != null) {
    this.announceCreateEmptyCollectionSkip('CorsConfiguration', 'CorsConfiguration.CorsRules');
  }

  if (plan.lifecycle === null) overrides.set('LifecycleConfiguration', undefined);
  else if (plan.lifecycle !== undefined) {
    for (const warning of plan.lifecycle.warnings) warning(this, bucketName);
    await sendLifecycleConfiguration.call(this, bucketName, plan.lifecycle.parsed);
    recordEffectiveFold(
      'LifecycleConfiguration',
      effectiveLifecycleConfiguration(
        properties['LifecycleConfiguration'] as {
          Rules: Array<Record<string, unknown>>;
        }
      )
    );
  } else if (properties['LifecycleConfiguration'] != null) {
    this.announceCreateEmptyCollectionSkip(
      'LifecycleConfiguration',
      'LifecycleConfiguration.Rules'
    );
  }

  if (plan.logging === null) overrides.set('LoggingConfiguration', undefined);
  else if (plan.logging !== undefined) {
    await sendLoggingConfiguration.call(this, bucketName, plan.logging);
  }

  if (plan.website !== undefined) {
    await sendWebsiteConfiguration.call(this, bucketName, plan.website);
  }

  const accelerateConfig = properties['AccelerateConfiguration'] as
    | Record<string, unknown>
    | undefined;
  if (accelerateConfig) {
    await this.applyAccelerateConfiguration(bucketName, accelerateConfig);
  }

  // Keep each put named at its call (no table), so gen-nested-key-coverage can follow the item
  // array.
  const parsedAt =
    (parsed: ParsedConfigItem[]) =>
    (_config: Record<string, unknown>, index: number): ParsedConfigItem =>
      parsed[index];
  if (plan.metrics !== undefined) {
    const metricsConfigs = itemsOf('MetricsConfigurations');
    recordItemOutcome(
      'MetricsConfigurations',
      metricsConfigs,
      await putMetricsConfigurations(this, bucketName, metricsConfigs, parsedAt(plan.metrics))
    );
  }
  if (plan.analytics !== undefined) {
    const analyticsConfigs = itemsOf('AnalyticsConfigurations');
    recordItemOutcome(
      'AnalyticsConfigurations',
      analyticsConfigs,
      await putAnalyticsConfigurations(this, bucketName, analyticsConfigs, parsedAt(plan.analytics))
    );
  }
  if (plan.intelligentTiering !== undefined) {
    const itConfigs = itemsOf('IntelligentTieringConfigurations');
    recordItemOutcome(
      'IntelligentTieringConfigurations',
      itConfigs,
      await putIntelligentTieringConfigurations(
        this,
        bucketName,
        itConfigs,
        parsedAt(plan.intelligentTiering)
      )
    );
  }
  if (plan.inventory !== undefined) {
    const inventoryConfigs = itemsOf('InventoryConfigurations');
    recordItemOutcome(
      'InventoryConfigurations',
      inventoryConfigs,
      await putInventoryConfigurations(this, bucketName, inventoryConfigs, parsedAt(plan.inventory))
    );
  }

  if (plan.replication === null) overrides.set('ReplicationConfiguration', undefined);
  else if (plan.replication !== undefined) {
    await sendReplicationConfiguration.call(this, bucketName, plan.replication);
  }

  if (plan.objectLock === null) {
    overrides.set(
      'ObjectLockConfiguration',
      declaresBucketObjectLock(properties) ? { ObjectLockEnabled: 'Enabled' } : undefined
    );
  } else if (plan.objectLock !== undefined) {
    await sendObjectLockConfiguration.call(this, bucketName, plan.objectLock);
  }
  return overrides;
}
