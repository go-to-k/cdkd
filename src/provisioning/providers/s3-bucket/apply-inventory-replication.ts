/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import {
  INVENTORY_DEFAULT_ENABLED,
  INVENTORY_DEFAULT_INCLUDED_OBJECT_VERSIONS,
  INVENTORY_DESTINATION_DEFAULT_FORMAT,
  effectiveIntelligentTieringItem,
  effectiveInventoryItem,
} from './effective-items.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import {
  PutBucketIntelligentTieringConfigurationCommand,
  type PutBucketIntelligentTieringConfigurationCommandInput,
  PutBucketInventoryConfigurationCommand,
  type PutBucketInventoryConfigurationCommandInput,
  PutBucketReplicationCommand,
  type PutBucketReplicationCommandInput,
  PutObjectLockConfigurationCommand,
  type PutObjectLockConfigurationCommandInput,
} from '@aws-sdk/client-s3';
import { readSubstitutedConfigString, skipOnUnusableConfigString } from './apply-core.js';
import { resolveS3BucketDestination } from './apply-notification-analytics.js';
import type { ParsedConfigItem, PerItemApplyOutcome } from './shared.js';
import type { S3BucketProvider } from '../s3-bucket-provider.js';
import { refuseEmptyStruct } from './empty-structs.js';
import {
  coerceCfnBoolean,
  configBooleanRefusal,
  configStringRefusal,
  readConfigString,
  requireConfigArray,
  requireConfigObject,
  requireConfigString,
} from '../../config-shape.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

export async function applyIntelligentTieringConfigurations(
  this: S3BucketProvider,
  bucketName: string,
  configs: Array<Record<string, unknown>>,
  onUnusable?: (message: string) => void
): Promise<PerItemApplyOutcome> {
  return putIntelligentTieringConfigurations(this, bucketName, configs, (config) =>
    parseIntelligentTieringItem(config, onUnusable)
  );
}

export async function putIntelligentTieringConfigurations(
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
    const input = parsedAt(config, index);
    if (input === undefined) {
      skipped.push(index);
      continue;
    }
    throwIfDeadlineExpired();
    await provider.s3Client.send(
      new PutBucketIntelligentTieringConfigurationCommand({
        Bucket: bucketName,
        ...(input as Omit<PutBucketIntelligentTieringConfigurationCommandInput, 'Bucket'>),
      })
    );
    const sentItem = effectiveIntelligentTieringItem(config);
    if (sentItem !== config) substituted.set(index, sentItem);
  }
  provider.logger.debug(
    `Applied ${configs.length - skipped.length} intelligent tiering configuration(s) to bucket ` +
      `${provider.shown(bucketName)}`
  );
  return { skipped, substituted };
}

/** Must make no AWS calls: create()'s pre-flight runs it before CreateBucket. */
export function parseIntelligentTieringItem(
  config: Record<string, unknown>,
  onUnusable?: (message: string) => void
): ParsedConfigItem {
  const id = config['Id'] as string;
  // Malformed Status SKIPS the item: defaulting to Enabled would start moving objects into archive
  // tiers.
  if (
    skipOnUnusableConfigString(
      config,
      'Status',
      'Enabled',
      'AWS::S3::Bucket IntelligentTieringConfigurations[]',
      'Skipping this intelligent tiering configuration',
      onUnusable
    )
  ) {
    return undefined;
  }
  const tierings = config['Tierings'] as Array<Record<string, unknown>> | undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const itConfig: any = {
    Id: id,
    Status: readConfigString(
      config,
      'Status',
      'Enabled',
      'AWS::S3::Bucket IntelligentTieringConfigurations[]'
    ),
    Tierings: (tierings || []).map((t: Record<string, unknown>) => ({
      AccessTier: t['AccessTier'] as string,
      Days: t['Days'] as number,
    })),
  };

  const prefix = config['Prefix'] as string | undefined;
  const tagFilters = config['TagFilters'] as Array<{ Key: string; Value: string }> | undefined;
  if (
    tagFilters != null &&
    requireConfigArray(
      tagFilters,
      'AWS::S3::Bucket IntelligentTieringConfigurations[].TagFilters',
      { ...(onUnusable ? { onUnusable } : {}) }
    ) === undefined
  ) {
    return undefined;
  }
  const tagCount = tagFilters?.length ?? 0;
  if ((prefix ? 1 : 0) + tagCount > 1) {
    itConfig.Filter = { And: { Prefix: prefix, Tags: tagFilters } };
  } else if (prefix) {
    itConfig.Filter = { Prefix: prefix };
  } else if (tagFilters && tagFilters.length === 1) {
    itConfig.Filter = { Tag: tagFilters[0] };
  }

  return { Id: id, IntelligentTieringConfiguration: itConfig };
}

export async function applyInventoryConfigurations(
  this: S3BucketProvider,
  bucketName: string,
  configs: Array<Record<string, unknown>>,
  onUnusable?: (message: string) => void,
  maskSecrets: MaskerFn = (text) => text
): Promise<PerItemApplyOutcome> {
  return putInventoryConfigurations(this, bucketName, configs, (config) =>
    parseInventoryItem(config, onUnusable, maskSecrets)
  );
}

export async function putInventoryConfigurations(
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
      | Omit<PutBucketInventoryConfigurationCommandInput, 'Bucket'>
      | undefined;
    if (input === undefined) {
      skipped.push(index);
      continue;
    }
    throwIfDeadlineExpired();
    await provider.s3Client.send(
      new PutBucketInventoryConfigurationCommand({ Bucket: bucketName, ...input })
    );
    const destination = input.InventoryConfiguration?.Destination?.S3BucketDestination;
    const sentItem = effectiveInventoryItem(config, {
      frequency: input.InventoryConfiguration?.Schedule?.Frequency as string,
      ...(destination !== undefined ? { format: destination.Format as string } : {}),
    });
    if (sentItem !== config) substituted.set(index, sentItem);
  }
  provider.logger.debug(
    `Applied ${configs.length - skipped.length} inventory configuration(s) to bucket ${provider.shown(bucketName)}`
  );
  return { skipped, substituted };
}

export function parseInventoryItem(
  config: Record<string, unknown>,
  onUnusable: ((message: string) => void) | undefined,
  maskSecrets: MaskerFn
): ParsedConfigItem {
  const id = config['Id'] as string;
  if (
    skipOnUnusableConfigString(
      config,
      'IncludedObjectVersions',
      'All',
      'AWS::S3::Bucket InventoryConfigurations[]',
      'Skipping this inventory configuration',
      onUnusable
    )
  ) {
    return undefined;
  }
  // Malformed Enabled SKIPS the item: defaulting to true could enable a report the template meant
  // to disable.
  const enabledRefusal = configBooleanRefusal(
    config,
    'Enabled',
    'AWS::S3::Bucket InventoryConfigurations[]'
  );
  if (enabledRefusal !== undefined) {
    if (!onUnusable) {
      throw new Error(
        `${enabledRefusal}. Omit the field entirely to use the default (${INVENTORY_DEFAULT_ENABLED})`
      );
    }
    onUnusable(
      `${enabledRefusal}. Skipping this inventory configuration: defaulting to ` +
        `${INVENTORY_DEFAULT_ENABLED} would ENABLE an inventory report the template may have ` +
        `been disabling; the same value is REFUSED on a template-path create`
    );
    return undefined;
  }
  const inventoryDestPath = 'AWS::S3::Bucket InventoryConfigurations[].Destination';
  const rawDest = config['Destination'];
  const s3Dest = resolveS3BucketDestination(rawDest, inventoryDestPath, onUnusable, maskSecrets);
  if (s3Dest === undefined && rawDest != null) {
    return undefined;
  }

  // ScheduleFrequency is the only CFn spelling: if malformed with no Schedule fallback, skip;
  // never default to Weekly.
  const scheduleFrequencyRefusal = onUnusable
    ? configStringRefusal(
        config,
        'ScheduleFrequency',
        'Weekly',
        'AWS::S3::Bucket InventoryConfigurations[]'
      )
    : undefined;
  if (scheduleFrequencyRefusal !== undefined && config['Schedule'] == null) {
    onUnusable?.(
      `${scheduleFrequencyRefusal}. Skipping this inventory configuration: there is no ` +
        `Schedule.Frequency to fall back to, and defaulting to Weekly would silently ` +
        `re-cadence a live inventory report; the same value is REFUSED on a template-path ` +
        `create`
    );
    return undefined;
  }
  if (scheduleFrequencyRefusal !== undefined) {
    onUnusable?.(
      `${scheduleFrequencyRefusal}. Falling back to Schedule.Frequency; the same value is ` +
        `REFUSED on a template-path create`
    );
  }
  const useScheduleFrequency =
    config['ScheduleFrequency'] !== undefined && scheduleFrequencyRefusal === undefined;
  if (
    !useScheduleFrequency &&
    skipOnUnusableConfigString(
      config['Schedule'],
      'Frequency',
      'Weekly',
      'AWS::S3::Bucket InventoryConfigurations[].Schedule',
      'Skipping this inventory configuration',
      onUnusable
    )
  ) {
    return undefined;
  }
  const frequency = useScheduleFrequency
    ? requireConfigString(
        config['ScheduleFrequency'],
        'Weekly',
        'AWS::S3::Bucket InventoryConfigurations[].ScheduleFrequency'
      )
    : readConfigString(
        config['Schedule'],
        'Frequency',
        'Weekly',
        'AWS::S3::Bucket InventoryConfigurations[].Schedule'
      );

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const inventoryConfig: any = {
    Id: id,
    IsEnabled: coerceCfnBoolean(config['Enabled']) ?? INVENTORY_DEFAULT_ENABLED,
    IncludedObjectVersions: readConfigString(
      config,
      'IncludedObjectVersions',
      INVENTORY_DEFAULT_INCLUDED_OBJECT_VERSIONS,
      'AWS::S3::Bucket InventoryConfigurations[]'
    ),
    Schedule: {
      Frequency: frequency,
    },
    Destination: {
      S3BucketDestination: s3Dest
        ? {
            Bucket: s3Dest['BucketArn'] as string,
            AccountId: s3Dest['BucketAccountId'] as string | undefined,
            Format: readSubstitutedConfigString(
              s3Dest,
              'Format',
              INVENTORY_DESTINATION_DEFAULT_FORMAT,
              inventoryDestPath,
              { ...(onUnusable ? { onUnusable } : {}) }
            ),
            Prefix: s3Dest['Prefix'] as string | undefined,
          }
        : undefined,
    },
    OptionalFields: config['OptionalFields'] as string[] | undefined,
    Filter: config['Prefix'] ? { Prefix: config['Prefix'] as string } : undefined,
  };

  return { Id: id, InventoryConfiguration: inventoryConfig };
}

export function buildReplicationDestination(
  dest: Record<string, unknown>
): Record<string, unknown> {
  const sdkDest: Record<string, unknown> = {
    Bucket: dest['Bucket'] as string,
    Account: dest['Account'] as string | undefined,
    StorageClass: dest['StorageClass'] as string | undefined,
  };

  // Gates are `!= null` so falsy malformed values are not skipped; empty sub-blocks are omitted
  // because AWS rejects them.
  const acl = dest['AccessControlTranslation'] as Record<string, unknown> | undefined;
  if (acl != null && acl['Owner'] !== undefined) {
    sdkDest['AccessControlTranslation'] = { Owner: acl['Owner'] as string };
  }

  const encryption = dest['EncryptionConfiguration'] as Record<string, unknown> | undefined;
  if (encryption != null && encryption['ReplicaKmsKeyID'] !== undefined) {
    sdkDest['EncryptionConfiguration'] = {
      ReplicaKmsKeyID: encryption['ReplicaKmsKeyID'] as string,
    };
  }

  const replicationTime = dest['ReplicationTime'] as Record<string, unknown> | undefined;
  if (replicationTime != null) {
    const time = replicationTime['Time'] as Record<string, unknown> | undefined;
    const rt: Record<string, unknown> = {};
    if (replicationTime['Status'] !== undefined) rt['Status'] = replicationTime['Status'];
    if (time != null && time['Minutes'] !== undefined) {
      rt['Time'] = { Minutes: time['Minutes'] as number };
    }
    if (Object.keys(rt).length > 0) sdkDest['ReplicationTime'] = rt;
  }

  const metrics = dest['Metrics'] as Record<string, unknown> | undefined;
  if (metrics != null) {
    const threshold = metrics['EventThreshold'] as Record<string, unknown> | undefined;
    const m: Record<string, unknown> = {};
    if (metrics['Status'] !== undefined) m['Status'] = metrics['Status'];
    if (threshold != null && threshold['Minutes'] !== undefined) {
      m['EventThreshold'] = { Minutes: threshold['Minutes'] as number };
    }
    if (Object.keys(m).length > 0) sdkDest['Metrics'] = m;
  }

  return sdkDest;
}

export type ReplicationInput = 'template' | 'readback';

export async function applyReplicationConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  replConfig: Record<string, unknown>,
  input: ReplicationInput,
  onUnusable?: (message: string) => void
): Promise<boolean> {
  const parsed = parseReplicationConfiguration(replConfig, input, onUnusable);
  if (parsed === undefined) return false;
  await sendReplicationConfiguration.call(this, bucketName, parsed);
  return true;
}

export function parseReplicationConfiguration(
  replConfig: Record<string, unknown>,
  input: ReplicationInput,
  onUnusable?: (message: string) => void
): ParsedReplicationConfiguration | undefined {
  const rules = replConfig['Rules'] as Array<Record<string, unknown>> | undefined;
  // A non-object Filter would become {} (replicate ALL). Skip the whole Put: it replaces every
  // rule at once.
  for (const [index, rule] of (rules || []).entries()) {
    // S3 refuses an empty SourceSelectionCriteria; dropping it instead resets the rule's criteria.
    refuseEmptyStruct(
      'ReplicationConfiguration.Rules[].SourceSelectionCriteria',
      rule['SourceSelectionCriteria'],
      `ReplicationConfiguration.Rules[${index}].SourceSelectionCriteria`,
      onUnusable
    );
    const rawFilter = rule['Filter'];
    if (
      rawFilter != null &&
      requireConfigObject(rawFilter, 'AWS::S3::Bucket ReplicationConfiguration.Rules[].Filter', {
        ...(onUnusable ? { onUnusable } : {}),
      }) === undefined
    ) {
      return undefined;
    }
    // Malformed Status skips the whole Put: defaulting to Enabled would start replicating a rule.
    if (
      skipOnUnusableConfigString(
        rule,
        'Status',
        'Enabled',
        'AWS::S3::Bucket ReplicationConfiguration.Rules[]',
        'Leaving the whole replication configuration unapplied here',
        onUnusable
      )
    ) {
      return undefined;
    }
  }
  return {
    ReplicationConfiguration: {
      Role: replConfig['Role'] as string,
      Rules: (rules || []).map((rule) => {
        const dest = rule['Destination'] as Record<string, unknown>;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const sdkRule: any = {
          ID: rule['Id'] as string | undefined,
          Status: readConfigString(
            rule,
            'Status',
            'Enabled',
            'AWS::S3::Bucket ReplicationConfiguration.Rules[]'
          ),
          Priority: rule['Priority'] as number | undefined,
          Destination: buildReplicationDestination(dest),
        };

        const criteria = rule['SourceSelectionCriteria'] as Record<string, unknown> | undefined;
        if (criteria != null) {
          const sdkCriteria: Record<string, unknown> = {};
          const replicaMods = criteria['ReplicaModifications'] as
            | Record<string, unknown>
            | undefined;
          if (replicaMods != null && replicaMods['Status'] !== undefined) {
            sdkCriteria['ReplicaModifications'] = {
              Status: replicaMods['Status'] as string,
            };
          }
          const sseKms = criteria['SseKmsEncryptedObjects'] as Record<string, unknown> | undefined;
          if (sseKms != null && sseKms['Status'] !== undefined) {
            sdkCriteria['SseKmsEncryptedObjects'] = {
              Status: sseKms['Status'] as string,
            };
          }
          if (Object.keys(sdkCriteria).length > 0) {
            sdkRule['SourceSelectionCriteria'] = sdkCriteria;
          }
        }

        // S3 requires either a V2 Filter (even {}) or a legacy Prefix ('' matches all keys).
        const dmr = rule['DeleteMarkerReplication'] as Record<string, unknown> | undefined;
        const filter = rule['Filter'] as Record<string, unknown> | undefined;
        if (filter != null) {
          const and = filter['And'] as Record<string, unknown> | undefined;
          const prefix = filter['Prefix'] as string | undefined;
          const tagFilter = filter['TagFilter'] as { Key: string; Value: string } | undefined;
          if (and) {
            const andPrefix = and['Prefix'] as string | undefined;
            const andTags = and['TagFilters'] as Array<{ Key: string; Value: string }> | undefined;
            const sdkAnd: Record<string, unknown> = {};
            if (andPrefix !== undefined) sdkAnd['Prefix'] = andPrefix;
            if (andTags !== undefined) sdkAnd['Tags'] = andTags;
            sdkRule['Filter'] = { And: sdkAnd };
          } else if (prefix !== undefined && tagFilter) {
            sdkRule['Filter'] = { And: { Prefix: prefix, Tags: [tagFilter] } };
          } else if (prefix !== undefined) {
            sdkRule['Filter'] = { Prefix: prefix };
          } else if (tagFilter) {
            sdkRule['Filter'] = { Tag: tagFilter };
          } else {
            sdkRule['Filter'] = {};
          }
        } else if (rule['Prefix'] !== undefined) {
          sdkRule['Prefix'] = rule['Prefix'] as string;
        } else if (filter === undefined) {
          if (rule['Priority'] === undefined && dmr === undefined) {
            sdkRule['Prefix'] = '';
          } else if (
            input === 'readback' &&
            Number.isInteger(rule['Priority']) &&
            (dmr?.['Status'] === 'Enabled' || dmr?.['Status'] === 'Disabled')
          ) {
            // readReplication omits an empty Filter. A V2 template must declare it explicitly.
            sdkRule['Filter'] = {};
          }
        }

        if (dmr) {
          sdkRule['DeleteMarkerReplication'] = {
            Status: dmr['Status'] as string,
          };
        }

        return sdkRule;
      }),
    },
  };
}

export type ParsedReplicationConfiguration = Omit<PutBucketReplicationCommandInput, 'Bucket'>;

export async function sendReplicationConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  parsed: ParsedReplicationConfiguration
): Promise<void> {
  await this.s3Client.send(new PutBucketReplicationCommand({ Bucket: bucketName, ...parsed }));
  this.logger.debug(`Applied replication configuration to bucket ${this.shown(bucketName)}`);
}

export async function applyObjectLockConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  config: Record<string, unknown>,
  onUnusable?: (message: string) => void
): Promise<boolean> {
  const parsed = parseObjectLockConfiguration(config, onUnusable);
  if (parsed === undefined) return false;
  await sendObjectLockConfiguration.call(this, bucketName, parsed);
  return true;
}

export function parseObjectLockConfiguration(
  config: Record<string, unknown>,
  onUnusable?: (message: string) => void
): ParsedObjectLockConfiguration | undefined {
  // An empty ObjectLockConfiguration or Rule would send a Put that REMOVES the default retention,
  // so refuse it.
  // cfn-verdict: s3-bucket-empty-object-lock (dated in scripts/cfn-verdicts.ts, #8006)
  refuseEmptyStruct('ObjectLockConfiguration', config, 'ObjectLockConfiguration', onUnusable);
  const rule = config['Rule'] as Record<string, unknown> | undefined;
  refuseEmptyStruct(
    'ObjectLockConfiguration.Rule',
    rule,
    'ObjectLockConfiguration.Rule',
    onUnusable
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const objectLockConfig: any = {
    ObjectLockEnabled: 'Enabled',
  };
  if (rule) {
    const retention = rule['DefaultRetention'] as Record<string, unknown> | undefined;
    if (retention) {
      // A malformed DefaultEventHold would be sent as {}. Skip the whole Put: it replaces the
      // rule, so omitting the hold weakens it.
      const declaredHold = retention['DefaultEventHold'];
      let eventHold: Record<string, unknown> | undefined;
      if (declaredHold != null) {
        const path =
          'AWS::S3::Bucket ObjectLockConfiguration.Rule.DefaultRetention.DefaultEventHold';
        eventHold = onUnusable
          ? requireConfigObject(declaredHold, path, { onUnusable })
          : requireConfigObject(declaredHold, path);
        if (eventHold === undefined) {
          return undefined;
        }
        // S3 accepts an empty DefaultEventHold and drops the hold; CloudFormation's request is
        // refused (MalformedXML).
        refuseEmptyStruct(
          'ObjectLockConfiguration.Rule.DefaultRetention.DefaultEventHold',
          eventHold,
          'ObjectLockConfiguration.Rule.DefaultRetention.DefaultEventHold',
          onUnusable
        );
      }
      objectLockConfig.Rule = {
        DefaultRetention: {
          Mode: retention['Mode'] as string | undefined,
          Days: retention['Days'] as number | undefined,
          Years: retention['Years'] as number | undefined,
          DefaultEventHold: eventHold
            ? {
                Days: eventHold['Days'] as number | undefined,
                Years: eventHold['Years'] as number | undefined,
              }
            : undefined,
        },
      };
    }
  }
  return { ObjectLockConfiguration: objectLockConfig };
}

export type ParsedObjectLockConfiguration = Omit<PutObjectLockConfigurationCommandInput, 'Bucket'>;

export async function sendObjectLockConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  parsed: ParsedObjectLockConfiguration
): Promise<void> {
  await this.s3Client.send(
    new PutObjectLockConfigurationCommand({ Bucket: bucketName, ...parsed })
  );
  this.logger.debug(`Applied object lock configuration to bucket ${this.shown(bucketName)}`);
}
