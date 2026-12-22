/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import {
  ANALYTICS_DEFAULT_OUTPUT_SCHEMA_VERSION,
  EVENTBRIDGE_CONFIG_PATH,
  EVENTBRIDGE_DEFAULT_ENABLED,
  INVENTORY_DESTINATION_DEFAULT_FORMAT,
  effectiveAnalyticsItem,
  eventBridgeEnabledOf,
} from './effective-items.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import {
  type ParsedConfigItem,
  type PerItemApplyOutcome,
  describeValue,
  isPlainObject,
} from './shared.js';
import {
  PutBucketAnalyticsConfigurationCommand,
  type PutBucketAnalyticsConfigurationCommandInput,
  PutBucketMetricsConfigurationCommand,
  type PutBucketMetricsConfigurationCommandInput,
  PutBucketNotificationConfigurationCommand,
  type PutBucketNotificationConfigurationCommandInput,
} from '@aws-sdk/client-s3';
import { readSubstitutedConfigString } from './apply-core.js';
import type { S3BucketProvider } from '../s3-bucket-provider.js';
import {
  configBooleanRefusal,
  requireConfigArray,
  requireConfigObject,
} from '../../config-shape.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

export async function applyNotificationConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  notifConfig: Record<string, unknown> | undefined,
  onUnusable?: (message: string) => void
): Promise<boolean> {
  const parsed = parseNotificationConfiguration(notifConfig, onUnusable);
  if (parsed === undefined) return false;
  await sendNotificationConfiguration.call(this, bucketName, parsed);
  return true;
}

export function parseNotificationConfiguration(
  notifConfig: Record<string, unknown> | undefined,
  onUnusable?: (message: string) => void
): ParsedNotificationConfiguration | undefined {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cfg: any = {};

  if (notifConfig) {
    const topics = notifConfig['TopicConfigurations'] as Array<Record<string, unknown>> | undefined;
    if (topics && Array.isArray(topics) && topics.length > 0) {
      cfg.TopicConfigurations = topics.map((t) => ({
        Id: t['Id'] as string | undefined,
        TopicArn: t['Topic'] as string,
        Events: t['Event'] !== undefined ? [t['Event'] as string] : (t['Events'] as string[]),
        Filter: cfnNotifFilterToSdk(t['Filter']),
      }));
    }
    const queues = notifConfig['QueueConfigurations'] as Array<Record<string, unknown>> | undefined;
    if (queues && Array.isArray(queues) && queues.length > 0) {
      cfg.QueueConfigurations = queues.map((q) => ({
        Id: q['Id'] as string | undefined,
        QueueArn: q['Queue'] as string,
        Events: q['Event'] !== undefined ? [q['Event'] as string] : (q['Events'] as string[]),
        Filter: cfnNotifFilterToSdk(q['Filter']),
      }));
    }
    const lambdas = notifConfig['LambdaConfigurations'] as
      | Array<Record<string, unknown>>
      | undefined;
    if (lambdas && Array.isArray(lambdas) && lambdas.length > 0) {
      cfg.LambdaFunctionConfigurations = lambdas.map((l) => ({
        Id: l['Id'] as string | undefined,
        LambdaFunctionArn: l['Function'] as string,
        Events: l['Event'] !== undefined ? [l['Event'] as string] : (l['Events'] as string[]),
        Filter: cfnNotifFilterToSdk(l['Filter']),
      }));
    }
    const eb = notifConfig['EventBridgeConfiguration'];
    // SDK EventBridge is presence-only. An unreadable EventBridgeEnabled must not enable it; skip
    // the whole full-replace Put.
    if (eb != null) {
      const ebRefusal = configBooleanRefusal(eb, 'EventBridgeEnabled', EVENTBRIDGE_CONFIG_PATH);
      if (ebRefusal !== undefined) {
        if (!onUnusable) {
          throw new Error(
            `${ebRefusal}. Omit the block entirely to leave EventBridge delivery disabled`
          );
        }
        onUnusable(
          `${ebRefusal}. Leaving the whole notification configuration unapplied here: ` +
            `PutBucketNotificationConfiguration is a full replace, and treating an unreadable ` +
            `value as ${EVENTBRIDGE_DEFAULT_ENABLED} would ENABLE EventBridge delivery the ` +
            `template may have been disabling; the same value is REFUSED on a template-path create`
        );
        return undefined;
      }
      if (eventBridgeEnabledOf(eb)) cfg.EventBridgeConfiguration = {};
    }
  }
  return { NotificationConfiguration: cfg };
}

export type ParsedNotificationConfiguration = Omit<
  PutBucketNotificationConfigurationCommandInput,
  'Bucket'
>;

export async function sendNotificationConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  parsed: ParsedNotificationConfiguration
): Promise<void> {
  await this.s3Client.send(
    new PutBucketNotificationConfigurationCommand({ Bucket: bucketName, ...parsed })
  );
  this.logger.debug(`Applied notification configuration to bucket ${this.shown(bucketName)}`);
}

export function cfnNotifFilterToSdk(
  filter: unknown
): { Key: { FilterRules: Array<{ Name: string; Value: string }> } } | undefined {
  if (!filter || typeof filter !== 'object') return undefined;
  const f = filter as Record<string, unknown>;
  const s3Key = f['S3Key'] as Record<string, unknown> | undefined;
  if (!s3Key) return undefined;
  const rules = s3Key['Rules'] as Array<{ Name?: string; Value?: string }> | undefined;
  if (!rules || !Array.isArray(rules) || rules.length === 0) return undefined;
  return {
    Key: {
      FilterRules: rules
        .filter((r) => r.Name !== undefined && r.Value !== undefined)
        .map((r) => ({ Name: r.Name as string, Value: r.Value as string })),
    },
  };
}

export async function applyMetricsConfigurations(
  this: S3BucketProvider,
  bucketName: string,
  configs: Array<Record<string, unknown>>,
  onUnusable?: (message: string) => void
): Promise<PerItemApplyOutcome> {
  return putMetricsConfigurations(this, bucketName, configs, (config) =>
    parseMetricsItem(config, onUnusable)
  );
}

export async function putMetricsConfigurations(
  provider: S3BucketProvider,
  bucketName: string,
  configs: Array<Record<string, unknown>>,
  parsedAt: (config: Record<string, unknown>, index: number) => ParsedConfigItem
): Promise<PerItemApplyOutcome> {
  const skipped: number[] = [];
  let index = -1;
  for (const config of configs) {
    throwIfDeadlineExpired();
    index += 1;
    const input = parsedAt(config, index);
    if (input === undefined) {
      skipped.push(index);
      continue;
    }
    throwIfDeadlineExpired();
    await provider.s3Client.send(
      new PutBucketMetricsConfigurationCommand({
        Bucket: bucketName,
        ...(input as Omit<PutBucketMetricsConfigurationCommandInput, 'Bucket'>),
      })
    );
  }
  provider.logger.debug(
    `Applied ${configs.length - skipped.length} metrics configuration(s) to bucket ${provider.shown(bucketName)}`
  );
  return { skipped, substituted: new Map() };
}

export function parseMetricsItem(
  config: Record<string, unknown>,
  onUnusable?: (message: string) => void
): ParsedConfigItem {
  {
    const id = config['Id'] as string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const metricsConfig: any = {
      Id: id,
    };
    const prefix = config['Prefix'] as string | undefined;
    const accessPointArn = config['AccessPointArn'] as string | undefined;
    const tagFilters = config['TagFilters'] as Array<{ Key: string; Value: string }> | undefined;
    if (
      tagFilters != null &&
      requireConfigArray(tagFilters, 'AWS::S3::Bucket MetricsConfigurations[].TagFilters', {
        ...(onUnusable ? { onUnusable } : {}),
      }) === undefined
    ) {
      return undefined;
    }
    const tagCount = tagFilters?.length ?? 0;
    const predicateCount = (prefix ? 1 : 0) + tagCount + (accessPointArn ? 1 : 0);
    if (predicateCount > 1) {
      metricsConfig.Filter = {
        And: {
          Prefix: prefix,
          Tags: tagCount > 0 ? tagFilters : undefined,
          AccessPointArn: accessPointArn,
        },
      };
    } else if (prefix) {
      metricsConfig.Filter = { Prefix: prefix };
    } else if (tagFilters && tagFilters.length === 1) {
      metricsConfig.Filter = { Tag: tagFilters[0] };
    } else if (accessPointArn) {
      metricsConfig.Filter = { AccessPointArn: accessPointArn };
    }
    return { Id: id, MetricsConfiguration: metricsConfig };
  }
}

export function resolveS3BucketDestination(
  dest: unknown,
  destinationPath: string,
  onUnusable?: (message: string) => void,
  maskSecrets: MaskerFn = (text) => text
): Record<string, unknown> | undefined {
  const drop = (message: string): undefined => {
    if (onUnusable) {
      onUnusable(
        `${message}. Leaving this configuration unchanged; the same value is REFUSED ` +
          `on a template-path create`
      );
      return undefined;
    }
    throw new Error(message);
  };

  if (dest === undefined || dest === null) {
    return undefined;
  }

  if (!isPlainObject(dest)) {
    return drop(
      `${destinationPath} must be an object (got ${describeValue(dest, maskSecrets)}) — check for an ` +
        `unresolved intrinsic or a mis-nested template value; the destination would ` +
        `otherwise be dropped from the request with no error`
    );
  }

  if (!dest['BucketArn']) {
    return drop(
      `${destinationPath} has no destination bucket (BucketArn) ` +
        `(got ${describeValue(dest, maskSecrets)}) — the request would be ` +
        `rejected by S3, or silently carry no destination`
    );
  }

  return dest;
}

export async function applyAnalyticsConfigurations(
  this: S3BucketProvider,
  bucketName: string,
  configs: Array<Record<string, unknown>>,
  onUnusable?: (message: string) => void,
  maskSecrets: MaskerFn = (text) => text
): Promise<PerItemApplyOutcome> {
  return putAnalyticsConfigurations(this, bucketName, configs, (config) =>
    parseAnalyticsItem(config, onUnusable, maskSecrets)
  );
}

export async function putAnalyticsConfigurations(
  provider: S3BucketProvider,
  bucketName: string,
  configs: Array<Record<string, unknown>>,
  parsedAt: (config: Record<string, unknown>, index: number) => ParsedConfigItem
): Promise<PerItemApplyOutcome> {
  const skipped: number[] = [];
  const substituted = new Map<number, Record<string, unknown>>();
  let index = -1;
  for (const config of configs) {
    throwIfDeadlineExpired();
    index += 1;
    const input = parsedAt(config, index) as
      | Omit<PutBucketAnalyticsConfigurationCommandInput, 'Bucket'>
      | undefined;
    if (input === undefined) {
      skipped.push(index);
      continue;
    }
    throwIfDeadlineExpired();
    await provider.s3Client.send(
      new PutBucketAnalyticsConfigurationCommand({ Bucket: bucketName, ...input })
    );
    // Record only after the Put succeeds, and record the values as SENT.
    const dataExport = input.AnalyticsConfiguration?.StorageClassAnalysis?.DataExport;
    const destination = dataExport?.Destination?.S3BucketDestination;
    const sentItem = effectiveAnalyticsItem(config, {
      ...(dataExport !== undefined
        ? { outputSchemaVersion: dataExport.OutputSchemaVersion as string }
        : {}),
      ...(destination !== undefined ? { format: destination.Format as string } : {}),
    });
    if (sentItem !== config) substituted.set(index, sentItem);
  }
  provider.logger.debug(
    `Applied ${configs.length - skipped.length} analytics configuration(s) to bucket ${provider.shown(bucketName)}`
  );
  return { skipped, substituted };
}

export function parseAnalyticsItem(
  config: Record<string, unknown>,
  onUnusable: ((message: string) => void) | undefined,
  maskSecrets: MaskerFn
): ParsedConfigItem {
  const id = config['Id'] as string;
  const rawStorageClassAnalysis = config['StorageClassAnalysis'];
  if (
    rawStorageClassAnalysis != null &&
    requireConfigObject(
      rawStorageClassAnalysis,
      'AWS::S3::Bucket AnalyticsConfigurations[].StorageClassAnalysis',
      { ...(onUnusable ? { onUnusable } : {}) }
    ) === undefined
  ) {
    return undefined;
  }
  const storageClassAnalysis = rawStorageClassAnalysis as Record<string, unknown> | undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const analyticsConfig: any = {
    Id: id,
    StorageClassAnalysis: {},
  };

  const prefix = config['Prefix'] as string | undefined;
  const tagFilters = config['TagFilters'] as Array<{ Key: string; Value: string }> | undefined;
  if (
    tagFilters != null &&
    requireConfigArray(tagFilters, 'AWS::S3::Bucket AnalyticsConfigurations[].TagFilters', {
      ...(onUnusable ? { onUnusable } : {}),
    }) === undefined
  ) {
    return undefined;
  }
  const tagCount = tagFilters?.length ?? 0;
  if ((prefix ? 1 : 0) + tagCount > 1) {
    analyticsConfig.Filter = { And: { Prefix: prefix, Tags: tagFilters } };
  } else if (prefix) {
    analyticsConfig.Filter = { Prefix: prefix };
  } else if (tagFilters && tagFilters.length === 1) {
    analyticsConfig.Filter = { Tag: tagFilters[0] };
  }

  if (storageClassAnalysis?.['DataExport'] != null) {
    const rawDataExport = storageClassAnalysis['DataExport'];
    if (
      requireConfigObject(
        rawDataExport,
        'AWS::S3::Bucket AnalyticsConfigurations[].StorageClassAnalysis.DataExport',
        { ...(onUnusable ? { onUnusable } : {}) }
      ) === undefined
    ) {
      return undefined;
    }
    const dataExport = rawDataExport as Record<string, unknown>;
    const analyticsDestPath =
      'AWS::S3::Bucket AnalyticsConfigurations[].StorageClassAnalysis.DataExport.Destination';
    const rawDest = dataExport['Destination'];
    const s3Dest = resolveS3BucketDestination(rawDest, analyticsDestPath, onUnusable, maskSecrets);
    if (s3Dest === undefined && rawDest != null) {
      return undefined;
    }
    analyticsConfig.StorageClassAnalysis = {
      DataExport: {
        // V_1 is the only schema version, so the fallback is safe; record it even when omitted,
        // since readback always emits it.
        OutputSchemaVersion: readSubstitutedConfigString(
          dataExport,
          'OutputSchemaVersion',
          ANALYTICS_DEFAULT_OUTPUT_SCHEMA_VERSION,
          'AWS::S3::Bucket AnalyticsConfigurations[].StorageClassAnalysis.DataExport',
          { ...(onUnusable ? { onUnusable } : {}) }
        ),
        Destination: s3Dest
          ? {
              S3BucketDestination: {
                Bucket: s3Dest['BucketArn'] as string,
                BucketAccountId: s3Dest['BucketAccountId'] as string | undefined,
                Format: readSubstitutedConfigString(
                  s3Dest,
                  'Format',
                  INVENTORY_DESTINATION_DEFAULT_FORMAT,
                  analyticsDestPath,
                  { ...(onUnusable ? { onUnusable } : {}) }
                ),
                Prefix: s3Dest['Prefix'] as string | undefined,
              },
            }
          : undefined,
      },
    };
  }

  return { Id: id, AnalyticsConfiguration: analyticsConfig };
}
