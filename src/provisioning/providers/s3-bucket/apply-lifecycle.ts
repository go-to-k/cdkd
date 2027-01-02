/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import {
  LIFECYCLE_DEFAULT_STATUS,
  LIFECYCLE_FILTER_PATH,
  LIFECYCLE_RULE_PATH,
  LIFECYCLE_TAG_FILTERS_PATH,
  lifecycleRuleScope,
  lifecycleUsesFilterForm,
} from './lifecycle-fold.js';
import {
  PutBucketAccelerateConfigurationCommand,
  PutBucketEncryptionCommand,
  type PutBucketEncryptionCommandInput,
  PutBucketLifecycleConfigurationCommand,
  type PutBucketLifecycleConfigurationCommandInput,
  PutBucketLoggingCommand,
  type PutBucketLoggingCommandInput,
  PutBucketWebsiteCommand,
  type PutBucketWebsiteCommandInput,
  PutPublicAccessBlockCommand,
  type TransitionDefaultMinimumObjectSize,
} from '@aws-sdk/client-s3';
import { skipOnUnusableConfigString } from './apply-core.js';
import type { S3BucketProvider } from '../s3-bucket-provider.js';
import {
  coerceCfnBoolean,
  configStringRefusal,
  readConfigString,
  requireConfigArray,
  requireConfigObject,
} from '../../config-shape.js';
import {
  coerceCfnNumber,
  isPlainObject,
  mergeLegacySingular,
  shownLifecycleRuleId,
} from './shared.js';
import { maskDeep } from '../../masked-retry-logger.js';
import { recordLifecycleWrite } from './lifecycle-baseline.js';
import { isNonObjectStruct, refuseEmptyStruct } from './empty-structs.js';
import {
  blankLoggingDestinationRefusal,
  type LoggingReadOptions,
  loggingLogsToItself,
} from './logging-destination.js';
import { parseCfnTimestamp } from '../../../utils/cfn-timestamp.js';
import { withoutRefusedEmptyLists } from '../../refused-empty-lists.js';

export async function applyLifecycleConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  lifecycleConfig: {
    Rules: Array<Record<string, unknown>>;
    TransitionDefaultMinimumObjectSize?: unknown;
  },
  onUnusable?: (message: string) => void
): Promise<boolean> {
  const parsed = parseLifecycleConfiguration(lifecycleConfig, onUnusable, (warning) =>
    warning(this, bucketName)
  );
  if (parsed === undefined) return false;
  await sendLifecycleConfiguration.call(this, bucketName, parsed);
  return true;
}

export type ParsedLifecycleConfiguration = Omit<
  PutBucketLifecycleConfigurationCommandInput,
  'Bucket'
>;

export type LifecycleWarning = (provider: S3BucketProvider, bucketName: string) => void;

export function parseLifecycleConfiguration(
  lifecycleConfig: {
    Rules: Array<Record<string, unknown>>;
    TransitionDefaultMinimumObjectSize?: unknown;
  },
  onUnusable: ((message: string) => void) | undefined,
  warn: (warning: LifecycleWarning) => void
): ParsedLifecycleConfiguration | undefined {
  // Skip the whole Put on a malformed container: it replaces every rule, and a lost scope applies
  // a rule to the WHOLE bucket.
  for (const rule of lifecycleConfig.Rules) {
    const rawFilter = rule['Filter'];
    if (
      rawFilter != null &&
      requireConfigObject(rawFilter, LIFECYCLE_FILTER_PATH, {
        ...(onUnusable ? { onUnusable } : {}),
      }) === undefined
    ) {
      return undefined;
    }
    const filter = rawFilter as Record<string, unknown> | undefined;
    const rawTagFilters = filter?.['TagFilters'] ?? rule['TagFilters'];
    if (rawTagFilters != null) {
      const validated = requireConfigArray(rawTagFilters, LIFECYCLE_TAG_FILTERS_PATH, {
        ...(onUnusable ? { onUnusable } : {}),
      });
      if (validated === undefined) return undefined;
    }
    // Malformed Status skips the whole Put: defaulting to Enabled could start deleting objects.
    if (
      skipOnUnusableConfigString(
        rule,
        'Status',
        LIFECYCLE_DEFAULT_STATUS,
        LIFECYCLE_RULE_PATH,
        'Leaving the whole lifecycle configuration unapplied here',
        onUnusable
      )
    ) {
      return undefined;
    }
  }
  // S3 forbids mixing V1 and V2 rules; effectiveLifecycleConfiguration must decide the form with
  // these same functions.
  const useFilterForm = lifecycleUsesFilterForm(lifecycleConfig.Rules);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rules = lifecycleConfig.Rules.map((rule): any => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sdkRule: any = {
      ID: rule['Id'] as string | undefined,
      Status: readConfigString(rule, 'Status', LIFECYCLE_DEFAULT_STATUS, LIFECYCLE_RULE_PATH),
      Prefix: useFilterForm ? undefined : (rule['Prefix'] as string | undefined),
    };

    const expiration = rule['ExpirationInDays'] || rule['ExpirationDate'] || rule['Expiration'];
    if (typeof expiration === 'number') {
      sdkRule.Expiration = { Days: expiration };
    } else if (typeof expiration === 'string') {
      sdkRule.Expiration = { Date: parseCfnTimestamp(expiration) };
    } else if (expiration && typeof expiration === 'object') {
      const exp = expiration as Record<string, unknown>;
      sdkRule.Expiration = {
        Days: exp['Days'] as number | undefined,
        Date: exp['Date'] ? parseCfnTimestamp(exp['Date'] as string) : undefined,
        ExpiredObjectDeleteMarker: exp['ExpiredObjectDeleteMarker'] as boolean | undefined,
      };
    }
    // S3 rejects ExpiredObjectDeleteMarker with Days/Date and action-less rules: check Days/Date,
    // not Expiration's existence; only true engages.
    const ruleLevelDeleteMarker = coerceCfnBoolean(rule['ExpiredObjectDeleteMarker']);
    if (ruleLevelDeleteMarker === true) {
      const exp = sdkRule.Expiration as Record<string, unknown> | undefined;
      const hasDaysOrDate = exp?.['Days'] !== undefined || exp?.['Date'] !== undefined;
      if (!hasDaysOrDate) {
        sdkRule.Expiration = { ExpiredObjectDeleteMarker: true };
      } else {
        warn((provider, bucketName) =>
          provider.logger.warn(
            `Lifecycle rule ${shownLifecycleRuleId(maskDeep(rule['Id'], provider.shownMask))} on ${provider.shown(bucketName)} sets ` +
              `ExpiredObjectDeleteMarker alongside an expiration Days/Date; S3 forbids ` +
              `combining them, so the delete-marker cleanup was not applied.`
          )
        );
      }
    }

    const nve = isPlainObject(rule['NoncurrentVersionExpiration'])
      ? rule['NoncurrentVersionExpiration']
      : undefined;
    const legacyNveDays = rule['NoncurrentVersionExpirationInDays'];
    if (nve) {
      sdkRule.NoncurrentVersionExpiration = {
        NoncurrentDays: nve['NoncurrentDays'] as number | undefined,
        NewerNoncurrentVersions: nve['NewerNoncurrentVersions'] as number | undefined,
      };
    } else if (coerceCfnNumber(legacyNveDays) !== undefined) {
      sdkRule.NoncurrentVersionExpiration = { NoncurrentDays: coerceCfnNumber(legacyNveDays) };
    }

    const toSdkNvt = (nvt: Record<string, unknown>): Record<string, unknown> => ({
      NoncurrentDays: nvt['TransitionInDays'] as number | undefined,
      StorageClass: nvt['StorageClass'] as string | undefined,
      NewerNoncurrentVersions: nvt['NewerNoncurrentVersions'] as number | undefined,
    });
    const nvts = rule['NoncurrentVersionTransitions'] as Array<Record<string, unknown>> | undefined;
    const singularNvt = rule['NoncurrentVersionTransition'] as Record<string, unknown> | undefined;
    const allNvts = mergeLegacySingular(nvts, singularNvt, (sc) =>
      warn((provider, bucketName) =>
        provider.logger.warn(
          `Lifecycle rule ${shownLifecycleRuleId(maskDeep(rule['Id'], provider.shownMask))} on ${provider.shown(bucketName)} declares ` +
            `both NoncurrentVersionTransitions and the legacy NoncurrentVersionTransition for ` +
            `storage class ${provider.shown(sc)}; S3 rejects duplicates, so the legacy singular was ignored.`
        )
      )
    );
    if (allNvts.length > 0) {
      sdkRule.NoncurrentVersionTransitions = allNvts.map(toSdkNvt);
    }

    const toSdkTransition = (t: Record<string, unknown>): Record<string, unknown> => ({
      Days: (t['TransitionInDays'] ?? t['Days']) as number | undefined,
      Date:
        (t['TransitionDate'] ?? t['Date'])
          ? parseCfnTimestamp((t['TransitionDate'] ?? t['Date']) as string)
          : undefined,
      StorageClass: t['StorageClass'] as string | undefined,
    });
    const transitions = rule['Transitions'] as Array<Record<string, unknown>> | undefined;
    const singularTransition = rule['Transition'] as Record<string, unknown> | undefined;
    const allTransitions = mergeLegacySingular(transitions, singularTransition, (sc) =>
      warn((provider, bucketName) =>
        provider.logger.warn(
          `Lifecycle rule ${shownLifecycleRuleId(maskDeep(rule['Id'], provider.shownMask))} on ${provider.shown(bucketName)} declares ` +
            `both Transitions and the legacy Transition for storage class ${provider.shown(sc)}; S3 rejects ` +
            `duplicates, so the legacy singular was ignored.`
        )
      )
    );
    if (allTransitions.length > 0) {
      sdkRule.Transitions = allTransitions.map(toSdkTransition);
    }

    const abort = isPlainObject(rule['AbortIncompleteMultipartUpload'])
      ? rule['AbortIncompleteMultipartUpload']
      : undefined;
    if (abort) {
      sdkRule.AbortIncompleteMultipartUpload = {
        DaysAfterInitiation: abort['DaysAfterInitiation'] as number | undefined,
      };
    }

    const { prefix, tagFilters, sizeGt, sizeLt } = lifecycleRuleScope(rule);
    const hasTags = tagFilters != null && tagFilters.length > 0;
    const componentCount =
      (hasTags ? 1 : 0) +
      (prefix !== undefined ? 1 : 0) +
      (sizeGt !== undefined ? 1 : 0) +
      (sizeLt !== undefined ? 1 : 0);

    if (componentCount > 1) {
      sdkRule.Filter = {
        And: {
          Prefix: prefix,
          Tags: hasTags ? tagFilters : undefined,
          ObjectSizeGreaterThan: sizeGt,
          ObjectSizeLessThan: sizeLt,
        },
      };
    } else if (hasTags && tagFilters!.length > 1) {
      // The SDK `Tag` member holds only one tag, so several tags need `And`.
      sdkRule.Filter = { And: { Tags: tagFilters } };
    } else if (hasTags) {
      sdkRule.Filter = { Tag: tagFilters![0] };
    } else if (sizeGt !== undefined) {
      sdkRule.Filter = { ObjectSizeGreaterThan: sizeGt };
    } else if (sizeLt !== undefined) {
      sdkRule.Filter = { ObjectSizeLessThan: sizeLt };
    } else if (useFilterForm) {
      sdkRule.Filter = { Prefix: prefix ?? '' };
    }

    return sdkRule;
  });
  return {
    LifecycleConfiguration: { Rules: rules },
    TransitionDefaultMinimumObjectSize: lifecycleConfig['TransitionDefaultMinimumObjectSize'] as
      | TransitionDefaultMinimumObjectSize
      | undefined,
  };
}

export async function sendLifecycleConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  parsed: ParsedLifecycleConfiguration
): Promise<void> {
  await this.s3Client.send(
    new PutBucketLifecycleConfigurationCommand({ Bucket: bucketName, ...parsed })
  );
  recordLifecycleWrite(this, bucketName, 'put');
  this.logger.debug(`Applied lifecycle configuration to bucket ${this.shown(bucketName)}`);
}

export async function applyPublicAccessBlockConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  config: Record<string, unknown>
): Promise<void> {
  await this.s3Client.send(
    new PutPublicAccessBlockCommand({
      Bucket: bucketName,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: config['BlockPublicAcls'] as boolean | undefined,
        BlockPublicPolicy: config['BlockPublicPolicy'] as boolean | undefined,
        IgnorePublicAcls: config['IgnorePublicAcls'] as boolean | undefined,
        RestrictPublicBuckets: config['RestrictPublicBuckets'] as boolean | undefined,
      },
    })
  );
  this.logger.debug(
    `Applied public access block configuration to bucket ${this.shown(bucketName)}`
  );
}

export async function applyBucketEncryption(
  this: S3BucketProvider,
  bucketName: string,
  encryptionConfig: { ServerSideEncryptionConfiguration: Array<Record<string, unknown>> },
  onUnusable?: (message: string) => void
): Promise<void> {
  await sendBucketEncryption.call(
    this,
    bucketName,
    parseBucketEncryption(encryptionConfig, onUnusable)
  );
}

export function parseBucketEncryption(
  encryptionConfig: {
    ServerSideEncryptionConfiguration: Array<Record<string, unknown>>;
  },
  onUnusable?: (message: string) => void
): ParsedBucketEncryption {
  if (!Array.isArray(encryptionConfig?.ServerSideEncryptionConfiguration)) {
    throw new Error(
      `BucketEncryption.ServerSideEncryptionConfiguration must be an array (got ` +
        `${
          encryptionConfig?.ServerSideEncryptionConfiguration === undefined
            ? 'undefined'
            : typeof encryptionConfig.ServerSideEncryptionConfiguration
        }) — check for an unresolved intrinsic or a mis-nested template value`
    );
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rules = encryptionConfig.ServerSideEncryptionConfiguration.map((rule, index): any => {
    const byDefault = rule['ServerSideEncryptionByDefault'] as Record<string, unknown> | undefined;
    let blocked = rule['BlockedEncryptionTypes'] as Record<string, unknown> | undefined;
    if (
      isNonObjectStruct(blocked) &&
      refuseEmptyStruct(
        'BucketEncryption.ServerSideEncryptionConfiguration[].BlockedEncryptionTypes',
        blocked,
        `BucketEncryption.ServerSideEncryptionConfiguration[${index}].BlockedEncryptionTypes`,
        onUnusable
      )
    ) {
      blocked = undefined;
    }
    if (blocked != null && isEmptyBlockedEncryptionTypes(blocked)) {
      const message =
        `BucketEncryption.ServerSideEncryptionConfiguration[${index}].BlockedEncryptionTypes ` +
        `must contain at least one EncryptionType when specified (CloudFormation and S3 ` +
        `refuse an empty block)`;
      if (!onUnusable) {
        throw new Error(`${message}; list the type to block, or remove the block`);
      }
      onUnusable(
        `${message}. Omitting it lets S3 apply its default, which can reset NONE to SSE-C. ` +
          `cdkd records the setting S3 returns`
      );
      blocked = undefined;
    }
    return {
      ApplyServerSideEncryptionByDefault: byDefault
        ? {
            SSEAlgorithm: byDefault['SSEAlgorithm'] as string,
            KMSMasterKeyID: byDefault['KMSMasterKeyID'] as string | undefined,
          }
        : undefined,
      BucketKeyEnabled: rule['BucketKeyEnabled'] as boolean | undefined,
      BlockedEncryptionTypes:
        blocked != null && blocked['EncryptionType'] !== undefined
          ? { EncryptionType: blocked['EncryptionType'] as string[] }
          : undefined,
    };
  });
  return { ServerSideEncryptionConfiguration: { Rules: rules } };
}

export async function effectiveBucketEncryption(
  desired: unknown,
  readLive: () => Promise<unknown>,
  warn: (message: string) => void
): Promise<Record<string, unknown> | undefined> {
  const rulesOf = (config: unknown): unknown[] | undefined => {
    const rules = (config as Record<string, unknown> | null | undefined)?.[
      'ServerSideEncryptionConfiguration'
    ];
    return Array.isArray(rules) ? rules : undefined;
  };
  const blockOf = (rules: unknown[] | undefined, index: number): unknown =>
    (rules?.[index] as Record<string, unknown> | null | undefined)?.['BlockedEncryptionTypes'];
  const desiredRules = rulesOf(desired);
  if (!desiredRules) return undefined;
  const isNarrowed = (index: number): boolean => {
    const blocked = blockOf(desiredRules, index);
    return (
      isNonObjectStruct(blocked) || (blocked != null && isEmptyBlockedEncryptionTypes(blocked))
    );
  };
  if (!desiredRules.some((_rule, index) => isNarrowed(index))) return undefined;
  let liveRules: unknown[] | undefined;
  try {
    liveRules = rulesOf(await readLive());
  } catch {
    // Do not quote the error: it can echo the bucket name unmasked.
    warn(
      `Could not read back the bucket's BlockedEncryptionTypes after the replay. ` +
        `Leaving it out of state. Check the bucket's encryption settings`
    );
  }
  return {
    ...(desired as Record<string, unknown>),
    ServerSideEncryptionConfiguration: desiredRules.map((rule, index) => {
      if (!isNarrowed(index)) return rule;
      const { BlockedEncryptionTypes: _dropped, ...rest } = rule as Record<string, unknown>;
      const live = blockOf(liveRules, index);
      return live != null && !isEmptyBlockedEncryptionTypes(live)
        ? { ...rest, BlockedEncryptionTypes: live }
        : rest;
    }),
  };
}

function isEmptyBlockedEncryptionTypes(blocked: unknown): boolean {
  if (typeof blocked !== 'object' || blocked === null || Array.isArray(blocked)) return false;
  const types = (blocked as Record<string, unknown>)['EncryptionType'];
  return types == null || (Array.isArray(types) && types.length === 0);
}

export type ParsedBucketEncryption = Omit<PutBucketEncryptionCommandInput, 'Bucket'>;

export async function sendBucketEncryption(
  this: S3BucketProvider,
  bucketName: string,
  parsed: ParsedBucketEncryption
): Promise<void> {
  await this.s3Client.send(new PutBucketEncryptionCommand({ Bucket: bucketName, ...parsed }));
  this.logger.debug(`Applied encryption configuration to bucket ${this.shown(bucketName)}`);
}

export async function applyLoggingConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  loggingConfig: unknown,
  onUnusable?: (message: string) => void,
  options?: LoggingReadOptions
): Promise<boolean> {
  const parsed = parseLoggingConfiguration(loggingConfig, onUnusable, options);
  if (parsed === undefined) return false;
  await sendLoggingConfiguration.call(this, bucketName, parsed);
  return true;
}

export function parseLoggingConfiguration(
  loggingConfig: unknown,
  onUnusable?: (message: string) => void,
  options?: LoggingReadOptions
): ParsedLoggingConfiguration | undefined {
  // Skip the whole Put on a malformed value: a defaulted destination '' would repoint logging at
  // the bucket itself.
  if (onUnusable) {
    const refusal =
      configStringRefusal(
        loggingConfig,
        'DestinationBucketName',
        '',
        'AWS::S3::Bucket LoggingConfiguration'
      ) ??
      configStringRefusal(
        loggingConfig,
        'LogFilePrefix',
        '',
        'AWS::S3::Bucket LoggingConfiguration'
      );
    if (refusal !== undefined) {
      onUnusable(
        `${refusal}. No PutBucketLogging is issued rather than clearing access logging, which ` +
          `would turn it OFF on an existing bucket (on a replayed create it means the bucket ` +
          `comes up with no access logging); the same value is REFUSED on a template-path ` +
          `create`
      );
      return undefined;
    }
  }
  const destinationBucket = readConfigString(
    loggingConfig,
    'DestinationBucketName',
    '',
    'AWS::S3::Bucket LoggingConfiguration'
  );

  // Refuse an empty TargetObjectKeyFormat before the clearing branch; S3 would otherwise get the
  // flat format.
  if (typeof loggingConfig === 'object' && loggingConfig !== null) {
    refuseEmptyStruct(
      'LoggingConfiguration.TargetObjectKeyFormat',
      (loggingConfig as Record<string, unknown>)['TargetObjectKeyFormat'],
      'LoggingConfiguration.TargetObjectKeyFormat',
      onUnusable
    );
  }

  const blankRefusal = blankLoggingDestinationRefusal(loggingConfig);
  if (blankRefusal !== undefined) {
    if (!onUnusable) throw new Error(blankRefusal);
    onUnusable(`${blankRefusal}. Sending the clear the state record was deployed with`);
    return { BucketLoggingStatus: {} };
  }

  // An absent block, or an empty one from an AWS readback, clears logging; a template block
  // without DestinationBucketName logs to the bucket itself.
  if (!loggingConfig) return { BucketLoggingStatus: {} };
  if (destinationBucket === '' && !loggingLogsToItself(loggingConfig, options)) {
    return { BucketLoggingStatus: {} };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const loggingEnabled: any = {
    // No TargetBucket means the bucket itself; sendLoggingConfiguration fills it in.
    ...(destinationBucket !== '' && { TargetBucket: destinationBucket }),
    TargetPrefix: readConfigString(
      loggingConfig,
      'LogFilePrefix',
      '',
      'AWS::S3::Bucket LoggingConfiguration'
    ),
  };

  const keyFormat = (loggingConfig as Record<string, unknown>)['TargetObjectKeyFormat'] as
    | Record<string, unknown>
    | undefined;
  if (keyFormat != null) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sdkKeyFormat: any = {};
    // `SimplePrefix: {}` is meaningful by presence and must survive.
    if (keyFormat['SimplePrefix'] !== undefined) sdkKeyFormat.SimplePrefix = {};
    const partitioned = keyFormat['PartitionedPrefix'] as Record<string, unknown> | undefined;
    // `PartitionedPrefix: {}` must be kept too: S3 reads it as the EventTime default, not the flat
    // format.
    if (partitioned != null) {
      sdkKeyFormat.PartitionedPrefix =
        partitioned['PartitionDateSource'] !== undefined
          ? { PartitionDateSource: partitioned['PartitionDateSource'] as string }
          : {};
    }
    if (Object.keys(sdkKeyFormat).length > 0) {
      loggingEnabled.TargetObjectKeyFormat = sdkKeyFormat;
    }
  }

  return { BucketLoggingStatus: { LoggingEnabled: loggingEnabled } };
}

export type ParsedLoggingConfiguration = Omit<PutBucketLoggingCommandInput, 'Bucket'>;

export async function sendLoggingConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  parsed: ParsedLoggingConfiguration
): Promise<void> {
  const enabled = parsed.BucketLoggingStatus?.LoggingEnabled;
  const request =
    enabled !== undefined && enabled.TargetBucket === undefined
      ? {
          ...parsed,
          BucketLoggingStatus: {
            ...parsed.BucketLoggingStatus,
            LoggingEnabled: { ...enabled, TargetBucket: bucketName },
          },
        }
      : parsed;
  await this.s3Client.send(new PutBucketLoggingCommand({ Bucket: bucketName, ...request }));
  if (parsed.BucketLoggingStatus?.LoggingEnabled === undefined) {
    this.logger.debug(`Cleared logging configuration on bucket ${this.shown(bucketName)}`);
  } else {
    this.logger.debug(`Applied logging configuration to bucket ${this.shown(bucketName)}`);
  }
}

export async function applyWebsiteConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  websiteConfig: Record<string, unknown>,
  onUnusable?: (message: string) => void
): Promise<void> {
  await sendWebsiteConfiguration.call(
    this,
    bucketName,
    parseWebsiteConfiguration(websiteConfig, onUnusable)
  );
}

export function parseWebsiteConfiguration(
  websiteConfig: Record<string, unknown>,
  onUnusable?: (message: string) => void
): ParsedWebsiteConfiguration {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sdkConfig: any = {};

  const indexDoc = websiteConfig['IndexDocument'] as string | undefined;
  if (indexDoc) {
    sdkConfig['IndexDocument'] = { Suffix: indexDoc };
  }

  const errorDoc = websiteConfig['ErrorDocument'] as string | undefined;
  if (errorDoc) {
    sdkConfig['ErrorDocument'] = { Key: errorDoc };
  }

  const redirectAll = websiteConfig['RedirectAllRequestsTo'] as Record<string, unknown> | undefined;
  if (redirectAll) {
    sdkConfig['RedirectAllRequestsTo'] = {
      HostName: redirectAll['HostName'] as string,
      Protocol: redirectAll['Protocol'] as string | undefined,
    };
  }

  const sentRules = withoutRefusedEmptyLists(
    'AWS::S3::Bucket',
    { WebsiteConfiguration: { RoutingRules: websiteConfig['RoutingRules'] } },
    'update'
  )['WebsiteConfiguration'] as Record<string, unknown>;
  const routingRules = sentRules['RoutingRules'] as Array<Record<string, unknown>> | undefined;
  if (routingRules && Array.isArray(routingRules)) {
    sdkConfig['RoutingRules'] = routingRules.map((rule, index) => {
      const condition = rule['RoutingRuleCondition'] as Record<string, unknown> | undefined;
      const redirect = rule['RedirectRule'] as Record<string, unknown> | undefined;
      // S3 accepts an empty RedirectRule; CloudFormation refuses it.
      // cfn-verdict: s3-bucket-website-redirect-rule-empty (dated in scripts/cfn-verdicts.ts, #8006)
      refuseEmptyStruct(
        'WebsiteConfiguration.RoutingRules[].RedirectRule',
        redirect,
        `WebsiteConfiguration.RoutingRules[${index}].RedirectRule`,
        onUnusable
      );
      return {
        Condition: condition
          ? {
              HttpErrorCodeReturnedEquals: condition['HttpErrorCodeReturnedEquals'] as
                | string
                | undefined,
              KeyPrefixEquals: condition['KeyPrefixEquals'] as string | undefined,
            }
          : undefined,
        Redirect: redirect
          ? {
              HostName: redirect['HostName'] as string | undefined,
              HttpRedirectCode: redirect['HttpRedirectCode'] as string | undefined,
              Protocol: redirect['Protocol'] as string | undefined,
              ReplaceKeyPrefixWith: redirect['ReplaceKeyPrefixWith'] as string | undefined,
              ReplaceKeyWith: redirect['ReplaceKeyWith'] as string | undefined,
            }
          : undefined,
      };
    });
  }
  return { WebsiteConfiguration: sdkConfig };
}

export type ParsedWebsiteConfiguration = Omit<PutBucketWebsiteCommandInput, 'Bucket'>;

export async function sendWebsiteConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  parsed: ParsedWebsiteConfiguration
): Promise<void> {
  await this.s3Client.send(new PutBucketWebsiteCommand({ Bucket: bucketName, ...parsed }));
  this.logger.debug(`Applied website configuration to bucket ${this.shown(bucketName)}`);
}

export async function applyAccelerateConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  config: Record<string, unknown>
): Promise<void> {
  await this.s3Client.send(
    new PutBucketAccelerateConfigurationCommand({
      Bucket: bucketName,
      AccelerateConfiguration: {
        Status: config['AccelerationStatus'] as 'Enabled' | 'Suspended',
      },
    })
  );
  this.logger.debug(`Applied accelerate configuration to bucket ${this.shown(bucketName)}`);
}
